"""Pure-stdlib Polymarket activity audit: pre-fee nominal PnL over share-conserved conditions only.

Metric basis is `activity_pre_fee_nominal`: /v2/activity TRADE rows carry no fee field
(usdc_size == round(size * price, 6), checked exactly at 6 decimals), so fees are disclosed separately as an
upper-bound drag. Events are replayed chronologically per condition with exact `Decimal` share balances and an
average-cost basis; any condition whose share ledger cannot be fully verified is fail-closed into the
conservation-unknown set and contributes nothing to nominal PnL.
"""
from __future__ import annotations

import datetime as dt
import gzip
import io
import json
import math
import os
import re
import statistics
import tempfile
from dataclasses import dataclass, field
from decimal import (ROUND_HALF_EVEN, Context, Decimal, DecimalException, DivisionByZero, Inexact,
                     InvalidOperation, Overflow, localcontext)
from pathlib import Path
from typing import Any, Dict, Iterable, List, Mapping, Optional, Set, Tuple, Union

METRIC_BASIS = "activity_pre_fee_nominal"
DEFAULT_CONSERVATIVE_FEE_RATE_UPPER_BOUND = 0.05
MAX_CONSERVATION_UNKNOWN_RATIO = 0.20
USDC_DECIMALS = 6
REWARD_EVENT_TYPES = frozenset({"REWARD", "MAKER_REBATE", "TAKER_REBATE", "YIELD", "REFERRAL_REWARD"})
KNOWN_LEDGER_TYPES = frozenset({"TRADE", "SPLIT", "MERGE", "CONVERSION", "REDEEM"})
ORPHAN_CONVERSION_BUCKET = "__orphan_conversion__"
ORPHAN_EVENT_BUCKET = "__orphan_event__"
RESOLUTIONS_MAX_BYTES = 5 * 1024 * 1024
_RESOLUTIONS_MAX_INFLATED = 64 * 1024 * 1024

_ZERO = Decimal(0)
_ONE = Decimal(1)
_USDC_Q = Decimal(1).scaleb(-USDC_DECIMALS)
_COST_Q = Decimal("1e-18")
# Why: ledger checks compare exact values; any operation that would round raises Inexact -> fail closed.
_EXACT_CTX = Context(prec=200, rounding=ROUND_HALF_EVEN,
                     traps=[Inexact, InvalidOperation, DivisionByZero, Overflow])
_ROUND_CTX = Context(prec=200, rounding=ROUND_HALF_EVEN, traps=[InvalidOperation, DivisionByZero, Overflow])
# Why: ROI is a rounded display ratio (1/3 never terminates); dividing in Decimal keeps a tiny positive cost
# (e.g. 1e-400) from underflowing to a 0.0 float divisor.
_RATIO_CTX = Context(prec=34, rounding=ROUND_HALF_EVEN, traps=[InvalidOperation, DivisionByZero])

POLY_AUDIT_COLUMNS: Tuple[str, ...] = (
    "wallet", "user_name", "leaderboard_rank", "reported_pnl_usd", "reported_volume_usd", "metric_basis",
    "pages_fetched", "total_events", "trade_events", "split_events", "merge_events", "conversion_events",
    "redeem_events", "reward_events", "arb_noise_ratio", "unique_traded_conditions", "two_sided_conditions",
    "two_sided_condition_ratio", "conserved_conditions", "conservation_unknown_conditions",
    "conservation_unknown_ratio", "resolved_conserved_conditions", "winning_conserved_conditions",
    "median_hold_seconds", "nominal_buy_usd", "nominal_realized_out_usd", "nominal_pre_fee_realized_pnl_usd",
    "nominal_pre_fee_roi_pct", "fee_rate_known_coverage", "conservative_fee_drag_upper_usd", "copy_eligible",
    "disqualification_reasons",
)


@dataclass(frozen=True)
class AuditThresholds:
    max_arb_noise_ratio: float = 0.10
    max_two_sided_condition_ratio: float = 0.25
    min_median_hold_seconds: float = 180.0
    mm_flip_window_seconds: float = 14_400.0
    min_directional_trades: int = 5
    min_closed_positions_for_estimate: int = 10
    min_historical_edge_pct: float = 0.5
    max_conservation_unknown_ratio: float = MAX_CONSERVATION_UNKNOWN_RATIO


def _pick(obj: Mapping[str, Any], *keys: str) -> Any:
    for k in keys:
        val = obj.get(k)
        if val not in (None, ""):
            return val
    return None


def _finite(val: Any) -> Optional[float]:
    if val is None or val == "" or isinstance(val, bool):
        return None
    try:
        f = float(val)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) else None


def _dec(val: Any) -> Optional[Decimal]:
    """Exact Decimal(str(val)) of a finite real (int/float/Decimal or numeric str); bools, blanks, NaN/inf are None."""
    if isinstance(val, bool) or not isinstance(val, (int, float, str, Decimal)):
        return None
    try:
        d = Decimal(val.strip() if isinstance(val, str) else str(val))
        ok = d.is_finite() and math.isfinite(float(d))
    except (ArithmeticError, ValueError):
        return None
    return d if ok else None


def _q6(val: Decimal) -> Decimal:
    return val.quantize(_USDC_Q, rounding=ROUND_HALF_EVEN, context=_ROUND_CTX)


def _roi_pct(cost: Decimal, out: Decimal) -> Optional[float]:
    """(out - cost) / cost x 100 divided in Decimal; None unless cost > 0 (may be +inf for a vanishing cost)."""
    if not cost > _ZERO:
        return None
    with localcontext(_RATIO_CTX):
        return float((out - cost) / cost * 100)


def _reject_constant(token: str) -> Any:
    raise ValueError("non-finite JSON constant %r" % token)


def _reject_duplicate_json_keys(pairs: List[Tuple[str, Any]]) -> Dict[str, Any]:
    out: Dict[str, Any] = {}
    for k, v in pairs:
        if k in out:
            raise ValueError("Duplicate JSON object key: %r" % (k,))
        out[k] = v
    return out


def _strict_json_loads(text: Union[str, bytes]) -> Any:
    """json.loads that rejects NaN/Infinity and duplicate object keys (a repeated key would silently drop one)."""
    return json.loads(text, object_pairs_hook=_reject_duplicate_json_keys, parse_constant=_reject_constant)


def _epoch_seconds(val: Any) -> Optional[float]:
    f = _finite(val)
    if f is not None:
        return (f / 1000.0 if f > 1e12 else f) if f > 0 else None
    if isinstance(val, str) and val.strip():
        try:
            ts = dt.datetime.fromisoformat(val.strip().replace("Z", "+00:00")).timestamp()
        except ValueError:
            return None
        return ts if math.isfinite(ts) and ts > 0 else None
    return None


def extract_activity_rows(payload: Any) -> List[Dict[str, Any]]:
    if isinstance(payload, dict):
        payload = payload.get("data")
    if isinstance(payload, list):
        return [r for r in payload if isinstance(r, dict)]
    return []


