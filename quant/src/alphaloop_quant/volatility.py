"""Volatility-scaled price ranges from daily bars. Deterministic, standard library only.

Method (METHOD below names it in the ledger):
  1. Daily log returns from unadjusted closes; a day whose close-to-close ratio looks like a split is
     removed from the return series (levels stay on unadjusted prices).
  2. EWMA variance (lambda 0.94) gives a one-day volatility forecast that only uses earlier days.
  3. Each day's move is divided by the forecast made for it. The empirical quantiles of those standardized
     moves (trailing window) scale the next forecast into a price range. No normal distribution and no
     square-root-of-time rule: the 5-session range uses standardized 5-session moves directly.
  4. The same procedure replayed walk-forward over the symbol's own history gives the evidence shown with
     every range: how many past forecasts there were and how often the range held.

A range says nothing about direction.
"""

from __future__ import annotations

import math
from bisect import bisect_right
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import date, timedelta

from .prices import Bar

METHOD = "ewma94-empq-v1"
LAMBDA = 0.94
SEED_RETURNS = 20  # valid returns used to seed the variance
POOL_MAX = 750  # trailing standardized moves used for the quantiles
POOL_MIN = 250  # fewer than this: no range
HISTORY_MAX = 1750  # bars read from the end of the series

# A close-to-close ratio within SPLIT_TOLERANCE of 1/k (split) or k (reverse split) is treated as a
# corporate action, not a return. A genuine one-day halving would be dropped too; the card lists
# every day removed this way.
SPLIT_FACTORS = (2, 3, 4, 5, 6, 7, 8, 10, 15, 20, 25, 30, 40, 50)
SPLIT_TOLERANCE = 0.08
# From 4-for-1 up no ordinary day comes near, and the stock often moves a lot on the split day itself.
# 3-for-2 is left out on purpose: its ratio is where a real one-day crash of a third would land.
SPLIT_TOLERANCE_WIDE = 0.15


class InsufficientHistory(ValueError):
    """Not enough clean history to state a range."""


@dataclass(frozen=True)
class RangeSpec:
    kind: str  # ledger key
    horizon: int  # sessions ahead
    nominal: float  # stated probability that the range holds
    stat: str  # "close" | "low" | "high": which price of the target window is judged
    q_low: float | None
    q_high: float | None


SPECS: tuple[RangeSpec, ...] = (
    RangeSpec("close_1d_80", 1, 0.80, "close", 0.10, 0.90),
    RangeSpec("close_1d_95", 1, 0.95, "close", 0.025, 0.975),
    RangeSpec("low_1d_90", 1, 0.90, "low", 0.10, None),
    RangeSpec("high_1d_90", 1, 0.90, "high", None, 0.90),
    RangeSpec("close_5d_80", 5, 0.80, "close", 0.10, 0.90),
)


@dataclass(frozen=True)
class Evidence:
    n: int  # walk-forward forecasts replayed on this symbol's history
    coverage: float | None  # share of them where the range held


@dataclass(frozen=True)
class Forecast:
    spec: RangeSpec
    origin_day: date
    origin_close: float
    sigma: float  # one-day volatility forecast (log-return standard deviation)
    lower: float | None
    upper: float | None
    evidence: Evidence


def split_factor(prev_close: float, close: float) -> float | None:
    """k for a suspected k-for-1 split, 1/k for a reverse split, None for an ordinary day."""
    ratio = close / prev_close
    for k in SPLIT_FACTORS:
        tolerance = SPLIT_TOLERANCE if k < 4 else SPLIT_TOLERANCE_WIDE
        if abs(ratio * k - 1) <= tolerance:
            return float(k)
        if abs(ratio / k - 1) <= tolerance:
            return 1.0 / k
    return None


def suspected_splits(bars: Sequence[Bar]) -> list[date]:
    bars = bars[-HISTORY_MAX:]
    return [bars[i].day for i in range(1, len(bars)) if split_factor(bars[i - 1].close, bars[i].close)]


def empirical_quantile(ordered: Sequence[float], q: float) -> float:
    """Linear-interpolation quantile of an already sorted sequence."""
    if not ordered:
        raise ValueError("quantile of an empty sequence")
    position = q * (len(ordered) - 1)
    low = math.floor(position)
    high = min(low + 1, len(ordered) - 1)
    return ordered[low] + (ordered[high] - ordered[low]) * (position - low)


@dataclass(frozen=True)
class _Prepared:
    bars: tuple[Bar, ...]
    next_sigma: float | None  # forecast for the session after the last bar
    # per statistic: indices (ascending) and standardized values of the days that have one
    index: dict[str, list[int]]
    value: dict[str, list[float]]


def _stat_key(spec: RangeSpec) -> str:
    return f"{spec.stat}{spec.horizon}"


