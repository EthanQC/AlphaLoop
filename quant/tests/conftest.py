"""Shared builders. All prices here are synthetic."""

from __future__ import annotations

import math
import random
from datetime import date, timedelta

from alphaloop_quant.prices import Bar


def make_bars(
    n: int, *, end: date = date(2026, 12, 24), seed: int = 7, price: float = 100.0, vol: float = 0.02
):
    """`n` weekday bars ending on `end`: a random walk whose volatility switches regime every 100 bars."""
    days: list[date] = []
    day = end
    while len(days) < n:
        if day.weekday() < 5:
            days.append(day)
        day -= timedelta(days=1)
    days.reverse()
    rng = random.Random(seed)
    bars: list[Bar] = []
    close = price
    for i, d in enumerate(days):
        regime = 1.6 if (i // 100) % 2 else 0.7
        opened = close
        close = opened * math.exp(rng.gauss(0, vol * regime))
        high = max(opened, close) * math.exp(abs(rng.gauss(0, vol * regime / 3)))
        low = min(opened, close) * math.exp(-abs(rng.gauss(0, vol * regime / 3)))
        bars.append(Bar(d, opened, high, low, close, 1_000_000.0))
    return bars