class _Stats:
    """Order-independent per-condition activity statistics (fee drag, two-sided, hold time)."""

    __slots__ = ("trade_count", "trade_notional", "tokens", "buy_ts", "sell_ts", "redeem_ts", "sides_no_ts")

    def __init__(self) -> None:
        self.trade_count = 0
        self.trade_notional = 0.0
        self.tokens: Set[str] = set()
        self.buy_ts: List[float] = []
        self.sell_ts: List[float] = []
        self.redeem_ts: List[float] = []
        self.sides_no_ts: Set[str] = set()

    def add_trade(self, row: Mapping[str, Any], ts: Optional[float]) -> None:
        self.trade_count += 1
        side = str(_pick(row, "side") or "").strip().upper()
        size = _finite(_pick(row, "size", "shares"))
        price = _finite(_pick(row, "price"))
        explicit = _finite(_pick(row, "usdc_size", "usdcSize"))
        if size is None or size <= 0 or price is None or price <= 0 or price > 1:
            if explicit is not None and explicit > 0:
                self.trade_notional += explicit
            return
        self.trade_notional += max(round(size * price, USDC_DECIMALS), explicit or 0.0)
        if side not in ("BUY", "SELL"):
            return
        tok, oi, _why = _event_identity(row, "TRADE")
        if tok or oi is not None:
            self.tokens.add(tok or "idx:%d" % oi)
        if ts is not None:
            (self.buy_ts if side == "BUY" else self.sell_ts).append(ts)
        else:
            self.sides_no_ts.add(side)


def _clean_token_id(val: Any) -> Optional[str]:
    """A token id is a non-empty str or an int (as decimal str); lists, dicts, bools, floats etc. are None."""
    if isinstance(val, bool):
        return None
    if isinstance(val, int):
        return str(val)
    if isinstance(val, str) and val.strip():
        return val.strip()
    return None


def _clean_outcome_index(val: Any) -> Optional[int]:
    """Binary outcome index: int 0/1 or the digit strings "0"/"1"; bools, floats, lists, 999 etc. are None."""
    if isinstance(val, bool):
        return None
    if isinstance(val, int):
        return val if val in (0, 1) else None
    if isinstance(val, str) and val.strip() in ("0", "1"):
        return int(val.strip())
    return None


_NOT_APPLICABLE_OUTCOME = 999  # /v2/activity puts 999 on SPLIT/MERGE/REDEEM rows
_EVENT_TOKEN_KEYS = ("token_id", "tokenId", "asset", "asset_id")
_EVENT_OUTCOME_KEYS = ("outcome_index", "outcomeIndex")


def _event_identity(row: Mapping[str, Any], ev: str) -> Tuple[str, Optional[int], str]:
    """(token or "", binary outcome or None, fail reason) of an activity row, validating EVERY present alias.

    None/"" aliases are absent; any other value must be a valid scalar, and all present aliases must agree.
    Only non-TRADE rows may carry the API's 999 "not applicable" outcome marker.
    """
    toks: Set[str] = set()
    for k in _EVENT_TOKEN_KEYS:
        val = row.get(k)
        if val is None or val == "":
            continue
        tok = _clean_token_id(val)
        if tok is None:
            return "", None, "INVALID_TOKEN_IDENTITY"
        toks.add(tok)
    outs: Set[int] = set()
    for k in _EVENT_OUTCOME_KEYS:
        val = row.get(k)
        if val is None or val == "" or (ev != "TRADE" and val == _NOT_APPLICABLE_OUTCOME):
            continue
        oi = _clean_outcome_index(val)
        if oi is None:
            return "", None, "INVALID_OUTCOME_INDEX"
        outs.add(oi)
    if len(toks) > 1 or len(outs) > 1:
        return "", None, "CONFLICTING_TOKEN_IDENTITY"
    return min(toks, default=""), min(outs, default=None), ""


_TOKEN_MAP_KEYS = ("outcome_tokens", "outcomeTokens", "tokens", "clob_token_ids", "clobTokenIds")
_ENTRY_TOKEN_KEYS = ("token_id", "tokenId", "asset", "asset_id", "id")
_ENTRY_OUTCOME_KEYS = ("outcome_index", "outcomeIndex", "index")


def _alias_values(entry: Mapping[str, Any], keys: Tuple[str, ...], clean: Any) -> Optional[List[Any]]:
    """Cleaned value of every PRESENT alias; None when any present alias (explicit null included) is invalid."""
    vals: List[Any] = []
    for k in keys:
        if k in entry:
            v = clean(entry[k])
            if v is None:
                return None
            vals.append(v)
    return vals


def _token_entry(entry: Mapping[str, Any], outer: Optional[int],
                 outer_is_assertion: bool) -> Tuple[Optional[Tuple[str, int]], str]:
    """((token, outcome), reason) of one dict map element; every present alias is validated and must agree.

    A list position is only a default outcome; an outer map key is an assertion the nested aliases must match.
    """
    toks = _alias_values(entry, _ENTRY_TOKEN_KEYS, _clean_token_id)
    outs = _alias_values(entry, _ENTRY_OUTCOME_KEYS, _clean_outcome_index)
    if not toks or outs is None:
        return None, "INVALID_TOKEN_MAP"
    if len(set(toks)) > 1 or len(set(outs)) > 1:
        return None, "CONFLICTING_TOKEN_IDENTITY"
    if outs and outer_is_assertion and outer is not None and outs[0] != outer:
        return None, "CONFLICTING_TOKEN_IDENTITY"
    outcome = outs[0] if outs else outer
    if outcome is None:
        return None, "INVALID_TOKEN_MAP"
    return (toks[0], outcome), ""


def _map_pairs(raw: Any) -> Tuple[List[Tuple[str, int]], str]:
    """(token, outcome) pairs of ONE token-map representation, or a fail-closed reason.

    The representation must on its own be a complete binary map: two distinct tokens covering outcomes {0, 1}.
    """
    if isinstance(raw, str):
        try:
            raw = _strict_json_loads(raw)
        except (ValueError, RecursionError):
            return [], "INVALID_TOKEN_MAP"
    if isinstance(raw, Mapping):
        items = [(_clean_outcome_index(k), k, v, True) for k, v in raw.items()]
    elif isinstance(raw, (list, tuple)):
        items = [(pos, pos, v, False) for pos, v in enumerate(raw)]
    else:
        return [], "INVALID_TOKEN_MAP"
    if len(items) != 2:
        return [], "INVALID_TOKEN_MAP"
    pairs: List[Tuple[str, int]] = []
    for outer, label, val, keyed in items:
        if isinstance(val, Mapping):
            pair, why = _token_entry(val, outer, keyed)
            if why or pair is None:
                return [], why or "INVALID_TOKEN_MAP"
            if keyed and outer is None and _clean_token_id(label) != pair[0]:
                return [], "INVALID_TOKEN_MAP"  # an outer key is either an outcome index or the nested token
            pairs.append(pair)
            continue
        tok = _clean_token_id(val)
        if outer is None or tok is None:
            return [], "INVALID_TOKEN_MAP"
        pairs.append((tok, outer))
    toks = {t for t, _ in pairs}
    outs = {o for _, o in pairs}
    if len(toks) == 2 and outs == {0, 1}:
        return pairs, ""
    return [], "INVALID_TOKEN_MAP" if len(toks) == len(outs) == 1 else "CONFLICTING_TOKEN_IDENTITY"