def _prepare(bars: Sequence[Bar]) -> _Prepared:
    bars = tuple(bars[-HISTORY_MAX:])
    n = len(bars)
    ret: list[float | None] = [None] * n
    action = [False] * n
    for i in range(1, n):
        if split_factor(bars[i - 1].close, bars[i].close) is None:
            ret[i] = math.log(bars[i].close / bars[i - 1].close)
        else:
            action[i] = True

    # sigma[i] is the forecast for the move into bar i and uses returns of bars < i only.
    sigma: list[float | None] = [None] * n
    variance: float | None = None
    seed: list[float] = []
    for i in range(1, n):
        if variance is not None and variance > 0:
            sigma[i] = math.sqrt(variance)
        r = ret[i]
        if r is None:
            continue
        if variance is None:
            seed.append(r)
            if len(seed) == SEED_RETURNS:
                variance = sum(x * x for x in seed) / SEED_RETURNS
        else:
            variance = LAMBDA * variance + (1 - LAMBDA) * r * r
    next_sigma = math.sqrt(variance) if variance is not None and variance > 0 else None

    horizons = sorted({spec.horizon for spec in SPECS})
    index: dict[str, list[int]] = {}
    value: dict[str, list[float]] = {}
    for stat in ("close", "low", "high"):
        for h in horizons:
            index[f"{stat}{h}"] = []
            value[f"{stat}{h}"] = []
    for i in range(1, n):
        s = sigma[i]
        if s is None:
            continue
        base = bars[i - 1].close
        for h in horizons:
            end = i + h - 1
            if end >= n or any(action[i : end + 1]):
                continue
            window = bars[i : end + 1]
            moves = {
                "close": math.log(window[-1].close / base),
                "low": math.log(min(b.low for b in window) / base),
                "high": math.log(max(b.high for b in window) / base),
            }
            for stat, move in moves.items():
                index[f"{stat}{h}"].append(i)
                value[f"{stat}{h}"].append(move / s)
    return _Prepared(bars, next_sigma, index, value)


def _pool(prepared: _Prepared, spec: RangeSpec, origin_index: int) -> list[float]:
    """Sorted standardized moves whose whole target window had closed by bar `origin_index`."""
    key = _stat_key(spec)
    cut = bisect_right(prepared.index[key], origin_index - (spec.horizon - 1))
    return sorted(prepared.value[key][max(0, cut - POOL_MAX) : cut])


def _bounds(pool: Sequence[float], spec: RangeSpec) -> tuple[float | None, float | None]:
    low = empirical_quantile(pool, spec.q_low) if spec.q_low is not None else None
    high = empirical_quantile(pool, spec.q_high) if spec.q_high is not None else None
    return low, high


def _walk_forward(prepared: _Prepared, spec: RangeSpec) -> Evidence:
    key = _stat_key(spec)
    n = hits = 0
    for target_index, realized in zip(prepared.index[key], prepared.value[key], strict=True):
        pool = _pool(prepared, spec, target_index - 1)
        if len(pool) < POOL_MIN:
            continue
        low, high = _bounds(pool, spec)
        n += 1
        hits += (low is None or realized >= low) and (high is None or realized <= high)
    return Evidence(n, hits / n if n else None)


def forecasts(bars: Sequence[Bar]) -> list[Forecast]:
    """Ranges for the sessions after the last bar, one per RangeSpec that has enough history."""
    if len(bars) < 2:
        raise InsufficientHistory("fewer than two bars")
    prepared = _prepare(bars)
    if prepared.next_sigma is None:
        raise InsufficientHistory(f"fewer than {SEED_RETURNS} clean daily returns")
    last_index = len(prepared.bars) - 1
    origin = prepared.bars[-1]
    result: list[Forecast] = []
    for spec in SPECS:
        pool = _pool(prepared, spec, last_index)
        if len(pool) < POOL_MIN:
            continue
        low, high = _bounds(pool, spec)
        scale = prepared.next_sigma
        result.append(
            Forecast(
                spec=spec,
                origin_day=origin.day,
                origin_close=origin.close,
                sigma=scale,
                lower=origin.close * math.exp(scale * low) if low is not None else None,
                upper=origin.close * math.exp(scale * high) if high is not None else None,
                evidence=_walk_forward(prepared, spec),
            )
        )
    if not result:
        raise InsufficientHistory(
            f"{len(pool)} clean sessions of history; a range needs {POOL_MIN} (about one year of trading)"
        )
    return result


def second_buy_rule_price(bars: Sequence[Bar]) -> float | None:
    """The owner's written rule for a second buy tranche: the mean of the 90-day low and the 180-day low.

    Calendar days, intraday lows, unadjusted prices. None when a suspected split falls inside the window
    (the lows before it are on a different price scale) or when the history does not span 180 days.
    """
    if not bars:
        return None
    last = bars[-1].day
    if bars[0].day > last - timedelta(days=180):
        return None
    lows: list[float] = []
    for days in (90, 180):
        start = last - timedelta(days=days)
        window = [i for i, b in enumerate(bars) if b.day > start]
        first = window[0]
        if any(split_factor(bars[i - 1].close, bars[i].close) for i in window if i > first):
            return None
        lows.append(min(bars[i].low for i in window))
    return sum(lows) / 2
