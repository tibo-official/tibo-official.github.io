# polymarket-top200-audit — recompute bundle

Snapshot: `2026-12-25T12:29:19Z` · Metric basis: `activity_pre_fee_nominal` · Fee upper bound: `0.05`

Verify offline with the Python 3.9+ standard library only (no network, no third-party packages):

```
python3 -I recompute.py
```

`recompute.py` checks that every file here is listed in `SHA256SUMS.txt` with a matching SHA-256 (no missing,
extra or altered files, each < 5 MiB), then recomputes `expected_wallets.csv`, `expected_slippage_30.csv` and
`expected_summary.json` from the raw snapshots with `polyedge_stdlib_core.py` and requires a byte-identical
match (`diff_count == 0`). Changing any single byte of any file makes it exit non-zero.

## Raw snapshots
- `leaderboard_top200.json` — `/v2/leaderboard?time_period=month&sort_by=PNL` Top-200 rows.
- `activities_top200*.jsonl.gz` — up to 4 cursor pages (100 events each) of `/v2/activity` per wallet,
  compacted to the audit fields. `/positions` returns HTTP 410 and is never called.
- `condition-resolutions.jsonl.gz` — Gamma condition metadata: `resolved` only for closed markets with an exact
  binary payout vector, plus the CLOB token map (5681 conditions, < 5 MiB).
- `fee_rates.json` — known per-condition taker fee rates; conditions without one use the `0.05` upper bound.
- `orderbooks_30.jsonl.gz` — 30 active CLOB books (best-ask token) for the `$500` buy-slippage walk.

## Method boundaries
- `/v2/activity` TRADE rows carry no separate fee field. A trade is admitted only when
  `usdc_size == round(size * price, 6)`, so every PnL figure is a pre-fee nominal value; fees are disclosed
  separately as `conservative_fee_drag_upper_usd`. Fee-enabled trades whose `usdc_size` embeds a taker fee
  (observed live: `rate x p x (1 - p) x size`) fail that identity and are fail-closed as `TRADE_USDC_MISMATCH`.
- Any `CONVERSION` (cross-condition neg-risk conversion) puts its condition in the conservation-unknown set
  (fail closed); wallets above 20% unknown conditions are flagged `CONSERVATION_UNKNOWN_GT_20PCT`.
- Slippage is an exact-Decimal walk of the ask side for a `$500` market buy, pre-fee; the fee column is an upper
  bound (`rate x filled notional`).
- Read-only public endpoints only; this bundle holds no credentials and nothing in it accepts private keys.