def _resolution_token_pairs(res: Any) -> Tuple[List[Tuple[str, int]], Set[str]]:
    """(token, outcome) pairs from EVERY token-map representation in a resolution record, and fail reasons.

    A present map key with a null value is malformed, not absent. Each representation is validated alone; the
    caller binds all pairs through one bidirectional identity, so representations that disagree conflict there.
    The winning token/index pair is an assertion to be checked against this map, never a source of it.
    """
    if not isinstance(res, Mapping):
        return [], set()
    pairs: List[Tuple[str, int]] = []
    reasons: Set[str] = set()
    for name in _TOKEN_MAP_KEYS:
        if name not in res:
            continue
        map_pairs, why = _map_pairs(res[name])
        if why:
            reasons.add(why)
            continue
        pairs.extend(map_pairs)
    return pairs, reasons


_WIN_INDEX_KEYS = ("winning_outcome_index", "winningOutcomeIndex")
_WIN_TOKEN_KEYS = ("winning_token_id", "winningTokenId")
_PAYOUT_KEYS = ("payouts", "payout_vector", "payoutVector")
_NUMERATOR_KEYS = ("payout_numerators", "payoutNumerators")
_DENOMINATOR_KEYS = ("payout_denominator", "payoutDenominator")
_Payout = Tuple[Decimal, Decimal]


def _present(res: Mapping[str, Any], keys: Tuple[str, ...]) -> List[Any]:
    return [res[k] for k in keys if res.get(k) is not None]


def _real(val: Any) -> Optional[Decimal]:
    if isinstance(val, bool) or not isinstance(val, (int, float)):
        return None
    return _dec(val)


def _payout_vector(raw: Any, tok2out: Mapping[str, int], denom: Decimal = _ONE) -> Optional[_Payout]:
    """Strict binary payout vector (outcome 0, outcome 1): two exact reals in [0, 1] summing to exactly 1."""
    vals: Dict[int, Decimal] = {}
    if isinstance(raw, Mapping):
        items = list(raw.items())
    elif isinstance(raw, (list, tuple)):
        items = list(enumerate(raw))
    else:
        return None
    if len(items) != 2:
        return None
    for key, val in items:
        out = _clean_outcome_index(key)
        if out is None and isinstance(raw, Mapping):
            tok = _clean_token_id(key)
            out = tok2out.get(tok) if tok is not None else None
        num = _real(val)
        if out is None or num is None or out in vals:
            return None
        try:
            pps = _EXACT_CTX.divide(num, denom)
        except DecimalException:  # a non-terminating payout rate can never be conserved exactly
            return None
        if not _ZERO <= pps <= _ONE:
            return None
        vals[out] = pps
    if vals[0] + vals[1] != _ONE:
        return None
    return vals[0], vals[1]


def _resolution_vector(res: Mapping[str, Any], tok2out: Mapping[str, int]) -> Tuple[Optional[_Payout], str]:
    """Every payout representation in the record is validated in full; all of them must agree exactly."""
    denoms = _present(res, _DENOMINATOR_KEYS)
    numerators = _present(res, _NUMERATOR_KEYS)
    denom = _ONE
    if denoms:
        ds = [_real(d) for d in denoms]
        if not numerators or any(d is None or d <= 0 for d in ds) or len(set(ds)) > 1:
            return None, "INVALID_PAYOUT_VECTOR"
        denom = ds[0] or _ONE
    vecs = [_payout_vector(raw, tok2out) for raw in _present(res, _PAYOUT_KEYS)]
    vecs += [_payout_vector(raw, tok2out, denom) for raw in numerators]
    if any(v is None for v in vecs):
        return None, "INVALID_PAYOUT_VECTOR"
    if not vecs:
        return None, ""
    first = vecs[0]
    if any(v != first for v in vecs[1:]):
        return None, "CONTRADICTORY_RESOLUTION"
    return first, ""


def _resolution_payouts(res: Optional[Mapping[str, Any]], ident: "_Identity") -> Tuple[Optional[_Payout], str]:
    """(validated payout vector, fail-closed reason).

    All winner assertions (payout vector, winning outcome index, winning token) are collected and validated
    before any is used; a winning token must map through the condition's trade-derived or resolution token
    map, and every assertion present must name the same single winner.
    """
    if res is None:
        return None, ""
    pv, why = _resolution_vector(res, ident.tok2out)
    if why:
        return None, why
    idxs = [_clean_outcome_index(v) for v in _present(res, _WIN_INDEX_KEYS)]
    if any(i is None for i in idxs) or len(set(idxs)) > 1:
        return None, "CONTRADICTORY_RESOLUTION"
    tok_idxs: List[Optional[int]] = []
    for raw in _present(res, _WIN_TOKEN_KEYS):
        tok = _clean_token_id(raw)
        mapped = ident.tok2out.get(tok) if tok is not None else None
        if mapped is None:
            return None, "UNMAPPED_WINNING_TOKEN"
        tok_idxs.append(mapped)
    winners = set(idxs) | set(tok_idxs)
    if len(winners) > 1:
        return None, "CONTRADICTORY_RESOLUTION"
    if not winners:
        return pv, ""
    win = winners.pop()
    single = (_ONE, _ZERO) if win == 0 else (_ZERO, _ONE)
    if pv is not None and pv != single:
        return None, "CONTRADICTORY_RESOLUTION"
    return single, ""


class _Identity:
    """Strict bidirectional token <-> binary outcome mapping for one condition."""

    __slots__ = ("tok2out", "out2tok", "reasons")

    def __init__(self) -> None:
        self.tok2out: Dict[str, int] = {}
        self.out2tok: Dict[int, str] = {}
        self.reasons: Set[str] = set()

    def bind(self, tok: str, outcome: int) -> None:
        if self.tok2out.get(tok, outcome) != outcome or self.out2tok.get(outcome, tok) != tok:
            self.reasons.add("CONFLICTING_TOKEN_IDENTITY")
            return
        self.tok2out[tok] = outcome
        self.out2tok[outcome] = tok

    @classmethod
    def build(cls, events: Iterable[Tuple[Any, int, str, Mapping[str, Any]]], split_merge: bool,
              res: Any) -> "_Identity":
        ident = cls()
        sm_tokens: Set[str] = set()
        for _ts, _idx, ev, row in events:
            if ev not in ("TRADE", "REDEEM", "SPLIT", "MERGE"):
                continue
            tok, oi, why = _event_identity(row, ev)
            if why:
                ident.reasons.add(why)
                continue
            if ev in ("SPLIT", "MERGE"):
                if tok:
                    sm_tokens.add(tok)
                    if oi is not None:
                        ident.bind(tok, oi)
                continue
            if ev == "TRADE":
                if not tok and oi is None:
                    ident.reasons.add("MISSING_TOKEN_IDENTITY")  # never pooled under a shared placeholder key
                    continue
            if tok:
                sm_tokens.add(tok)
                if oi is not None:
                    ident.bind(tok, oi)
        if split_merge and len(sm_tokens) > 2:
            ident.reasons.add("SPLIT_MERGE_NON_BINARY")
        pairs, map_reasons = _resolution_token_pairs(res)
        ident.reasons |= map_reasons
        for tok, outcome in pairs:
            ident.bind(tok, outcome)
        return ident


