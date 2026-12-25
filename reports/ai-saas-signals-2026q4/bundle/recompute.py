#!/usr/bin/env python3
"""Offline verifier for the ai-saas-signals-2026q4 bundle (Python 3.9+ standard library only, no imports
outside the stdlib, no network).

Run inside the bundle directory:

    python3 -I recompute.py

1. Every bundle file (except SHA256SUMS.txt and __pycache__) must be listed in SHA256SUMS.txt with a matching
   SHA-256, nothing listed may be missing, and every file must be < 5 MiB.
2. Re-runs the yc-oss candidate filter, the ATS dedup (raw_job_id is None -> canonical URL), the Google Ads
   field "14" C_complete binding, the separate legal-entity reverse lookup + ZERO_ADS_VERIFIED rule and the
   4-quadrant split, then requires expected_companies_70.csv, expected_quadrants.json,
   expected_reverse_disclosure.json and expected_summary.json to match byte for byte.
Prints one JSON report; exit code 0 iff every check passes.
"""
from __future__ import annotations

import csv
import datetime as dt
import gzip
import hashlib
import io
import ipaddress
import json
import math
import re
import sys
import urllib.parse
from decimal import Decimal
from pathlib import Path
from typing import Any, Dict, Iterable, List, Mapping, Optional, Sequence, Set, Tuple

REPORT_SLUG = "ai-saas-signals-2026q4"
BUNDLE_SCHEMA = 1
MAX_FILE_BYTES = 5 * 1024 * 1024
MAX_INFLATED_BYTES = 256 * 1024 * 1024
SUMS_NAME = "SHA256SUMS.txt"
YC_NAME = "yc_candidates_261.json.gz"
SEED_NAME = "d2b_seed_v1.json"
ATS_NAME = "ats_raw_70.jsonl.gz"
ADS_DOMAIN_NAME = "ads_domain_raw_70.jsonl.gz"
ADS_REVERSE_NAME = "ads_entity_reverse_70.jsonl.gz"
COMPANIES_CSV = "expected_companies_70.csv"
QUADRANTS_JSON = "expected_quadrants.json"
REVERSE_JSON = "expected_reverse_disclosure.json"
SUMMARY_JSON = "expected_summary.json"
EXPECTED_FILES = (COMPANIES_CSV, QUADRANTS_JSON, REVERSE_JSON, SUMMARY_JSON)
SEED_VERSION = "d2b_seed_v1"
WINDOW_DAYS = 7
REPRESENTATIVES = 5

YC_AI_RE = re.compile(r"\b(ai|artificial intelligence|llm|llms|machine learning|ml|genai|agentic|copilot|rag|gpt)\b",
                      re.IGNORECASE)
YC_MIN_TEAM_SIZE = 25
YC_FILTER_DESCRIPTION = {
    "status": "Active", "industry": "B2B", "team_size_min": YC_MIN_TEAM_SIZE, "ai_regex": YC_AI_RE.pattern,
    "ai_regex_flags": "IGNORECASE",
    "ai_regex_fields": ["name", "one_liner", "long_description", "tags", "subindustry", "industries"],
}
LEGAL_SUFFIXES = frozenset({"inc", "incorporated", "llc", "ltd", "limited", "corp", "corporation", "co", "company",
                            "lp", "llp", "gmbh", "plc", "pte", "technologies", "technology", "labs", "software",
                            "systems"})

STATUS_ACTIVE = "ACTIVE_DOMAIN_ADS"
STATUS_ZERO = "ZERO_ADS_VERIFIED"
STATUS_ENTITY_ONLY = "ENTITY_ADS_ONLY_UNBOUND"
STATUS_NO_ENTITY = "NO_ADVERTISER_ENTITY_FOUND"
STATUS_INCOMPLETE = "INCOMPLETE_VERIFICATION"
ADS_STATUSES = (STATUS_ACTIVE, STATUS_ZERO, STATUS_ENTITY_ONLY, STATUS_NO_ENTITY, STATUS_INCOMPLETE)
QUADRANTS = (
    ("Q1_SCALE_PUSH", "open_roles >= median_open_roles AND c_complete_us_7d_creatives > 0"),
    ("Q2_ORGANIC_HIRING", "open_roles >= median_open_roles AND c_complete_us_7d_creatives == 0"),
    ("Q3_DEMAND_GEN_LEAN", "open_roles < median_open_roles AND c_complete_us_7d_creatives > 0"),
    ("Q4_QUIET_MODE", "open_roles < median_open_roles AND c_complete_us_7d_creatives == 0"),
)
COMPANY_COLUMNS: Tuple[str, ...] = (
    "seed_rank", "slug", "name", "domain", "team_size", "ats_platform", "ats_slug", "binding_method",
    "ats_jobs_raw", "ats_duplicates_removed", "open_roles", "ats_jobs_truncated", "domain_fetch_ok",
    "c_complete_us_7d_creatives", "c_complete_us_creatives_seen", "domain_truncated", "field14_excluded",
    "domain_undated_creatives", "entity_search_ok", "advertisers_returned", "matched_advertisers",
    "advertisers_fetched_ok", "reverse_us_7d_creatives", "reverse_truncated", "ads_verification_status", "quadrant",
)
FIELD14_NOTE = ('Only SearchCreatives(domain=...) creatives whose field "14" equals the company domain (or a '
                'subdomain) enter C_complete. SearchCreatives(advertiser_id=...) reverse lookups return field '
                '"14" = None, so they are disclosed here separately and never mixed into C_complete or the '
                'quadrants.')
