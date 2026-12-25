#!/usr/bin/env python3
"""Offline verifier for the polymarket-top200-audit bundle (Python 3.9+ standard library only).

Run inside the bundle directory, with no network and no third-party packages:

    python3 -I recompute.py

1. Every bundle file (except SHA256SUMS.txt and __pycache__) must be listed in SHA256SUMS.txt with a matching
   SHA-256, nothing listed may be missing, and every file must be < 5 MiB.
2. expected_wallets.csv, expected_slippage_30.csv and expected_summary.json are recomputed from the raw snapshots
   (leaderboard_top200.json, activities_top200*.jsonl.gz, condition-resolutions.jsonl.gz, fee_rates.json,
   orderbooks_30.jsonl.gz) with the bundled polyedge_stdlib_core.py and compared byte for byte.
Prints one JSON report; exit code 0 iff every check passes.
"""
from __future__ import annotations

import csv
import gzip
import hashlib
import importlib.util
import io
import json
import math
import re
import statistics
import sys
from decimal import ROUND_HALF_EVEN, Context, Decimal, InvalidOperation, localcontext
from pathlib import Path
from typing import Any, Dict, List, Mapping, Optional, Sequence, Tuple

REPORT_SLUG = "polymarket-top200-audit"
BUNDLE_SCHEMA = 1
MAX_FILE_BYTES = 5 * 1024 * 1024
MAX_INFLATED_BYTES = 256 * 1024 * 1024
SUMS_NAME = "SHA256SUMS.txt"
CORE_NAME = "polyedge_stdlib_core.py"
LEADERBOARD_NAME = "leaderboard_top200.json"
ACTIVITY_SINGLE = "activities_top200.jsonl.gz"
RESOLUTIONS_NAME = "condition-resolutions.jsonl.gz"
FEE_RATES_NAME = "fee_rates.json"
ORDERBOOKS_NAME = "orderbooks_30.jsonl.gz"
WALLETS_CSV = "expected_wallets.csv"
SLIPPAGE_CSV = "expected_slippage_30.csv"
SUMMARY_JSON = "expected_summary.json"
EXPECTED_FILES = (WALLETS_CSV, SLIPPAGE_CSV, SUMMARY_JSON)
TARGET_USD = Decimal("500")
NON_MM_MAX_TWO_SIDED = 0.25
NON_MM_MAX_ARB_NOISE = 0.10
TOP_N = 10

_ACTIVITY_PART_RE = re.compile(r"^activities_top200_part(\d{2})\.jsonl\.gz$")
_WALLET_RE = re.compile(r"^0x[0-9a-f]{40}$")
_SUM_LINE_RE = re.compile(r"^([0-9a-f]{64})  ([A-Za-z0-9._-]+)$")
_FORMULA_PREFIXES = ("=", "+", "-", "@", "\t", "\r", "\n")
_DEC_CTX = Context(prec=60, rounding=ROUND_HALF_EVEN)

SLIPPAGE_COLUMNS: Tuple[str, ...] = (
    "book_rank", "market_slug", "question", "token_id", "volume_24hr", "fees_enabled", "fee_rate_known",
    "conservative_taker_fee_rate", "best_bid", "best_ask", "mid_price", "spread_bps", "bid_levels", "ask_levels",
    "ask_depth_usd", "target_usd", "filled_usd", "fill_ratio", "vwap_price", "slippage_vs_best_ask_bps",
    "slippage_vs_mid_bps", "fully_filled_500", "ask_levels_consumed", "conservative_taker_fee_upper_usd",
)


# ---------------------------------------------------------------- strict parsing helpers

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


def read_json(path: Path) -> Any:
    return strict_loads(path.read_bytes())


def read_jsonl_gz(path: Path) -> List[Any]:
    with gzip.open(str(path), "rb") as gz:
        raw = gz.read(MAX_INFLATED_BYTES + 1)
    if len(raw) > MAX_INFLATED_BYTES:
        raise ValueError("%s inflates beyond the safety limit" % path.name)
    return [strict_loads(line) for line in raw.decode("utf-8").splitlines() if line.strip()]