class _Ledger:
    """Chronological exact-Decimal share ledger for one condition; the first failed check records a reason and stops it.

    Legs are keyed "0"/"1" whenever the outcome is known (event or bidirectional token map), else
    "tok:<id>" (directional conditions only). Directional conditions: average-cost basis, so a SELL realizes
    avg_cost * shares_sold and later purchases never change earlier realized PnL. SPLIT/MERGE conditions:
    strict binary legs "0"/"1" and PnL only once every leg is closed, because splitting the pooled split cost
    across two legs would be a guess. Every balance is lifetime-cumulative and exact: held = acquired - disposed,
    and a disposal is admitted only while held > 0 and qty <= held, with no epsilon. Binary complete-set rule:
    with a validated payout vector p, redemptions + settlement never exceed shares x p[leg]; without one, the
    observed per-share redemption rates of the legs may not sum above $1.00 and total redemptions never exceed
    the largest acquired leg.
    """

    def __init__(self, split_merge: bool, ident: _Identity, res: Any) -> None:
        self.sm = split_merge
        self.ident = ident
        self.res = res if isinstance(res, Mapping) and res.get("resolved") is True else None
        self.acq: Dict[str, Decimal] = {}  # leg -> cumulative BUY + SPLIT shares
        self.disp: Dict[str, Decimal] = {}  # leg -> cumulative SELL + MERGE + REDEEM + settled shares
        self.cost: Dict[str, Decimal] = {}  # directional leg -> open average-cost basis
        self.leg_redeemed: Dict[str, Tuple[Decimal, Decimal]] = {}  # leg -> (cumulative shares, cumulative usd)
        self.leg_paid: Dict[str, Decimal] = {}  # leg -> cumulative redemption usd attributed under a known payout
        self.unattrib_sh = self.unattrib_usd = _ZERO  # complete-set redemptions without a leg
        self.redeem_total = _ZERO
        self.realized_cost = self.realized_out = _ZERO
        self.redeem_paid = self.redeem_cap = _ZERO
        self.acquired = self.disposed = False
        self.reasons: Set[str] = set(ident.reasons)
        self.pv, why = _resolution_payouts(self.res, ident)
        if why:
            self.reasons.add(why)

    # -- identity
    def _leg(self, row: Mapping[str, Any], ev: str) -> Optional[str]:
        tok, oi, _why = _event_identity(row, ev)  # _Identity.build already failed every invalid row closed
        if oi is None and tok:
            oi = self.ident.tok2out.get(tok)
        if oi is not None:
            return str(oi)
        if tok:
            if self.sm:
                self.reasons.add("UNMAPPED_SPLIT_LEG")
                return None
            return "tok:" + tok
        return None

    def _pps(self, leg: str) -> Tuple[Optional[Decimal], str]:
        """Resolution payout per share for a leg (from the validated vector), or (None, fail-closed reason)."""
        if self.pv is None:
            return None, "RESOLUTION_PAYOUT_UNKNOWN"
        if leg.startswith("tok:"):
            return None, "UNMAPPED_RESOLUTION_LEG"
        return self.pv[int(leg)], ""

    def _held(self, key: str) -> Decimal:
        return self.acq.get(key, _ZERO) - self.disp.get(key, _ZERO)

    def _live(self) -> Dict[str, Decimal]:
        """Every leg with a genuinely positive balance (no dust filter)."""
        held = {k: self._held(k) for k in sorted(self.acq)}
        return {k: q for k, q in held.items() if q > _ZERO}

    def _fail(self, reason: str) -> bool:
        self.reasons.add(reason)
        return False

    # -- redemption payout caps
    def _book_redemption(self, usd: Decimal, cap: Decimal) -> bool:
        self.redeem_paid += usd
        self.redeem_cap += cap
        return self.redeem_paid <= self.redeem_cap or self._fail("IMPOSSIBLE_REDEMPTION_PAYOUT")

    def _book_rate(self, leg: str, shares: Decimal, usd: Decimal) -> bool:
        """Observed rate per leg = cumulative usd / cumulative shares; one complete set pays at most $1.00.

        sum(u_i / s_i) <= 1 is checked division-free as sum(u_i * prod_{j != i} s_j) <= prod(s_j).
        """
        prev_sh, prev_usd = self.leg_redeemed.get(leg, (_ZERO, _ZERO))
        self.leg_redeemed[leg] = (prev_sh + shares, prev_usd + usd)
        legs = [(s, u) for s, u in self.leg_redeemed.values() if s > _ZERO]
        prod = _ONE
        for s, _u in legs:
            prod *= s
        lhs = _ZERO
        for i, (_s, u) in enumerate(legs):
            term = u
            for j, (s_j, _u) in enumerate(legs):
                if j != i:
                    term *= s_j
            lhs += term
        if len(self.leg_redeemed) > 2 or any(u > s for s, u in legs) or lhs > prod:
            return self._fail("IMPOSSIBLE_REDEMPTION_PAYOUT")
        return True

    def _book_leg_paid(self, leg: str, usd: Decimal, pps: Decimal) -> bool:
        """Per leg under a known payout: cumulative redeemed usd <= cumulative redeemed shares x p."""
        self.leg_paid[leg] = self.leg_paid.get(leg, _ZERO) + usd
        sh = self.leg_redeemed.get(leg, (_ZERO, _ZERO))[0]
        return self.leg_paid[leg] <= sh * pps or self._fail("IMPOSSIBLE_REDEMPTION_PAYOUT")

    def _book_total(self, usd: Decimal) -> bool:
        """Condition-wide: all redemptions together never pay more than the largest acquired leg (p0 + p1 = 1)."""
        self.redeem_total += usd
        cap = max(self.acq.values(), default=_ZERO)
        return self.redeem_total <= cap or self._fail("IMPOSSIBLE_REDEMPTION_PAYOUT")

    # -- events
    def _acquire(self, key: str, qty: Decimal) -> None:
        self.acq[key] = self.acq.get(key, _ZERO) + qty
        self.acquired = True

    def _dispose(self, legs: Mapping[str, Decimal], reason: str) -> bool:
        """Admit a disposal only when 0 < qty <= held on every leg (exact); releases directional cost basis."""
        held = {key: self._held(key) for key in legs}
        for key, qty in legs.items():
            if qty <= _ZERO or held[key] <= _ZERO or qty > held[key]:
                return self._fail(reason)
        for key, qty in legs.items():
            self.disp[key] = self.disp.get(key, _ZERO) + qty
            if self.sm:
                continue
            basis = self.cost.get(key, _ZERO)
            if qty == held[key]:
                released = basis
            else:
                with localcontext(_ROUND_CTX):
                    released = min(basis, (basis * qty / held[key]).quantize(_COST_Q))
            self.cost[key] = basis - released
            self.realized_cost += released
        return True

    def trade(self, row: Mapping[str, Any]) -> None:
        side = str(_pick(row, "side") or "").strip().upper()
        size = _dec(_pick(row, "size", "shares"))
        price = _dec(_pick(row, "price"))
        raw_usdc = _pick(row, "usdc_size", "usdcSize")
        if side not in ("BUY", "SELL"):
            self.reasons.add("TRADE_BAD_SIDE")
            return
        if size is None or size <= _ZERO or price is None or price <= _ZERO or price > _ONE:
            self.reasons.add("TRADE_BAD_PRICE_OR_SIZE")
            return
        if raw_usdc in (None, ""):
            self.reasons.add("TRADE_USDC_MISSING")
            return
        usdc = _dec(raw_usdc)
        if usdc is None or usdc != _q6(size * price):  # usdc itself is never rounded: sub-micro USDC fails
            self.reasons.add("TRADE_USDC_MISMATCH")
            return
        key = self._leg(row, "TRADE")
        if key is None:
            if not self.reasons:
                self.reasons.add("MISSING_TOKEN_IDENTITY")
            return
        if side == "BUY":
            self._acquire(key, size)
            if self.sm:
                self.realized_cost += usdc
            else:
                self.cost[key] = self.cost.get(key, _ZERO) + usdc
            return
        if not self._dispose({key: size}, "PRE_WINDOW_INVENTORY"):
            return
        self.disposed = True
        self.realized_out += usdc

    def split_merge(self, row: Mapping[str, Any], is_split: bool) -> None:
        size = _dec(_pick(row, "size", "shares"))
        raw_usdc = _pick(row, "usdc_size", "usdcSize")
        if size is None or size <= _ZERO:
            self.reasons.add("SPLIT_MERGE_BAD_SIZE")
            return
        usdc = size if raw_usdc in (None, "") else _dec(raw_usdc)
        if usdc is None or usdc != size:  # one complete set is exactly $1.00: any drift would compound
            self.reasons.add("SPLIT_MERGE_USDC_MISMATCH")
            return
        if is_split:
            for side in ("0", "1"):
                self._acquire(side, size)
            self.realized_cost += size
            return
        if not self._dispose({"0": size, "1": size}, "PRE_WINDOW_INVENTORY"):
            return
        self.realized_out += size
        self.disposed = True

    def redeem(self, row: Mapping[str, Any]) -> None:
        shares = _dec(_pick(row, "size", "shares"))
        usd = _dec(_pick(row, "usdc_size", "usdcSize"))
        if shares is None or shares <= _ZERO:
            self.reasons.add("REDEEM_SHARES_UNKNOWN")
            return
        if usd is None or usd < _ZERO:
            self.reasons.add("REDEEM_PAYOUT_UNKNOWN")
            return
        if usd > shares:  # one outcome share redeems for at most $1.00, exactly
            self.reasons.add("REDEEM_PAYOUT_EXCEEDS_SHARES")
            return
        live = self._live()
        if not self.acquired:
            self.reasons.add("REDEEM_WITHOUT_ACQUISITION")
            return
        key = self._leg(row, "REDEEM")
        if self.reasons:
            return
        if not live or shares > sum(live.values(), _ZERO):
            self.reasons.add("EXCESS_OR_PRE_WINDOW_REDEEM")
            return
        if key is None and len(live) == 1:
            key = next(iter(live))
        if key is not None:
            if not self._dispose({key: shares}, "EXCESS_OR_PRE_WINDOW_REDEEM"):
                return
            pps: Optional[Decimal] = None
            if self.res is not None:
                pps, why = self._pps(key)
                if pps is None:  # a resolved condition never pays a leg the payout vector cannot price
                    self.reasons.add("UNMAPPED_REDEEM_LEG" if key.startswith("tok:") else why)
                    return
                if usd > shares * pps:
                    self.reasons.add("REDEEM_ON_LOSING_OUTCOME" if pps == _ZERO else "IMPOSSIBLE_REDEMPTION_PAYOUT")
                    return
                if not self._book_redemption(usd, shares * pps):
                    return
            if not self._book_rate(key, shares, usd):
                return
            if pps is not None and not self._book_leg_paid(key, usd, pps):
                return
        else:
            # Unattributed redeem with several legs held: only one leg can pay, so neither the share count nor
            # the payout may exceed the largest single leg; usd == shares <= min leg is n complete sets.
            top = max(live.values())
            if shares > top or usd > top:
                self.reasons.add("IMPOSSIBLE_REDEMPTION_PAYOUT")
                return
            if self.res is not None:
                legs = [self._pps(k) for k in live]
                unpriced = [why for p, why in legs if p is None]
                if unpriced:
                    self.reasons.add("UNMAPPED_REDEEM_LEG" if "UNMAPPED_RESOLUTION_LEG" in unpriced else unpriced[0])
                    return
                if usd > sum((q * (p or _ZERO) for q, (p, _) in zip(live.values(), legs)), _ZERO):
                    self.reasons.add("IMPOSSIBLE_REDEMPTION_PAYOUT")
                    return
            if not (len(live) == 2 and usd == shares and shares <= min(live.values())):
                self.reasons.add("REDEEM_AMBIGUOUS_TOKEN")
                return
            if not self._dispose({k: shares for k in live}, "EXCESS_OR_PRE_WINDOW_REDEEM"):
                return
            self.unattrib_sh += shares
            self.unattrib_usd += usd
            if self.unattrib_usd > self.unattrib_sh:
                self.reasons.add("IMPOSSIBLE_REDEMPTION_PAYOUT")
                return
            if self.pv is not None:
                if not self._book_redemption(usd, shares * (self.pv[0] + self.pv[1])):
                    return
                for k in live:  # n complete sets: leg k is paid usd x p[k]
                    part = usd * self.pv[int(k)]
                    if not (self._book_rate(k, shares, part) and self._book_leg_paid(k, part, self.pv[int(k)])):
                        return
        if self.reasons or not self._book_total(usd):
            return
        self.realized_out += usd
        self.disposed = True

    # -- end of window
    def _within_acquired_payout(self, settle: Mapping[str, Decimal]) -> bool:
        """Redeemed + settled usd never exceeds acquired shares x p, per leg and for the condition as a whole."""
        cap_total = paid_total = _ZERO
        for key in sorted(set(self.acq) | set(self.leg_paid) | set(settle)):
            pps = self._pps(key)[0]
            paid = self.leg_paid.get(key, _ZERO) + settle.get(key, _ZERO)
            if pps is None:
                if paid > _ZERO:
                    return self._fail("UNMAPPED_RESOLUTION_LEG")
                continue
            cap = self.acq.get(key, _ZERO) * pps
            if paid > cap:
                return self._fail("IMPOSSIBLE_REDEMPTION_PAYOUT")
            cap_total += cap
            paid_total += paid
        if paid_total > cap_total or self.redeem_paid > paid_total:
            return self._fail("IMPOSSIBLE_REDEMPTION_PAYOUT")
        return True

    def finish(self) -> Optional[Tuple[Decimal, Decimal]]:
        """(realized_cost, realized_out), or None while nothing is closed; may add a fail-closed reason."""
        if self.reasons:
            return None
        remaining = self._live()
        settled = False
        if self.res is not None:
            if self.pv is not None and self.redeem_paid > self.redeem_cap:
                self.reasons.add("IMPOSSIBLE_REDEMPTION_PAYOUT")
                return None
            settle: Dict[str, Decimal] = {}
            for key, qty in remaining.items():  # every positive leg, however small, must be priced
                pps, why = self._pps(key)
                if pps is None:
                    self.reasons.add(why)
                    return None
                settle[key] = qty * pps  # settlement is exactly shares x payout
            if self.pv is not None and not self._within_acquired_payout(settle):
                return None
            if remaining and not self._dispose(remaining, "SETTLEMENT_EXCEEDS_BALANCE"):
                return None
            self.realized_out += sum(settle.values(), _ZERO)
            settled = bool(remaining)
            remaining = {}
        if self.sm:
            if remaining:
                if self.disposed:
                    self.reasons.add("SPLIT_MERGE_PARTIAL_OPEN")
                return None
            return (self.realized_cost, self.realized_out) if self.acquired else None
        if not (self.disposed or settled):
            return None
        return self.realized_cost, self.realized_out