ADS_PAGE_SIZE = 40
PAGINATION_NOTE = ('Creative searches stop at a page cap. When a cap is reached (domain_truncated / reverse_truncated)'
                   ' the creative counts for that company are observed lower bounds. Truncation cannot negate a '
                   'positive detection (ACTIVE_DOMAIN_ADS / ENTITY_ADS_ONLY_UNBOUND stay valid), but it blocks '
                   'ZERO_ADS_VERIFIED and NO_ADVERTISER_ENTITY_FOUND, which then fall to INCOMPLETE_VERIFICATION. '
                   'ZERO_ADS_VERIFIED covers every matched advertiser ID returned by a bounded name search; it '
                   'does not prove exhaustive legal-entity discovery.')

_ADV_RE = re.compile(r"^AR[0-9]{6,}$")
_CRE_RE = re.compile(r"^CR[0-9]{6,}$")
_SUM_LINE_RE = re.compile(r"^([0-9a-f]{64})  ([A-Za-z0-9._-]+)$")
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_FORMULA_PREFIXES = ("=", "+", "-", "@", "\t", "\r", "\n")
_TRACKING_PARAMS = frozenset({"fbclid", "gclid", "mc_cid", "mc_eid", "ref", "source", "src", "gh_src",
                              "lever-source", "lever-origin", "ashby_jid_source"})
_DNS_LABEL_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")
_DNS_TLD_RE = re.compile(r"^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$")
_BLOCKED_DOMAIN_SUFFIXES = (".localhost", ".local", ".internal", ".lan", ".home.arpa")
_BLOCKED_DOMAIN_NAMES = frozenset({"localhost", "home.arpa"})


# ---------------------------------------------------------------- strict parsing / rendering

def _reject_constant(token: str) -> Any:
    raise ValueError("non-finite JSON constant %r" % token)


def _no_dup_keys(pairs: List[Tuple[str, Any]]) -> Dict[str, Any]:
    out: Dict[str, Any] = {}
    for k, v in pairs:
        if k in out:
            raise ValueError("duplicate JSON key %r" % (k,))
        out[k] = v
    return out


def strict_loads(data: Any) -> Any:
    if isinstance(data, bytes):
        data = data.decode("utf-8")
    return json.loads(data, object_pairs_hook=_no_dup_keys, parse_constant=_reject_constant)


def _gunzip(path: Path) -> bytes:
    with gzip.open(str(path), "rb") as gz:
        raw = gz.read(MAX_INFLATED_BYTES + 1)
    if len(raw) > MAX_INFLATED_BYTES:
        raise ValueError("%s inflates beyond the safety limit" % path.name)
    return raw


def read_jsonl_gz(path: Path) -> List[Any]:
    return [strict_loads(line) for line in _gunzip(path).decode("utf-8").splitlines() if line.strip()]


