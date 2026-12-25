from __future__ import annotations

from dataclasses import replace
from datetime import timedelta

import pytest
from conftest import make_bars

from alphaloop_quant.prices import Bar
from alphaloop_quant.volatility import (
    InsufficientHistory,
    empirical_quantile,
    forecasts,
    second_buy_rule_price,
    split_factor,
    suspected_splits,
)


def by_kind(bars):
    return {f.spec.kind: f for f in forecasts(bars)}


def test_empirical_quantile_interpolates():
    values = [1.0, 2.0, 3.0, 4.0, 5.0]
    assert empirical_quantile(values, 0.5) == 3.0
    assert empirical_quantile(values, 0.1) == pytest.approx(1.4)
    assert empirical_quantile(values, 1.0) == 5.0
    with pytest.raises(ValueError):
        empirical_quantile([], 0.5)


def test_split_factor_recognises_splits_and_leaves_ordinary_days_alone():
    assert split_factor(100.0, 10.2) == 10.0
    assert split_factor(100.0, 49.0) == 2.0
    assert split_factor(10.0, 101.0) == pytest.approx(0.1)
    assert split_factor(100.0, 97.0) is None
    assert split_factor(100.0, 70.0) is None  # a 30% fall is a return, not a split


def test_ranges_are_ordered_and_calibrated_on_their_own_history():
    bars = make_bars(1500)
    found = by_kind(bars)
    assert set(found) == {"close_1d_80", "close_1d_95", "low_1d_90", "high_1d_90", "close_5d_80"}
    close = bars[-1].close
    narrow, wide, five = found["close_1d_80"], found["close_1d_95"], found["close_5d_80"]
    assert wide.lower < narrow.lower < close < narrow.upper < wide.upper
    assert five.lower < narrow.lower and five.upper > narrow.upper
    assert found["low_1d_90"].upper is None and found["low_1d_90"].lower < close
    assert found["high_1d_90"].lower is None and found["high_1d_90"].upper > close
    for kind, forecast in found.items():
        assert forecast.origin_day == bars[-1].day and forecast.origin_close == close
        assert forecast.evidence.n > 900, kind
        # Volatility switches regime every 100 bars; the scaled range must still hold close to nominal.
        assert abs(forecast.evidence.coverage - forecast.spec.nominal) < 0.05, kind


def test_walk_forward_evidence_never_looks_ahead():
    """Adding one later bar may add one replayed forecast; it may not change any earlier verdict."""
    bars = make_bars(700)
    previous = by_kind(bars[:600])
    for end in range(601, 640):
        current = by_kind(bars[:end])
        for kind in ("close_1d_80", "close_1d_95", "low_1d_90", "high_1d_90", "close_5d_80"):
            before, after = previous[kind].evidence, current[kind].evidence
            hits_before = round(before.coverage * before.n)
            hits_after = round(after.coverage * after.n)
            assert after.n - before.n == 1, kind
            assert hits_after - hits_before in (0, 1), kind
        previous = current


def test_a_split_does_not_change_volatility_and_levels_stay_on_the_new_price_scale():
    bars = make_bars(1200)
    cut = 800
    split = bars[:cut] + [
        replace(b, open=b.open / 10, high=b.high / 10, low=b.low / 10, close=b.close / 10) for b in bars[cut:]
    ]
    assert suspected_splits(bars) == []
    assert suspected_splits(split) == [bars[cut].day]
    plain, adjusted = by_kind(bars), by_kind(split)
    for kind, forecast in adjusted.items():
        # One return (the split day) is missing from the series, nothing else changes.
        assert forecast.sigma == pytest.approx(plain[kind].sigma, rel=0.02)
        if forecast.lower is not None:
            assert forecast.lower == pytest.approx(plain[kind].lower / 10, rel=0.02)


def test_short_history_gives_no_range():
    with pytest.raises(InsufficientHistory):
        forecasts(make_bars(150))
    with pytest.raises(InsufficientHistory):
        forecasts(make_bars(1))


def test_second_buy_rule_price_is_the_mean_of_the_90_and_180_day_lows():
    bars = make_bars(300)
    last = bars[-1].day

    def with_low(day_offset: int, low: float) -> None:
        target = last - timedelta(days=day_offset)
        index = max(i for i, b in enumerate(bars) if b.day <= target)
        bars[index] = replace(bars[index], low=low)

    floor = min(b.low for b in bars) / 2
    with_low(30, floor * 0.9)  # the 90-day low (also inside the 180-day window)
    assert second_buy_rule_price(bars) == pytest.approx(floor * 0.9)
    with_low(150, floor * 0.5)  # lower, but only inside the 180-day window
    assert second_buy_rule_price(bars) == pytest.approx((floor * 0.9 + floor * 0.5) / 2)
    with_low(250, floor * 0.1)  # outside both windows: ignored
    assert second_buy_rule_price(bars) == pytest.approx((floor * 0.9 + floor * 0.5) / 2)


def test_second_buy_rule_price_refuses_short_history_and_split_windows():
    assert second_buy_rule_price([]) is None
    assert second_buy_rule_price(make_bars(60)) is None
    bars = make_bars(300)
    split = bars[:250] + [
        Bar(b.day, b.open / 4, b.high / 4, b.low / 4, b.close / 4, b.volume) for b in bars[250:]
    ]
    assert second_buy_rule_price(split) is None


def test_a_split_day_with_a_large_move_is_still_a_split_and_a_crash_of_a_third_is_not():
    from alphaloop_quant.volatility import split_factor

    assert split_factor(2213.40, 498.32) is not None  # 5-for-1 on a day the stock rose about 12%
    assert split_factor(100.0, 67.0) is None  # a real one-day fall of a third stays in the data
    assert split_factor(100.0, 80.0) is None