_Event = Tuple[Optional[float], int, str, Mapping[str, Any]]
_Realized = Tuple[Decimal, Decimal]
_MAX_TIE_PROBES = 32


def _replay(events: List[_Event], split_merge: bool, ident: _Identity,
            res: Any) -> Tuple[Set[str], Optional[_Realized]]:
    with localcontext(_EXACT_CTX):
        try:
            ledger = _Ledger(split_merge, ident, res)
            for _ts, _idx, ev, row in events:
                if ledger.reasons:
                    break
                if ev == "TRADE":
                    ledger.trade(row)
                elif ev in ("SPLIT", "MERGE"):
                    ledger.split_merge(row, ev == "SPLIT")
                else:
                    ledger.redeem(row)
            rc = ledger.finish()
        except DecimalException:  # an amount that cannot be computed exactly can never be proven conserved
            return {"INEXACT_LEDGER_ARITHMETIC"}, None
    return ledger.reasons, rc


def _replay_condition(events: List[_Event], res: Any,
                      newest_first: Optional[bool]) -> Tuple[Set[str], Optional[_Realized]]:
    """Replay one condition; equal-timestamp order comes only from this condition's own feed order."""
    split_merge = any(e[2] in ("SPLIT", "MERGE") for e in events)
    ident = _Identity.build(events, split_merge, res)
    groups: List[List[_Event]] = []
    for e in sorted(events, key=lambda e: (e[0], e[1])):
        if groups and groups[-1][0][0] == e[0]:
            groups[-1].append(e)
        else:
            groups.append([e])

    def flat(reverse: Iterable[int]) -> List[_Event]:
        flip = set(reverse)
        return [e for i, g in enumerate(groups) for e in (g[::-1] if i in flip else g)]

    ties = [i for i, g in enumerate(groups) if len(g) > 1]
    if newest_first is not None or not ties:
        return _replay(flat(ties if newest_first else ()), split_merge, ident, res)
    if len(ties) > _MAX_TIE_PROBES:
        return {"AMBIGUOUS_EQUAL_TIMESTAMP"}, None
    base = _replay(flat(()), split_merge, ident, res)
    probes = [ties] + ([[i] for i in ties] if len(ties) > 1 else [])

    def outcome(r: Tuple[Set[str], Optional[_Realized]]) -> Tuple[bool, Any]:
        return bool(r[0]), None if r[1] is None else (round(float(r[1][0]), 9), round(float(r[1][1]), 9))

    if any(outcome(_replay(flat(p), split_merge, ident, res)) != outcome(base) for p in probes):
        return {"AMBIGUOUS_EQUAL_TIMESTAMP"}, None
    return base