def sanitize_cell(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        return repr(value) if math.isfinite(value) else ""
    if isinstance(value, (list, tuple, dict)):
        value = json.dumps(value, ensure_ascii=False, sort_keys=True, allow_nan=False)
    text = "".join("\ufffd" if 0xD800 <= ord(ch) <= 0xDFFF else ch for ch in str(value))
    return "'" + text if text.startswith(_FORMULA_PREFIXES) else text


def render_csv(columns: Sequence[str], rows: Sequence[Mapping[str, Any]]) -> bytes:
    buf = io.StringIO()
    writer = csv.writer(buf, lineterminator="\n", quoting=csv.QUOTE_MINIMAL)
    writer.writerow(columns)
    for row in rows:
        writer.writerow([sanitize_cell(row.get(c)) for c in columns])
    return buf.getvalue().encode("utf-8")


def render_json(obj: Any) -> bytes:
    return (json.dumps(obj, indent=2, sort_keys=True, ensure_ascii=False, allow_nan=False) + "\n").encode("utf-8")


# ---------------------------------------------------------------- YC candidate filter

def _team_size(val: Any) -> Optional[float]:
    if isinstance(val, bool) or not isinstance(val, (int, float)):
        return None
    f = float(val)
    return f if math.isfinite(f) else None


def yc_text(company: Mapping[str, Any]) -> str:
    parts: List[str] = []
    for key in ("name", "one_liner", "long_description", "tags", "subindustry", "industries"):
        val = company.get(key)
        if isinstance(val, str):
            parts.append(val)
        elif isinstance(val, list):
            parts.extend(v for v in val if isinstance(v, str))
    return " ".join(parts)


def yc_filter(company: Any) -> bool:
    if not isinstance(company, dict):
        return False
    size = _team_size(company.get("team_size"))
    return (company.get("status") == "Active" and company.get("industry") == "B2B" and size is not None
            and size >= YC_MIN_TEAM_SIZE and bool(YC_AI_RE.search(yc_text(company))))


def candidate_sort_key(company: Mapping[str, Any]) -> Tuple[int, str]:
    return -int(company["team_size"]), str(company.get("slug") or "")


# ---------------------------------------------------------------- domain / ATS helpers (sku_validators parity)

def normalize_domain(value: Any) -> Optional[str]:
    if not isinstance(value, str):
        return None
    text = value.strip().lower()
    if not text or any(ord(ch) < 0x21 for ch in text):
        return None
    if "://" in text:
        try:
            text = urllib.parse.urlparse(text).hostname or ""
        except ValueError:
            return None
    else:
        text = re.split(r"[/?#]", text, 1)[0].rsplit("@", 1)[-1].split(":", 1)[0]
    text = text.rstrip(".")
    if text.startswith("www."):
        text = text[4:]
    if text and not text.isascii():
        try:
            text = text.encode("idna").decode("ascii")
        except UnicodeError:
            return None
    if not text or not re.match(r"^[a-z0-9.-]+$", text) or ".." in text:
        return None
    return text


def _strict_dns_domain(value: Any) -> Optional[str]:
    if not isinstance(value, str) or not value or len(value) > 254:
        return None
    if any(ch.isspace() or ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value):
        return None
    text = value.lower()
    if text.endswith("."):
        text = text[:-1]
    if not text.isascii():
        try:
            text = text.encode("idna").decode("ascii").lower()
        except UnicodeError:
            return None
    if not re.fullmatch(r"[a-z0-9.-]+", text):
        return None
    try:
        ipaddress.ip_address(text)
        return None
    except ValueError:
        pass
    labels = text.split(".")
    if len(text) > 253 or len(labels) < 2 or not all(_DNS_LABEL_RE.match(lb) for lb in labels):
        return None
    if not _DNS_TLD_RE.match(labels[-1]):
        return None
    if text in _BLOCKED_DOMAIN_NAMES or text.endswith(_BLOCKED_DOMAIN_SUFFIXES):
        return None
    if labels[0] == "www" and len(labels) > 2:
        text = text[4:]
    return text


def domain_matches_field14(target_domain: str, field14_value: Any) -> bool:
    f14 = _strict_dns_domain(field14_value)
    target = _strict_dns_domain(target_domain.strip() if isinstance(target_domain, str) else target_domain)
    if not f14 or not target:
        return False
    return f14 == target or f14.endswith("." + target)


def canonicalize_job_url(url: Any) -> str:
    if not isinstance(url, str) or not url.strip():
        return ""
    try:
        p = urllib.parse.urlsplit(url.strip())
    except ValueError:
        return ""
    scheme = p.scheme.lower()
    host = (p.hostname or "").lower().rstrip(".")
    if scheme not in ("http", "https") or not host:
        return ""
    try:
        port = p.port
    except ValueError:
        return ""
    netloc = host if port in (None, 80 if scheme == "http" else 443) else "%s:%d" % (host, port)
    path = p.path.rstrip("/") or "/"
    query = sorted((k, v) for k, v in urllib.parse.parse_qsl(p.query, keep_blank_values=True)
                   if not k.lower().startswith("utm_") and k.lower() not in _TRACKING_PARAMS)
    return urllib.parse.urlunsplit(("https", netloc, path, urllib.parse.urlencode(query), ""))


def dedup_ats_jobs(jobs: Iterable[Dict[str, Any]]) -> Tuple[List[Dict[str, Any]], int]:
    """raw_job_id is None (or blank) falls back to the canonical job URL; 0 / "0" are real IDs."""
    seen: Set[str] = set()
    out: List[Dict[str, Any]] = []
    removed = 0
    for src in jobs:
        job = dict(src)
        platform = str(job.get("ats_platform") or "").strip().lower()
        slug = str(job.get("company_slug") or "").strip()
        raw_job_id = job.get("raw_job_id")
        if isinstance(raw_job_id, str) and not raw_job_id.strip():
            raw_job_id = None
        if raw_job_id is not None:
            job["raw_job_id"] = str(raw_job_id).strip()
            key = "%s:%s:id:%s" % (platform, slug, job["raw_job_id"])
        else:
            job["raw_job_id"] = None
            canonical = canonicalize_job_url(job.get("job_url"))
            if canonical:
                key = "%s:%s:url:%s" % (platform, slug, canonical)
            else:
                basis = json.dumps([job.get("title"), job.get("location_raw")], sort_keys=True, ensure_ascii=True)
                key = "%s:%s:hash:%s" % (platform, slug, hashlib.sha256(basis.encode("utf-8")).hexdigest()[:32])
        job["dedup_key"] = key
        if key in seen:
            removed += 1
            continue
        seen.add(key)
        out.append(job)
    return out, removed


# ---------------------------------------------------------------- ads helpers

def window_bounds(snapshot_date: str) -> Tuple[dt.date, dt.date]:
    end = dt.date.fromisoformat(snapshot_date)
    return end - dt.timedelta(days=WINDOW_DAYS - 1), end


def ts_seconds(node: Any) -> Optional[int]:
    raw = node.get("1") if isinstance(node, dict) else node
    if raw is None or isinstance(raw, bool) or not isinstance(raw, (int, str)):
        return None
    try:
        val = int(str(raw).strip())
    except ValueError:
        return None
    return val if val > 0 else None


def _utc_date(ts: int) -> Optional[dt.date]:
    try:
        return dt.datetime.fromtimestamp(ts, dt.timezone.utc).date()
    except (OverflowError, OSError, ValueError):
        return None


def active_in_window(creative: Mapping[str, Any], start: dt.date, end: dt.date) -> Optional[bool]:
    """None when neither first- nor last-shown is a usable timestamp (undated -> cannot verify)."""
    first, last = ts_seconds(creative.get("6")), ts_seconds(creative.get("7"))
    fd = _utc_date(first) if first else None
    ld = _utc_date(last) if last else None
    fd, ld = fd or ld, ld or fd
    if fd is None or ld is None:
        return None
    return fd <= end and ld >= start


def normalize_entity_name(name: Any) -> str:
    tokens = re.findall(r"[a-z0-9]+", name.lower()) if isinstance(name, str) else []
    while tokens and tokens[-1] in LEGAL_SUFFIXES:
        tokens.pop()
    return " ".join(tokens)


def domain_root(domain: str) -> str:
    return re.sub(r"[^a-z0-9]", "", (domain or "").split(".", 1)[0].lower())


def advertiser_names(raw: Mapping[str, Any]) -> List[str]:
    names = [raw.get("2")]
    info = raw.get("9")
    if isinstance(info, dict):
        names.extend(info.get(k) for k in ("1", "2", "3"))
    return [n for n in names if isinstance(n, str) and n.strip()]


def entity_matches(company_name: str, domain: str, raw: Mapping[str, Any]) -> bool:
    target = normalize_entity_name(company_name)
    root = domain_root(domain)
    for name in advertiser_names(raw):
        norm = normalize_entity_name(name)
        if not norm:
            continue
        if norm == target or (len(root) >= 4 and norm.replace(" ", "") == root):
            return True
    return False


def match_advertisers(company_name: str, domain: str, advertisers: Sequence[Any]) -> List[Dict[str, str]]:
    out: Dict[str, str] = {}
    for raw in advertisers:
        if not isinstance(raw, dict):
            continue
        adv = raw.get("1")
        if isinstance(adv, str) and _ADV_RE.match(adv) and adv not in out and entity_matches(company_name, domain, raw):
            names = advertiser_names(raw)
            out[adv] = names[0] if names else ""
    return [{"advertiser_id": k, "name": out[k]} for k in sorted(out)]


def domain_ads_stats(domain: str, rec: Mapping[str, Any], start: dt.date, end: dt.date) -> Dict[str, Any]:
    c_ids: Set[str] = set()
    seen_ids: Set[str] = set()
    excluded = drift = undated = 0
    for raw in rec.get("creatives") or []:
        if not isinstance(raw, dict) or not domain_matches_field14(domain, raw.get("14")):
            excluded += 1
            continue
        adv, cre = raw.get("1"), raw.get("2")
        if not (isinstance(adv, str) and _ADV_RE.match(adv) and isinstance(cre, str) and _CRE_RE.match(cre)):
            drift += 1
            continue
        seen_ids.add(cre)
        active = active_in_window(raw, start, end)
        if active is None:
            undated += 1
        elif active:
            c_ids.add(cre)
    return {"domain_fetch_ok": rec.get("fetch_ok") is True, "domain_truncated": rec.get("truncated") is True,
            "c_complete_us_7d_creatives": len(c_ids), "c_complete_us_creatives_seen": len(seen_ids),
            "field14_excluded": excluded, "domain_schema_drift": drift, "domain_undated_creatives": undated}


def reverse_stats(name: str, domain: str, rec: Mapping[str, Any], start: dt.date, end: dt.date) -> Dict[str, Any]:
    advertisers = rec.get("advertisers") if isinstance(rec.get("advertisers"), list) else []
    matched = match_advertisers(name, domain, advertisers)
    lookups: Dict[str, Mapping[str, Any]] = {}
    for lk in rec.get("lookups") or []:
        if isinstance(lk, dict) and isinstance(lk.get("advertiser_id"), str):
            if lk["advertiser_id"] in lookups:
                raise ValueError("duplicate advertiser lookup")
            lookups[lk["advertiser_id"]] = lk
    fetched_ok = 0
    incomplete = False
    truncated = False
    rev_ids: Set[str] = set()
    f14_non_null = 0
    for m in matched:
        lk = lookups.get(m["advertiser_id"])
        if lk is None or lk.get("fetch_ok") is not True:
            continue
        fetched_ok += 1
        truncated = truncated or lk.get("truncated") is True
        incomplete = incomplete or lk.get("truncated") is True
        for raw in lk.get("creatives") or []:
            if not isinstance(raw, dict):
                continue
            if raw.get("14") not in (None, ""):
                f14_non_null += 1
            cre = raw.get("2")
            if not (isinstance(cre, str) and _CRE_RE.match(cre)):
                incomplete = True
                continue
            active = active_in_window(raw, start, end)
            if active is None:
                incomplete = True
            elif active:
                rev_ids.add(cre)
    return {"entity_search_ok": rec.get("entity_search_ok") is True, "advertisers_returned": len(advertisers),
            "matched": matched, "advertisers_fetched_ok": fetched_ok, "reverse_us_7d_creatives": len(rev_ids),
            "reverse_incomplete": incomplete, "reverse_truncated": truncated, "reverse_field14_non_null": f14_non_null}


def classify_ads_status(c_complete: int, domain_fetch_ok: bool, domain_incomplete: bool, entity_search_ok: bool,
                        matched_advertisers: int, advertisers_fetched_ok: int, reverse_us_7d: int,
                        reverse_incomplete: bool) -> str:
    if c_complete > 0:
        return STATUS_ACTIVE
    if not domain_fetch_ok or domain_incomplete or not entity_search_ok:
        return STATUS_INCOMPLETE
    if matched_advertisers == 0:
        return STATUS_NO_ENTITY
    if advertisers_fetched_ok != matched_advertisers:
        return STATUS_INCOMPLETE
    if reverse_us_7d > 0:
        return STATUS_ENTITY_ONLY
    if reverse_incomplete:
        return STATUS_INCOMPLETE
    return STATUS_ZERO


def median_decimal(values: Sequence[int]) -> Decimal:
    s = sorted(Decimal(v) for v in values)
    if not s:
        raise ValueError("median of an empty seed")
    mid = len(s) // 2
    return s[mid] if len(s) % 2 else (s[mid - 1] + s[mid]) / 2


def quadrant_for(open_roles: int, c_complete: int, median: Decimal) -> str:
    high = Decimal(open_roles) >= median
    if high:
        return QUADRANTS[0][0] if c_complete > 0 else QUADRANTS[1][0]
    return QUADRANTS[2][0] if c_complete > 0 else QUADRANTS[3][0]


def _num(d: Decimal) -> Any:
    return int(d) if d == d.to_integral_value() else float(d)


# ---------------------------------------------------------------- integrity

def check_sums(bundle: Path, errors: List[str]) -> Tuple[bool, int, int]:
    ok = True
    max_bytes = 0
    present: Dict[str, Path] = {}
    for child in sorted(bundle.iterdir()):
        if child.name == "__pycache__" and child.is_dir():
            continue
        if child.is_symlink() or not child.is_file():
            errors.append("unexpected non-file entry: %s" % child.name)
            ok = False
            continue
        size = child.stat().st_size
        max_bytes = max(max_bytes, size)
        if size >= MAX_FILE_BYTES:
            errors.append("file %s is %d bytes (>= 5 MiB)" % (child.name, size))
            ok = False
        present[child.name] = child
    sums_path = present.pop(SUMS_NAME, None)
    if sums_path is None:
        errors.append("%s missing" % SUMS_NAME)
        return False, max_bytes, len(present)
    try:
        text = sums_path.read_bytes().decode("ascii")
    except UnicodeDecodeError:
        errors.append("%s is not ASCII" % SUMS_NAME)
        return False, max_bytes, len(present)
    if not text.endswith("\n"):
        errors.append("%s must end with a newline" % SUMS_NAME)
        ok = False
    listed: Dict[str, str] = {}
    for no, line in enumerate(text.split("\n")[:-1] if text.endswith("\n") else text.split("\n"), 1):
        m = _SUM_LINE_RE.match(line)
        if not m:
            errors.append("%s line %d malformed" % (SUMS_NAME, no))
            ok = False
            continue
        if m.group(2) in listed or m.group(2) == SUMS_NAME:
            errors.append("%s line %d lists %s twice or itself" % (SUMS_NAME, no, m.group(2)))
            ok = False
            continue
        listed[m.group(2)] = m.group(1)
    if list(listed) != sorted(listed):
        errors.append("%s entries are not sorted" % SUMS_NAME)
        ok = False
    for name in sorted(set(listed) - set(present)):
        errors.append("listed file missing: %s" % name)
        ok = False
    for name in sorted(set(present) - set(listed)):
        errors.append("unlisted extra file: %s" % name)
        ok = False
    for name in sorted(set(present) & set(listed)):
        if hashlib.sha256(present[name].read_bytes()).hexdigest() != listed[name]:
            errors.append("sha256 mismatch: %s" % name)
            ok = False
    return ok, max_bytes, len(present)


# ---------------------------------------------------------------- recompute

def _by_slug(records: Sequence[Any], label: str) -> Dict[str, Dict[str, Any]]:
    out: Dict[str, Dict[str, Any]] = {}
    for rec in records:
        if not isinstance(rec, dict) or not isinstance(rec.get("slug"), str):
            raise ValueError("%s record without slug" % label)
        if rec["slug"] in out:
            raise ValueError("duplicate %s slug %s" % (label, rec["slug"]))
        out[rec["slug"]] = rec
    return out


def load_candidates(bundle: Path) -> Tuple[Dict[str, Any], Dict[str, Dict[str, Any]]]:
    yc = strict_loads(_gunzip(bundle / YC_NAME))
    if not isinstance(yc, dict) or not isinstance(yc.get("companies"), list):
        raise ValueError("%s needs a companies list" % YC_NAME)
    if not all(yc_filter(c) for c in yc["companies"]):
        raise ValueError("a stored candidate fails the yc-oss filter")
    if yc.get("candidates_count") != len(yc["companies"]):
        raise ValueError("declared candidates_count does not match the filtered candidate list")
    cands = _by_slug(yc["companies"], "candidate")
    return yc, cands


def load_seed(bundle: Path, cands: Mapping[str, Mapping[str, Any]]) -> Dict[str, Any]:
    seed = strict_loads((bundle / SEED_NAME).read_bytes())
    if not isinstance(seed, dict) or seed.get("seed_version") != SEED_VERSION:
        raise ValueError("seed version mismatch")
    comps = seed.get("companies")
    if not isinstance(comps, list) or not comps or seed.get("seed_size") != len(comps):
        raise ValueError("seed_size does not match the pinned company list")
    if not isinstance(seed.get("snapshot_date"), str) or not _DATE_RE.match(seed["snapshot_date"]):
        raise ValueError("invalid snapshot_date")
    keys = []
    for i, comp in enumerate(comps, 1):
        if not isinstance(comp, dict) or comp.get("seed_rank") != i:
            raise ValueError("seed ranks must be 1..N in order")
        cand = cands.get(comp.get("slug"))  # type: ignore[arg-type]
        if cand is None:
            raise ValueError("seed company %r is not a filtered candidate" % comp.get("slug"))
        if comp.get("team_size") != cand.get("team_size") or comp.get("name") != cand.get("name"):
            raise ValueError("seed company %s disagrees with its candidate record" % comp["slug"])
        if comp.get("domain") != normalize_domain(cand.get("website")):
            raise ValueError("seed company %s domain is not the normalized candidate website" % comp["slug"])
        keys.append(candidate_sort_key(cand))
    if keys != sorted(keys):
        raise ValueError("seed is not in deterministic (-team_size, slug) order")
    return seed


def compute_rows(bundle: Path) -> Dict[str, Any]:
    yc, cands = load_candidates(bundle)
    seed = load_seed(bundle, cands)
    start, end = window_bounds(seed["snapshot_date"])
    slugs = [c["slug"] for c in seed["companies"]]
    ats = _by_slug(read_jsonl_gz(bundle / ATS_NAME), "ats")
    dom = _by_slug(read_jsonl_gz(bundle / ADS_DOMAIN_NAME), "ads-domain")
    rev = _by_slug(read_jsonl_gz(bundle / ADS_REVERSE_NAME), "ads-reverse")
    for label, recs in (("ats", ats), ("ads-domain", dom), ("ads-reverse", rev)):
        if sorted(recs) != sorted(slugs):
            raise ValueError("%s snapshot does not cover exactly the pinned seed" % label)
    rows: List[Dict[str, Any]] = []
    reverse_rows: List[Dict[str, Any]] = []
    for comp in seed["companies"]:
        slug, domain = comp["slug"], comp["domain"]
        a = ats[slug]
        jobs = a.get("jobs")
        if not isinstance(jobs, list) or not all(isinstance(j, dict) for j in jobs) or not jobs:
            raise ValueError("pinned company %s has no ATS jobs" % slug)
        if a.get("ats_platform") != comp.get("ats_platform") or a.get("ats_slug") != comp.get("ats_slug"):
            raise ValueError("ATS snapshot for %s does not match the pinned board" % slug)
        deduped, removed = dedup_ats_jobs(jobs)
        d = domain_ads_stats(domain, dom[slug], start, end)
        r = reverse_stats(comp["name"], domain, rev[slug], start, end)
        status = classify_ads_status(
            d["c_complete_us_7d_creatives"], d["domain_fetch_ok"],
            d["domain_truncated"] or d["domain_undated_creatives"] > 0 or d["domain_schema_drift"] > 0,
            r["entity_search_ok"], len(r["matched"]), r["advertisers_fetched_ok"], r["reverse_us_7d_creatives"],
            r["reverse_incomplete"])
        size = comp["team_size"]
        rows.append({
            "seed_rank": comp["seed_rank"], "slug": slug, "name": comp["name"], "domain": domain,
            "team_size": int(size) if float(size).is_integer() else size,
            "ats_platform": comp["ats_platform"], "ats_slug": comp["ats_slug"],
            "binding_method": comp.get("binding_method"), "ats_jobs_raw": len(jobs),
            "ats_duplicates_removed": removed, "open_roles": len(deduped),
            "ats_jobs_truncated": a.get("jobs_truncated") is True, "domain_fetch_ok": d["domain_fetch_ok"],
            "c_complete_us_7d_creatives": d["c_complete_us_7d_creatives"],
            "c_complete_us_creatives_seen": d["c_complete_us_creatives_seen"],
            "domain_truncated": d["domain_truncated"],
            "field14_excluded": d["field14_excluded"], "domain_undated_creatives": d["domain_undated_creatives"],
            "entity_search_ok": r["entity_search_ok"], "advertisers_returned": r["advertisers_returned"],
            "matched_advertisers": len(r["matched"]), "advertisers_fetched_ok": r["advertisers_fetched_ok"],
            "reverse_us_7d_creatives": r["reverse_us_7d_creatives"], "reverse_truncated": r["reverse_truncated"],
            "ads_verification_status": status,
        })
        reverse_rows.append({
            "seed_rank": comp["seed_rank"], "slug": slug, "name": comp["name"], "domain": domain,
            "entity_query": rev[slug].get("query"), "entity_search_ok": r["entity_search_ok"],
            "advertisers_returned": r["advertisers_returned"], "matched_advertisers": r["matched"],
            "advertisers_fetched_ok": r["advertisers_fetched_ok"],
            "reverse_us_7d_creatives": r["reverse_us_7d_creatives"], "reverse_truncated": r["reverse_truncated"],
            "reverse_field14_non_null": r["reverse_field14_non_null"],
            "c_complete_us_7d_creatives": d["c_complete_us_7d_creatives"], "ads_verification_status": status,
        })
    median = median_decimal([r["open_roles"] for r in rows])
    for row in rows:
        row["quadrant"] = quadrant_for(row["open_roles"], row["c_complete_us_7d_creatives"], median)
    return {"yc": yc, "seed": seed, "rows": rows, "reverse": reverse_rows, "median": median,
            "window": {"start": start.isoformat(), "end": end.isoformat(), "days": WINDOW_DAYS}}


def _counts(values: Iterable[Any], keys: Sequence[str] = ()) -> Dict[str, int]:
    out = {k: 0 for k in keys}
    for v in values:
        out[str(v)] = out.get(str(v), 0) + 1
    return dict(sorted(out.items()))


def compute_outputs(bundle: Path) -> Dict[str, bytes]:
    data = compute_rows(bundle)
    rows, seed, yc = data["rows"], data["seed"], data["yc"]
    median = _num(data["median"])
    quadrants: Dict[str, Any] = {}
    for key, rule in QUADRANTS:
        members = [r for r in rows if r["quadrant"] == key]
        brief = [{"seed_rank": r["seed_rank"], "slug": r["slug"], "name": r["name"], "domain": r["domain"],
                  "open_roles": r["open_roles"], "c_complete_us_7d_creatives": r["c_complete_us_7d_creatives"],
                  "ads_verification_status": r["ads_verification_status"]} for r in members]
        reps = sorted(brief, key=lambda b: (-b["c_complete_us_7d_creatives"], -b["open_roles"], b["seed_rank"]))
        quadrants[key] = {"rule": rule, "count": len(members), "companies": brief,
                          "representatives": reps[:REPRESENTATIVES]}
    quadrant_doc = {"report_slug": REPORT_SLUG, "basis": "C_complete (field \"14\" domain-bound, US, 7-day window)",
                    "median_open_roles": median, "window": data["window"], "quadrants": quadrants}
    status_counts = _counts((r["ads_verification_status"] for r in rows), ADS_STATUSES)
    reverse_doc = {
        "report_slug": REPORT_SLUG, "note": FIELD14_NOTE, "window": data["window"], "region": "US", "geo_id": 2840,
        "status_counts": status_counts,
        "totals": {
            "companies": len(rows),
            "companies_with_matched_entities": sum(1 for r in data["reverse"] if r["matched_advertisers"]),
            "matched_advertisers": sum(len(r["matched_advertisers"]) for r in data["reverse"]),
            "advertisers_fetched_ok": sum(r["advertisers_fetched_ok"] for r in data["reverse"]),
            "reverse_us_7d_creatives": sum(r["reverse_us_7d_creatives"] for r in data["reverse"]),
            "reverse_field14_non_null": sum(r["reverse_field14_non_null"] for r in data["reverse"]),
            "companies_reverse_truncated": sum(1 for r in data["reverse"] if r["reverse_truncated"]),
        },
        "companies": data["reverse"],
    }
    collection = seed.get("collection_limits")
    binding_log = seed.get("binding_log")
    limits = collection if isinstance(collection, dict) else {}
    dom_trunc = [r for r in rows if r["domain_truncated"]]
    rev_trunc = [r for r in rows if r["reverse_truncated"]]
    any_trunc = [r for r in rows if r["domain_truncated"] or r["reverse_truncated"]]
    pagination = {
        "page_size": ADS_PAGE_SIZE,
        "max_domain_pages": limits.get("max_ads_pages"),
        "max_reverse_pages_per_advertiser": limits.get("max_reverse_pages"),
        "companies_domain_truncated": len(dom_trunc),
        "companies_reverse_truncated": len(rev_trunc),
        "companies_any_ads_truncated": len(any_trunc),
        "truncated_status_counts": _counts((r["ads_verification_status"] for r in any_trunc), ADS_STATUSES),
        "creative_totals_basis": "observed_lower_bound" if any_trunc else "complete_within_page_cap",
        "note": PAGINATION_NOTE,
    }
    summary = {
        "report_slug": REPORT_SLUG, "bundle_schema": BUNDLE_SCHEMA, "snapshot_date": seed["snapshot_date"],
        "region": "US", "geo_id": 2840, "window": data["window"],
        "yc_source": yc.get("source"), "yc_fetched_at": yc.get("fetched_at"),
        "yc_source_total_companies": yc.get("source_total_companies"),
        "yc_candidates_count": len(yc["companies"]), "yc_filter": YC_FILTER_DESCRIPTION,
        "seed_version": SEED_VERSION, "seed_size": len(rows), "seed_selection_rule": seed.get("selection_rule"),
        "binding_method_counts": _counts(r["binding_method"] for r in rows),
        "ats_platform_counts": _counts(r["ats_platform"] for r in rows),
        "ats_jobs_raw_total": sum(r["ats_jobs_raw"] for r in rows),
        "ats_duplicates_removed_total": sum(r["ats_duplicates_removed"] for r in rows),
        "open_roles_total": sum(r["open_roles"] for r in rows),
        "companies_ats_truncated": sum(1 for r in rows if r["ats_jobs_truncated"]),
        "median_open_roles": median,
        "companies_with_c_complete_ads": sum(1 for r in rows if r["c_complete_us_7d_creatives"] > 0),
        "c_complete_us_7d_creatives_total": sum(r["c_complete_us_7d_creatives"] for r in rows),
        "field14_excluded_total": sum(r["field14_excluded"] for r in rows),
        "ads_verification_status_counts": status_counts,
        "ads_pagination_disclosure": pagination,
        "quadrant_counts": {k: quadrants[k]["count"] for k, _ in QUADRANTS},
        "reverse_lookup": reverse_doc["totals"],
        "binding_log": binding_log if isinstance(binding_log, dict) else {},
        "collection_limits": collection if isinstance(collection, dict) else {},
    }
    return {COMPANIES_CSV: render_csv(COMPANY_COLUMNS, rows), QUADRANTS_JSON: render_json(quadrant_doc),
            REVERSE_JSON: render_json(reverse_doc), SUMMARY_JSON: render_json(summary)}


def _diff_lines(a: bytes, b: bytes) -> int:
    la, lb = a.split(b"\n"), b.split(b"\n")
    return sum(1 for x, y in zip(la, lb) if x != y) + abs(len(la) - len(lb))


def verify_bundle(bundle: Path) -> Dict[str, Any]:
    bundle = Path(bundle).resolve()
    errors: List[str] = []
    sha_ok, max_bytes, files_checked = check_sums(bundle, errors)
    diffs: Dict[str, int] = {}
    try:
        outputs = compute_outputs(bundle)
    except Exception as exc:  # any malformed input fails closed
        errors.append("recompute failed: %s: %s" % (type(exc).__name__, str(exc)[:200]))
        outputs = {}
        diffs = {name: 1 for name in EXPECTED_FILES}
    for name, blob in sorted(outputs.items()):
        path = bundle / name
        expected = path.read_bytes() if path.is_file() else b""
        n = _diff_lines(blob, expected) if expected != blob else 0
        if n:
            diffs[name] = n
    diff_count = sum(diffs.values())
    ok = sha_ok and diff_count == 0 and not errors
    return {"ok": ok, "report": REPORT_SLUG, "diff_count": diff_count, "diffs": diffs, "sha256_ok": sha_ok,
            "max_file_bytes": max_bytes, "files_checked": files_checked, "errors": errors}


def main(argv: Optional[Sequence[str]] = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    bundle = Path(args[0]) if args else Path(__file__).resolve().parent
    report = verify_bundle(bundle)
    print(json.dumps(report, sort_keys=True, allow_nan=False))
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
