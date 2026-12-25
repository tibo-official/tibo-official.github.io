# ai-saas-signals-2026q4 — recompute bundle

Snapshot date: `2026-12-25` (US, 7-day window `2026-12-19` .. `2026-12-25`) · Seed: `d2b_seed_v1.json` (70 companies)

Verify offline with the Python 3.9+ standard library only (no network, no third-party packages):

```
python3 -I recompute.py
```

`recompute.py` checks every file against `SHA256SUMS.txt` (no missing, extra or altered files, each < 5 MiB), then
re-runs the candidate filter, ATS dedup, field "14" binding, reverse-lookup classification and quadrant split from the
raw snapshots and requires `expected_companies_70.csv`, `expected_quadrants.json`, `expected_reverse_disclosure.json`
and `expected_summary.json` to match byte for byte (`diff_count == 0`). Any 1-byte change makes it exit non-zero.

## Raw snapshots
- `yc_candidates_261.json.gz` — yc-oss `all.json` filtered to `status == "Active"`, `industry == "B2B"`,
  `team_size >= 25` and the `\b(ai|artificial intelligence|llm|llms|machine learning|ml|genai|agentic|copilot|rag|gpt)\b`
  regex (case-insensitive) over name, one-liner, description, tags, subindustry and industries (261 companies).
- `d2b_seed_v1.json` — the first 70 candidates in `(-team_size, slug)` order whose website and hiring board were
  verified: `website_outlink` (a Greenhouse/Lever/Ashby/Workday link on the company site returns >= 1 job) OR
  `board_domain_match` (a probed board with >= 1 job whose job URLs, board content or the company site reference the
  company domain). Unverified slug collisions are rejected. Every website request required all resolved IPs to be
  global public addresses (`SafePublicHTTPSConnection`).
- `ats_raw_70.jsonl.gz` — raw (pre-dedup) jobs; dedup uses `raw_job_id`, falling back to the canonical job URL only
  when `raw_job_id is None` (`0` / `"0"` are real IDs).
- `ads_domain_raw_70.jsonl.gz` — Google Ads Transparency `SearchCreatives` by domain (US geo 2840). A creative enters
  `C_complete` only when field `"14"` equals the company domain or a subdomain and it was shown inside the window.
- `ads_entity_reverse_70.jsonl.gz` — `SearchAdvertisers` legal-entity lookups and `SearchCreatives` by advertiser id.
  Those creatives carry field `"14"` = None, so they are disclosed separately and never enter `C_complete`.

## Classification
- `ACTIVE_DOMAIN_ADS`: `C_complete` 7-day creatives > 0.
- `ZERO_ADS_VERIFIED`: 0 `C_complete` creatives, every fetch succeeded with no page cap reached, >= 1 matched
  advertiser ID, every matched advertiser ID fetched, and 0 reverse-lookup creatives in the window. It covers every
  advertiser ID matched by a bounded name search (top 10 results); it does not prove exhaustive legal-entity discovery.
- `ENTITY_ADS_ONLY_UNBOUND`: 0 `C_complete` creatives but matched advertiser IDs ran ads (disclosed separately).
- `NO_ADVERTISER_ENTITY_FOUND`: 0 `C_complete` creatives and no advertiser matched the company name/domain.
- `INCOMPLETE_VERIFICATION`: a fetch error, page-cap truncation or undated creative left a zero-ads or no-entity
  result unproven.

## Pagination limits
Creative searches return 40 creatives per page and stop at 3 pages per domain and 2
pages per matched advertiser. When a cap is reached (`domain_truncated` / `reverse_truncated` in
`expected_companies_70.csv`), that company's creative counts are observed lower bounds. Truncation never negates a
positive detection, so `ACTIVE_DOMAIN_ADS` / `ENTITY_ADS_ONLY_UNBOUND` stay valid; affected counts are disclosed
under `ads_pagination_disclosure` in `expected_summary.json`.
Quadrants split the seed on `open_roles >= median_open_roles` and `C_complete` 7-day creatives > 0.