def _min_gap(a: List[float], b: List[float]) -> float:
    a, b = sorted(a), sorted(b)
    i = j = 0
    best = float("inf")
    while i < len(a) and j < len(b):
        best = min(best, abs(b[j] - a[i]))
        if a[i] < b[j]:
            i += 1
        else:
            j += 1
    return best


@dataclass
class WalletAudit:
    wallet: str
    user_name: Optional[str]
    leaderboard_rank: Optional[int]
    reported_pnl_usd: Optional[float]
    reported_volume_usd: Optional[float]
    metric_basis: str
    pages_fetched: int
    total_events: int
    trade_events: int
    split_events: int
    merge_events: int
    conversion_events: int
    redeem_events: int
    reward_events: int
    arb_noise_ratio: float
    unique_traded_conditions: int
    two_sided_conditions: int
    two_sided_condition_ratio: float
    conserved_conditions: int
    conservation_unknown_conditions: int
    conservation_unknown_ratio: float
    resolved_conserved_conditions: int
    winning_conserved_conditions: int
    median_hold_seconds: Optional[float]
    nominal_buy_usd: float
    nominal_realized_out_usd: float
    nominal_pre_fee_realized_pnl_usd: float
    nominal_pre_fee_roi_pct: Optional[float]
    fee_rate_known_coverage: float
    conservative_fee_drag_upper_usd: float
    copy_eligible: bool
    disqualification_reasons: Tuple[str, ...]
    accounted_conditions: int = 0
    historical_edge_pct: Optional[float] = None
    unknown_condition_reasons: Dict[str, List[str]] = field(default_factory=dict)

    def to_32col_row(self) -> Dict[str, Any]:
        row = {col: getattr(self, col) for col in POLY_AUDIT_COLUMNS}
        row["disqualification_reasons"] = "|".join(self.disqualification_reasons)
        return row


def to_32col_row(audit: Union[WalletAudit, Mapping[str, Any]]) -> Dict[str, Any]:
    if isinstance(audit, WalletAudit):
        return audit.to_32col_row()
    row = {col: audit.get(col) for col in POLY_AUDIT_COLUMNS}
    reasons = row["disqualification_reasons"]
    if isinstance(reasons, (list, tuple)):
        row["disqualification_reasons"] = "|".join(str(r) for r in reasons)
    return row


_HEX_CID_RE = re.compile(r"^0[xX][0-9a-fA-F]+$")


def _norm_condition_id(value: Any) -> str:
    """Normalize a condition_id: strip whitespace, lowercase hex IDs (0x...), preserve case for non-hex IDs."""
    if not isinstance(value, str):
        return ""
    s = value.strip()
    if not s:
        return ""
    return s.lower() if _HEX_CID_RE.match(s) else s