def sanitize_cell(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        return repr(value) if math.isfinite(value) else ""
    if isinstance(value, Decimal):
        return str(value) if value.is_finite() else ""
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


def _q(val: Optional[Decimal], places: int) -> Optional[Decimal]:
    if val is None:
        return None
    return val.quantize(Decimal(1).scaleb(-places), rounding=ROUND_HALF_EVEN, context=_DEC_CTX)


def _f(val: Optional[Decimal], places: int) -> Optional[float]:
    q = _q(val, places)
    return float(q) if q is not None else None


def _finite(val: Any) -> Optional[float]:
    if isinstance(val, bool) or not isinstance(val, (int, float)):
        return None
    f = float(val)
    return f if math.isfinite(f) else None


def _dsum(values: Sequence[float]) -> float:
    total = sum((Decimal(repr(float(v))) for v in values), Decimal(0))
    return float(_q(total, 6))  # type: ignore[arg-type]


# ---------------------------------------------------------------- integrity

def check_sums(bundle: Path, errors: List[str]) -> Tuple[bool, int, int]:
    """(sha256_ok, max_file_bytes, files_checked); fails closed on missing, extra or mismatched files."""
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
    listed: Dict[str, str] = {}
    try:
        text = sums_path.read_bytes().decode("ascii")
    except UnicodeDecodeError:
        errors.append("%s is not ASCII" % SUMS_NAME)
        return False, max_bytes, len(present)
    if not text.endswith("\n"):
        errors.append("%s must end with a newline" % SUMS_NAME)
        ok = False
    for no, line in enumerate(text.split("\n")[:-1] if text.endswith("\n") else text.split("\n"), 1):
        m = _SUM_LINE_RE.match(line)
        if not m:
            errors.append("%s line %d malformed" % (SUMS_NAME, no))
            ok = False
            continue
        digest, name = m.group(1), m.group(2)
        if name in listed or name == SUMS_NAME:
            errors.append("%s line %d lists %s twice or itself" % (SUMS_NAME, no, name))
            ok = False
            continue
        listed[name] = digest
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


def load_core(bundle: Path) -> Any:
    path = bundle / CORE_NAME
    blob = path.read_bytes()
    name = "_bundle_polyedge_stdlib_core_%s" % hashlib.sha256(blob).hexdigest()[:16]
    if name in sys.modules:
        return sys.modules[name]
    spec = importlib.util.spec_from_file_location(name, str(path))
    if spec is None or spec.loader is None:
        raise ImportError("cannot load %s" % CORE_NAME)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module  # dataclasses resolve their module through sys.modules
    saved = sys.dont_write_bytecode
    sys.dont_write_bytecode = True
    try:
        spec.loader.exec_module(module)
    except BaseException:
        sys.modules.pop(name, None)
        raise
    finally:
        sys.dont_write_bytecode = saved
    return module


# ---------------------------------------------------------------- snapshot loaders

def leaderboard_rows(lb: Any) -> List[Dict[str, Any]]:
    if not isinstance(lb, dict) or not isinstance(lb.get("rows"), list):
        raise ValueError("%s needs a rows list" % LEADERBOARD_NAME)
    out: List[Dict[str, Any]] = []
    seen = set()
    for row in lb["rows"]:
        if not isinstance(row, dict) or not isinstance(row.get("wallet"), str) or not _WALLET_RE.match(row["wallet"]):
            raise ValueError("invalid leaderboard row wallet")
        if row["wallet"] in seen:
            raise ValueError("duplicate leaderboard wallet")
        seen.add(row["wallet"])
        rank = row.get("rank")
        if rank is not None and (isinstance(rank, bool) or not isinstance(rank, int) or rank < 1):
            raise ValueError("invalid leaderboard rank")
        name = row.get("user_name")
        if name is not None and not isinstance(name, str):
            raise ValueError("invalid leaderboard user_name")
        out.append({"rank": rank, "wallet": row["wallet"], "user_name": name,
                    "pnl": _finite(row.get("pnl")), "volume": _finite(row.get("volume"))})
    out.sort(key=lambda r: (r["rank"] if r["rank"] is not None else 999999, r["wallet"]))
    return out


def activity_files(bundle: Path) -> List[Path]:
    single = bundle / ACTIVITY_SINGLE
    parts = sorted(p for p in bundle.iterdir() if _ACTIVITY_PART_RE.match(p.name))
    if single.exists() and parts:
        raise ValueError("both single and sharded activity files present")
    if single.exists():
        return [single]
    if not parts:
        raise ValueError("activity snapshot missing")
    for i, p in enumerate(parts):
        if p.name != "activities_top200_part%02d.jsonl.gz" % i:
            raise ValueError("activity shards are not contiguous")
    return parts


def merge_activity_chunks(lines: Sequence[Any]) -> List[Any]:
    """Reassemble wallet records split across consecutive JSONL lines (the collector keeps every line short
    enough for release-shield's single-window context scan). A chunked record carries ``chunk`` / ``chunks``;
    its chunks must be contiguous, ordered 0..chunks-1, non-empty, and share identical metadata. Fails closed."""
    merged: List[Any] = []
    open_rec: Optional[Dict[str, Any]] = None
    open_meta: Optional[Dict[str, Any]] = None
    expect = 0
    for rec in lines:
        if not isinstance(rec, dict):
            raise ValueError("invalid activity record")
        if "chunk" not in rec and "chunks" not in rec:
            if open_rec is not None:
                raise ValueError("incomplete chunked activity record")
            merged.append(rec)
            continue
        idx, total = rec.get("chunk"), rec.get("chunks")
        if (isinstance(idx, bool) or isinstance(total, bool) or not isinstance(idx, int)
                or not isinstance(total, int) or total < 2 or not 0 <= idx < total):
            raise ValueError("invalid activity chunk index")
        events = rec.get("events")
        if not isinstance(events, list) or not events:
            raise ValueError("activity chunk must carry events")
        meta = {k: v for k, v in rec.items() if k not in ("chunk", "events")}
        if idx == 0:
            if open_rec is not None:
                raise ValueError("incomplete chunked activity record")
            open_meta = meta
            open_rec = {k: v for k, v in meta.items() if k != "chunks"}
            open_rec["events"] = list(events)
        else:
            if open_rec is None or open_meta != meta or idx != expect:
                raise ValueError("activity chunks out of order or inconsistent")
            open_rec["events"].extend(events)
        expect = idx + 1
        if expect == total:
            merged.append(open_rec)
            open_rec, open_meta, expect = None, None, 0
    if open_rec is not None:
        raise ValueError("incomplete chunked activity record")
    return merged


def load_activities(bundle: Path) -> Dict[str, Dict[str, Any]]:
    out: Dict[str, Dict[str, Any]] = {}
    lines: List[Any] = []
    for path in activity_files(bundle):
        lines.extend(read_jsonl_gz(path))
    for rec in merge_activity_chunks(lines):
        if not isinstance(rec, dict) or not isinstance(rec.get("wallet"), str) or not _WALLET_RE.match(rec["wallet"]):
            raise ValueError("invalid activity record")
        if rec["wallet"] in out:
            raise ValueError("duplicate activity wallet")
        if not isinstance(rec.get("events"), list) or not all(isinstance(e, dict) for e in rec["events"]):
            raise ValueError("activity events must be a list of objects")
        pages = rec.get("pages_fetched")
        if isinstance(pages, bool) or not isinstance(pages, int) or pages < 0:
            raise ValueError("invalid pages_fetched")
        err = rec.get("fetch_error")
        if err is not None and not isinstance(err, str):
            raise ValueError("invalid fetch_error")
        out[rec["wallet"]] = rec
    return out


def load_fee_rates(path: Path, core: Any) -> Dict[str, float]:
    obj = read_json(path)
    if not isinstance(obj, dict) or not isinstance(obj.get("fee_rates"), list):
        raise ValueError("%s needs a fee_rates list" % FEE_RATES_NAME)
    out: Dict[str, float] = {}
    for row in obj["fee_rates"]:
        if not isinstance(row, dict):
            raise ValueError("invalid fee rate row")
        cid = core._norm_condition_id(row.get("condition_id"))
        rate = _finite(row.get("fee_rate"))
        if not cid or rate is None or not 0.0 <= rate <= 1.0:
            raise ValueError("invalid fee rate row")
        if cid in out:
            raise ValueError("duplicate fee rate condition_id")
        out[cid] = rate
    return out


def _levels(raw: Any, label: str) -> List[Tuple[Decimal, Decimal, str, str]]:
    if not isinstance(raw, list):
        raise ValueError("%s must be a list" % label)
    out = []
    for lvl in raw:
        if (not isinstance(lvl, list) or len(lvl) != 2 or not isinstance(lvl[0], str)
                or not isinstance(lvl[1], str)):
            raise ValueError("%s level must be [price_str, size_str]" % label)
        try:
            p, s = Decimal(lvl[0]), Decimal(lvl[1])
        except InvalidOperation:
            raise ValueError("%s level is not numeric" % label) from None
        if not (p.is_finite() and s.is_finite()) or not (Decimal(0) < p <= Decimal(1)) or not s > 0:
            raise ValueError("%s level out of range" % label)
        out.append((p, s, lvl[0], lvl[1]))
    return out


def book_fee_rate(book: Mapping[str, Any]) -> Tuple[Decimal, bool]:
    if book.get("fees_enabled") is False:
        return Decimal(0), True
    rate = _finite(book.get("fee_rate"))
    if rate is not None and 0.0 <= rate <= 1.0:
        return Decimal(repr(rate)), True
    return Decimal("0.05"), False


def book_slippage(rank: int, book: Mapping[str, Any]) -> Dict[str, Any]:
    """Exact-Decimal $500 market BUY walk of the ask side (pre-fee); fee upper bound = rate x filled notional."""
    if not isinstance(book, dict):
        raise ValueError("orderbook record must be an object")
    asks = sorted(_levels(book.get("asks"), "asks"), key=lambda t: t[0])
    bids = sorted(_levels(book.get("bids"), "bids"), key=lambda t: t[0], reverse=True)
    if not asks:
        raise ValueError("orderbook without asks")
    rate, known = book_fee_rate(book)
    with localcontext(_DEC_CTX):
        best_ask = asks[0][0]
        best_bid = bids[0][0] if bids else None
        mid = (best_bid + best_ask) / 2 if best_bid is not None else None
        spread_bps = (best_ask - best_bid) / mid * 10000 if mid else None
        depth = sum((p * s for p, s, _, _ in asks), Decimal(0))
        remaining, filled, shares, used = TARGET_USD, Decimal(0), Decimal(0), 0
        for p, s, _, _ in asks:
            if remaining <= 0:
                break
            take = min(remaining, p * s)
            shares += take / p
            filled += take
            remaining -= take
            used += 1
        vwap = filled / shares if shares > 0 else None
        slip_ask = (vwap - best_ask) / best_ask * 10000 if vwap is not None else None
        slip_mid = (vwap - mid) / mid * 10000 if vwap is not None and mid else None
        fee_upper = rate * filled
    vol = _finite(book.get("volume_24hr"))
    return {
        "book_rank": rank,
        "market_slug": book.get("market_slug") if isinstance(book.get("market_slug"), str) else None,
        "question": book.get("question") if isinstance(book.get("question"), str) else None,
        "token_id": book.get("token_id") if isinstance(book.get("token_id"), str) else None,
        "volume_24hr": round(vol, 6) if vol is not None else None,
        "fees_enabled": book.get("fees_enabled") if isinstance(book.get("fees_enabled"), bool) else None,
        "fee_rate_known": known,
        "conservative_taker_fee_rate": _q(rate, 6),
        "best_bid": _q(best_bid, 6), "best_ask": _q(best_ask, 6), "mid_price": _q(mid, 6),
        "spread_bps": _q(spread_bps, 4), "bid_levels": len(bids), "ask_levels": len(asks),
        "ask_depth_usd": _q(depth, 6), "target_usd": _q(TARGET_USD, 2), "filled_usd": _q(filled, 6),
        "fill_ratio": _q(filled / TARGET_USD, 6), "vwap_price": _q(vwap, 6),
        "slippage_vs_best_ask_bps": _q(slip_ask, 4), "slippage_vs_mid_bps": _q(slip_mid, 4),
        "fully_filled_500": filled == TARGET_USD, "ask_levels_consumed": used,
        "conservative_taker_fee_upper_usd": _q(fee_upper, 6),
    }


# ---------------------------------------------------------------- aggregates

def _median_dec(vals: Sequence[Decimal]) -> Optional[Decimal]:
    s = sorted(vals)
    if not s:
        return None
    mid = len(s) // 2
    with localcontext(_DEC_CTX):
        return s[mid] if len(s) % 2 else (s[mid - 1] + s[mid]) / 2


def _nearest_rank(vals: Sequence[Decimal], pct: int) -> Optional[Decimal]:
    s = sorted(vals)
    if not s:
        return None
    k = max(1, -(-pct * len(s) // 100))
    return s[k - 1]


def _wallet_brief(row: Mapping[str, Any], a: Any) -> Dict[str, Any]:
    return {"leaderboard_rank": row["rank"], "wallet": a.wallet, "user_name": a.user_name,
            "reported_pnl_usd": a.reported_pnl_usd, "nominal_pre_fee_realized_pnl_usd": a.nominal_pre_fee_realized_pnl_usd,
            "nominal_pre_fee_roi_pct": a.nominal_pre_fee_roi_pct, "nominal_buy_usd": a.nominal_buy_usd,
            "conserved_conditions": a.conserved_conditions, "resolved_conserved_conditions": a.resolved_conserved_conditions,
            "conservation_unknown_ratio": a.conservation_unknown_ratio,
            "fee_rate_known_coverage": a.fee_rate_known_coverage, "copy_eligible": a.copy_eligible,
            "total_events": a.total_events}


def _top(pairs: Sequence[Tuple[Mapping[str, Any], Any]]) -> List[Dict[str, Any]]:
    ranked = sorted(pairs, key=lambda p: (-p[1].nominal_pre_fee_realized_pnl_usd, p[1].wallet))
    return [_wallet_brief(r, a) for r, a in ranked[:TOP_N]]


def build_summary(core: Any, lb: Mapping[str, Any], rows: Sequence[Mapping[str, Any]],
                  acts: Mapping[str, Mapping[str, Any]], audits: Sequence[Tuple[Mapping[str, Any], Any]],
                  resolutions: Mapping[str, Mapping[str, Any]], fee_rates: Mapping[str, float],
                  slip: Sequence[Mapping[str, Any]]) -> Dict[str, Any]:
    limit = core.MAX_CONSERVATION_UNKNOWN_RATIO
    ok_pairs = [(r, a) for r, a in audits if a.conservation_unknown_ratio <= limit]
    eligible = [(r, a) for r, a in audits if a.copy_eligible]
    reasons: Dict[str, int] = {}
    unknown_reasons: Dict[str, int] = {}
    for _r, a in audits:
        for reason in a.disqualification_reasons:
            key = reason.split(" (", 1)[0]
            reasons[key] = reasons.get(key, 0) + 1
        for cond_reasons in a.unknown_condition_reasons.values():
            for reason in cond_reasons:
                unknown_reasons[reason] = unknown_reasons.get(reason, 0) + 1
    cov = [a.fee_rate_known_coverage for _r, a in audits if a.unique_traded_conditions > 0]
    non_mm = [(r, a) for r, a in audits
              if a.two_sided_condition_ratio < NON_MM_MAX_TWO_SIDED and a.arb_noise_ratio <= NON_MM_MAX_ARB_NOISE]
    non_mm_cids = set()
    for r, _a in non_mm:
        for ev in acts[r["wallet"]]["events"]:
            raw = ev.get("condition_id")
            cid = core._norm_condition_id(raw if isinstance(raw, str) else "")
            if cid:
                non_mm_cids.add(cid)
    covered = sum(1 for c in non_mm_cids if c in resolutions)
    slip_vals = [r["slippage_vs_best_ask_bps"] for r in slip if r["slippage_vs_best_ask_bps"] is not None]
    spreads = [r["spread_bps"] for r in slip if r["spread_bps"] is not None]
    collection = lb.get("collection_limits")
    return {
        "report_slug": REPORT_SLUG,
        "bundle_schema": BUNDLE_SCHEMA,
        "snapshot_at": lb.get("snapshot_at"),
        "metric_basis": core.METRIC_BASIS,
        "fee_rate_upper_bound": core.DEFAULT_CONSERVATIVE_FEE_RATE_UPPER_BOUND,
        "max_conservation_unknown_ratio": limit,
        "leaderboard": {"time_period": lb.get("time_period"), "sort_by": lb.get("sort_by")},
        "wallets_requested": len(rows),
        "wallets_fetched": len(audits),
        "wallets_fetch_failed": sum(1 for r in rows if acts.get(r["wallet"], {}).get("fetch_error") is not None
                                    or r["wallet"] not in acts),
        "wallets_with_partial_pages": sum(1 for r, _a in audits if acts[r["wallet"]].get("page_error")),
        "wallets_copy_eligible": len(eligible),
        "wallets_conservation_ok": len(ok_pairs),
        "wallets_conservation_excluded": len(audits) - len(ok_pairs),
        "wallets_with_conversion_events": sum(1 for _r, a in audits if a.conversion_events > 0),
        "wallets_non_market_maker": len(non_mm),
        "non_mm_conditions": len(non_mm_cids),
        "non_mm_conditions_with_resolution_row": covered,
        "non_mm_resolution_coverage": round(covered / len(non_mm_cids), 6) if non_mm_cids else None,
        "total_events": sum(a.total_events for _r, a in audits),
        "total_trade_events": sum(a.trade_events for _r, a in audits),
        "total_conversion_events": sum(a.conversion_events for _r, a in audits),
        "condition_resolutions_count": len(resolutions),
        "resolved_conditions_count": sum(1 for r in resolutions.values() if r.get("resolved") is True),
        "fee_rates_known_count": len(fee_rates),
        "fee_rate_known_coverage_median": round(float(statistics.median(cov)), 6) if cov else None,
        "fee_rate_known_coverage_mean": round(math.fsum(cov) / len(cov), 6) if cov else None,
        "aggregate_basis": "wallets_conservation_ok",
        "aggregate_nominal_buy_usd": _dsum([a.nominal_buy_usd for _r, a in ok_pairs]),
        "aggregate_nominal_realized_out_usd": _dsum([a.nominal_realized_out_usd for _r, a in ok_pairs]),
        "aggregate_nominal_pre_fee_pnl_usd": _dsum([a.nominal_pre_fee_realized_pnl_usd for _r, a in ok_pairs]),
        "aggregate_conservative_fee_drag_upper_usd": _dsum([a.conservative_fee_drag_upper_usd for _r, a in ok_pairs]),
        "disqualification_reason_counts": dict(sorted(reasons.items())),
        "conservation_unknown_reason_counts": dict(sorted(unknown_reasons.items())),
        "slippage_30_summary": {
            "books": len(slip),
            "target_usd": float(TARGET_USD),
            "median_slippage_vs_best_ask_bps": _f(_median_dec(slip_vals), 4),
            "p75_slippage_vs_best_ask_bps": _f(_nearest_rank(slip_vals, 75), 4),
            "p90_slippage_vs_best_ask_bps": _f(_nearest_rank(slip_vals, 90), 4),
            "max_slippage_vs_best_ask_bps": _f(max(slip_vals), 4) if slip_vals else None,
            "fully_filled_count": sum(1 for r in slip if r["fully_filled_500"]),
            "median_spread_bps": _f(_median_dec(spreads), 4),
            "fee_rate_known_books": sum(1 for r in slip if r["fee_rate_known"]),
        },
        "top_eligible_wallets": _top(eligible),
        "top_conserved_wallets": _top(ok_pairs),
        "collection_limits": collection if isinstance(collection, dict) else {},
    }


def compute_outputs(bundle: Path) -> Dict[str, bytes]:
    core = load_core(bundle)
    lb = read_json(bundle / LEADERBOARD_NAME)
    rows = leaderboard_rows(lb)
    acts = load_activities(bundle)
    stray = sorted(set(acts) - {r["wallet"] for r in rows})
    if stray:
        raise ValueError("activity wallets missing from leaderboard: %d" % len(stray))
    resolutions = core.load_condition_resolutions_gz(bundle / RESOLUTIONS_NAME)
    fee_rates = load_fee_rates(bundle / FEE_RATES_NAME, core)
    audits: List[Tuple[Mapping[str, Any], Any]] = []
    for row in rows:
        rec = acts.get(row["wallet"])
        if rec is None or rec.get("fetch_error") is not None:
            continue
        lb_row = {"rank": row["rank"], "user_name": row["user_name"], "pnl": row["pnl"], "volume": row["volume"],
                  "user_id": row["wallet"]}
        audits.append((row, core.audit_wallet_activity(
            row["wallet"], rec["events"], leaderboard_row=lb_row, condition_resolutions=resolutions,
            condition_fee_rates=fee_rates, pages_fetched=rec["pages_fetched"], newest_first=True)))
    books = read_jsonl_gz(bundle / ORDERBOOKS_NAME)
    slip = [book_slippage(i + 1, b) for i, b in enumerate(books)]
    summary = build_summary(core, lb, rows, acts, audits, resolutions, fee_rates, slip)
    return {
        WALLETS_CSV: render_csv(core.POLY_AUDIT_COLUMNS, [a.to_32col_row() for _r, a in audits]),
        SLIPPAGE_CSV: render_csv(SLIPPAGE_COLUMNS, slip),
        SUMMARY_JSON: render_json(summary),
    }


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