def _normalize_condition_map(mapping: Optional[Mapping[str, Any]], label: str) -> Dict[str, Any]:
    """Normalize keys of a condition-keyed mapping and fail closed on normalized collisions."""
    if not mapping:
        return {}
    out: Dict[str, Any] = {}
    for raw_cid, val in mapping.items():
        if not isinstance(raw_cid, str):
            raise ValueError("invalid non-string condition_id key in %s: %r" % (label, raw_cid))
        cid = _norm_condition_id(raw_cid)
        if not cid:
            raise ValueError("empty condition_id key in %s" % label)
        if cid in out:
            raise ValueError("duplicate normalized condition_id in %s: %r" % (label, cid))
        out[cid] = val
    return out


def audit_wallet_activity(
    wallet: str,
    activity_events: Any,
    leaderboard_row: Optional[Mapping[str, Any]] = None,
    condition_resolutions: Optional[Mapping[str, Mapping[str, Any]]] = None,
    condition_fee_rates: Optional[Mapping[str, float]] = None,
    pages_fetched: int = 1,
    thresholds: Optional[AuditThresholds] = None,
    newest_first: Optional[bool] = None,
) -> WalletAudit:
    """newest_first: feed order of equal-timestamp events (True for /v2/activity, False = chronological
    input); None makes any condition whose result depends on equal-timestamp order conservation-unknown."""
    cfg = thresholds or AuditThresholds()
    rows = extract_activity_rows(activity_events)
    lb = leaderboard_row if isinstance(leaderboard_row, Mapping) else {}
    resolutions = _normalize_condition_map(condition_resolutions, "condition_resolutions")
    fee_rates = _normalize_condition_map(condition_fee_rates, "condition_fee_rates")

    counts = {"TRADE": 0, "SPLIT": 0, "MERGE": 0, "CONVERSION": 0, "REDEEM": 0}
    reward_events = 0
    conds: Dict[str, _Stats] = {}
    cond_events: Dict[str, List[Tuple[Optional[float], int, str, Mapping[str, Any]]]] = {}
    cond_reasons: Dict[str, Set[str]] = {}
    for idx, row in enumerate(rows):
        ev = str(_pick(row, "type", "action") or "UNKNOWN").strip().upper()
        if ev in REWARD_EVENT_TYPES:
            reward_events += 1
            continue
        if ev in counts:
            counts[ev] += 1
        raw_cid = _pick(row, "condition_id", "conditionId")
        cid = _norm_condition_id(raw_cid if isinstance(raw_cid, str) else (str(raw_cid) if raw_cid is not None else ""))
        if not cid:
            cid = ORPHAN_CONVERSION_BUCKET if ev == "CONVERSION" else ORPHAN_EVENT_BUCKET
        c = conds.setdefault(cid, _Stats())
        reasons_c = cond_reasons.setdefault(cid, set())
        if cid == ORPHAN_EVENT_BUCKET:
            reasons_c.add("MISSING_CONDITION_ID")
        ts = _epoch_seconds(_pick(row, "timestamp", "created_at", "createdAt"))
        cond_events.setdefault(cid, []).append((ts, idx, ev, row))
        if ts is None:
            reasons_c.add("MISSING_TIMESTAMP")  # chronological order is unverifiable
        if ev == "TRADE":
            c.add_trade(row, ts)
        elif ev == "REDEEM" and ts is not None:
            c.redeem_ts.append(ts)
        elif ev == "CONVERSION":
            reasons_c.add("CONVERSION_CROSS_CONDITION")
        elif ev not in ("SPLIT", "MERGE", "REDEEM"):
            reasons_c.add("UNKNOWN_EVENT_TYPE")

    realized: List[_Realized] = []
    condition_rois: List[float] = []
    for cid in conds:
        reasons_c = cond_reasons[cid]
        if reasons_c:
            continue
        ledger_reasons, rc = _replay_condition(cond_events[cid], resolutions.get(cid), newest_first)
        reasons_c.update(ledger_reasons)
        if rc is None:
            continue
        realized.append(rc)
        cond_roi = _roi_pct(rc[0], rc[1])
        if cond_roi is not None:
            condition_rois.append(max(-50.0, min(60.0, cond_roi)))

    accounted = len(conds)
    unknown_map = {cid: sorted(r) for cid, r in sorted(cond_reasons.items()) if r}
    unknown = len(unknown_map)
    unknown_ratio = round(unknown / accounted, 6) if accounted else 0.0

    with localcontext(_ROUND_CTX):
        buy_d = sum((r[0] for r in realized), _ZERO)
        out_d = sum((r[1] for r in realized), _ZERO)
        pnl_d = out_d - buy_d
    nominal_buy = round(float(buy_d), 6)
    nominal_out = round(float(out_d), 6)
    nominal_pnl = round(float(pnl_d), 6)
    roi_f = _roi_pct(buy_d, out_d)
    roi = round(roi_f, 4) if roi_f is not None and math.isfinite(roi_f) else None
    winning = sum(1 for cost, out in realized if out > cost)

    traded = {cid: c for cid, c in conds.items() if c.trade_count > 0}
    known_fee = 0
    drag = 0.0
    two_sided = 0
    holds: List[float] = []
    for cid, c in traded.items():
        rate = _finite(fee_rates.get(cid))
        if rate is not None and 0.0 <= rate <= 1.0:
            known_fee += 1
        else:
            rate = DEFAULT_CONSERVATIVE_FEE_RATE_UPPER_BOUND
        drag += c.trade_notional * rate

        has_buy = bool(c.buy_ts) or "BUY" in c.sides_no_ts
        has_sell = bool(c.sell_ts) or "SELL" in c.sides_no_ts
        gap = _min_gap(c.buy_ts, c.sell_ts) if c.buy_ts and c.sell_ts else None
        if len(c.tokens) > 1 or (has_buy and has_sell and (gap is None or gap <= cfg.mm_flip_window_seconds)):
            two_sided += 1
        if c.buy_ts and c.sell_ts:
            holds.append(abs(min(c.sell_ts) - min(c.buy_ts)))
        elif c.buy_ts and c.redeem_ts and max(c.redeem_ts) >= min(c.buy_ts):
            holds.append(max(c.redeem_ts) - min(c.buy_ts))

    n_traded = len(traded)
    two_sided_ratio = round(two_sided / n_traded, 6) if n_traded else 0.0
    median_hold = round(float(statistics.median(holds)), 2) if holds else None
    activity = len(rows) - reward_events
    arb_noise = round((counts["SPLIT"] + counts["MERGE"] + counts["CONVERSION"]) / activity, 6) if activity else 0.0

    closed_n = len(realized)
    min_closed = max(1, cfg.min_closed_positions_for_estimate)
    edge: Optional[float] = None
    if closed_n >= min_closed and condition_rois:
        edge = round(max(-25.0, min(25.0, statistics.mean(condition_rois) * closed_n / (closed_n + 3.0))), 3)

    reasons: List[str] = []
    if not rows:
        reasons.append("NO_ACTIVITY_EVENTS")
    if counts["TRADE"] < cfg.min_directional_trades:
        reasons.append("INSUFFICIENT_DIRECTIONAL_TRADES (%d < %d)" % (counts["TRADE"], cfg.min_directional_trades))
    if arb_noise > cfg.max_arb_noise_ratio:
        reasons.append("ARB_SPLIT_MERGE_CONVERSION_NOISE (%.1f%% > %.1f%%)" % (arb_noise * 100, cfg.max_arb_noise_ratio * 100))
    if n_traded and two_sided_ratio >= cfg.max_two_sided_condition_ratio:
        reasons.append("TWO_SIDED_MARKET_MAKER (%.1f%% >= %.1f%%)" % (two_sided_ratio * 100, cfg.max_two_sided_condition_ratio * 100))
    if median_hold is not None and median_hold < cfg.min_median_hold_seconds:
        reasons.append("HFT_SCALPER_HOLD_UNDER_180S (%.1fs < %.1fs)" % (median_hold, cfg.min_median_hold_seconds))
    if unknown_ratio > cfg.max_conservation_unknown_ratio:
        reasons.append("CONSERVATION_UNKNOWN_GT_20PCT (%.1f%% > %.1f%%)" % (unknown_ratio * 100, cfg.max_conservation_unknown_ratio * 100))
    if edge is None:
        reasons.append("INSUFFICIENT_CLOSED_POSITIONS_FOR_EDGE (%d < %d)" % (closed_n, min_closed))
    elif edge < cfg.min_historical_edge_pct:
        reasons.append("INSUFFICIENT_HISTORICAL_EDGE (%.2f%% < %.2f%%)" % (edge, cfg.min_historical_edge_pct))

    rank_raw = _pick(lb, "rank", "rank_pnl", "rankPnl")
    rank = int(rank_raw) if rank_raw is not None and not isinstance(rank_raw, bool) and str(rank_raw).isdigit() else None
    pnl = _finite(_pick(lb, "pnl", "profit"))
    vol = _finite(_pick(lb, "volume", "vol"))
    name = _pick(lb, "user_name", "userName", "pseudonym", "name")
    norm_wallet = str(wallet or _pick(lb, "user_id", "proxy_wallet", "proxyWallet") or "").strip().lower()

    return WalletAudit(
        wallet=norm_wallet,
        user_name=str(name) if name else None,
        leaderboard_rank=rank,
        reported_pnl_usd=round(pnl, 6) if pnl is not None else None,
        reported_volume_usd=round(vol, 6) if vol is not None else None,
        metric_basis=METRIC_BASIS,
        pages_fetched=int(pages_fetched),
        total_events=len(rows),
        trade_events=counts["TRADE"],
        split_events=counts["SPLIT"],
        merge_events=counts["MERGE"],
        conversion_events=counts["CONVERSION"],
        redeem_events=counts["REDEEM"],
        reward_events=reward_events,
        arb_noise_ratio=arb_noise,
        unique_traded_conditions=n_traded,
        two_sided_conditions=two_sided,
        two_sided_condition_ratio=two_sided_ratio,
        conserved_conditions=accounted - unknown,
        conservation_unknown_conditions=unknown,
        conservation_unknown_ratio=unknown_ratio,
        resolved_conserved_conditions=closed_n,
        winning_conserved_conditions=winning,
        median_hold_seconds=median_hold,
        nominal_buy_usd=nominal_buy,
        nominal_realized_out_usd=nominal_out,
        nominal_pre_fee_realized_pnl_usd=nominal_pnl,
        nominal_pre_fee_roi_pct=roi,
        fee_rate_known_coverage=round(known_fee / n_traded, 6) if n_traded else 0.0,
        conservative_fee_drag_upper_usd=round(float(drag), 6),
        copy_eligible=not reasons,
        disqualification_reasons=tuple(reasons),
        accounted_conditions=accounted,
        historical_edge_pct=edge,
        unknown_condition_reasons=unknown_map,
    )


def write_condition_resolutions_gz(path: Union[str, Path],
                                   rows: Union[Iterable[Mapping[str, Any]], Mapping[str, Mapping[str, Any]]]) -> int:
    """Write a deterministic condition-resolutions.jsonl.gz (<5 MiB); returns compressed byte size."""
    items: List[Dict[str, Any]] = []
    seen_norm: Set[str] = set()
    if isinstance(rows, Mapping):
        for cid, rec in rows.items():
            norm_cid = _norm_condition_id(cid if isinstance(cid, str) else str(cid))
            if not norm_cid:
                raise ValueError("every resolution row needs a condition_id")
            if norm_cid in seen_norm:
                raise ValueError("duplicate condition_id in resolutions: %r" % norm_cid)
            seen_norm.add(norm_cid)
            items.append(dict(rec, condition_id=norm_cid))
    else:
        for rec in rows:
            if not isinstance(rec, Mapping):
                raise ValueError("every resolution row needs a condition_id")
            norm_cid = _norm_condition_id(rec.get("condition_id"))
            if not norm_cid:
                raise ValueError("every resolution row needs a condition_id")
            if norm_cid in seen_norm:
                raise ValueError("duplicate condition_id in resolutions: %r" % norm_cid)
            seen_norm.add(norm_cid)
            items.append(dict(rec, condition_id=norm_cid))
    items.sort(key=lambda r: str(r["condition_id"]))
    buf = io.BytesIO()
    with gzip.GzipFile(filename="", mode="wb", fileobj=buf, mtime=0) as gz:
        for rec in items:
            gz.write((json.dumps(rec, sort_keys=True, separators=(",", ":"), allow_nan=False) + "\n").encode("utf-8"))
    blob = buf.getvalue()
    if len(blob) >= RESOLUTIONS_MAX_BYTES:
        raise ValueError("condition resolutions archive %d bytes >= 5 MiB limit" % len(blob))
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".resolutions-", dir=str(target.parent))
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(blob)
        os.replace(tmp, target)
    except BaseException:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise
    return len(blob)


def load_condition_resolutions_gz(path: Union[str, Path]) -> Dict[str, Dict[str, Any]]:
    p = Path(path)
    if p.stat().st_size >= RESOLUTIONS_MAX_BYTES:
        raise ValueError("condition resolutions file exceeds 5 MiB limit")
    with gzip.open(p, "rb") as gz:
        raw = gz.read(_RESOLUTIONS_MAX_INFLATED + 1)
    if len(raw) > _RESOLUTIONS_MAX_INFLATED:
        raise ValueError("condition resolutions inflate beyond safety limit")
    out: Dict[str, Dict[str, Any]] = {}
    for line_no, line in enumerate(raw.decode("utf-8").splitlines(), 1):
        if not line.strip():
            continue
        rec = _strict_json_loads(line)
        cid = _norm_condition_id(rec.get("condition_id") if isinstance(rec, dict) else None)
        if not cid:
            raise ValueError("line %d: missing condition_id" % line_no)
        if cid in out:
            raise ValueError("line %d: duplicate condition_id %r" % (line_no, cid))
        out[cid] = dict(rec, condition_id=cid)
    return out
