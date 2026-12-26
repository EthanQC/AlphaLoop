from __future__ import annotations

from datetime import UTC, date, datetime, timedelta

import pytest
from conftest import make_bars

from alphaloop_quant.prices import PriceSourceError, completed_sessions, load_series, parse_sina_daily

BODY = (
    "/*<script>location.href='//sina.com';</script>*/\nvar d=(["
    '{"d":"2026-12-22","o":"10.0","h":"11.0","l":"9.5","c":"10.5","v":"100"},'
    '{"d":"2026-12-23","o":"10.5","h":"10.9","l":"10.1","c":"10.2","v":"120"},'
    '{"d":"2026-12-23","o":"10.5","h":"10.9","l":"10.1","c":"10.3","v":"130"},'
    '{"d":"2026-12-24","o":"0","h":"0","l":"0","c":"0","v":"0"},'
    '{"d":"bad","o":"1","h":"1","l":"1","c":"1","v":"1"}'
    "]);"
)


def test_parse_keeps_valid_bars_in_order_and_the_last_duplicate():
    bars = parse_sina_daily(BODY)
    assert [b.day for b in bars] == [date(2026, 12, 22), date(2026, 12, 23)]
    assert bars[1].close == 10.3 and bars[0].high == 11.0


@pytest.mark.parametrize("body", ["var d=(null);", "<html>blocked</html>", "var d=([]);", "var d=([{]);"])
def test_parse_rejects_responses_without_bars(body):
    with pytest.raises(PriceSourceError):
        parse_sina_daily(body)


def test_an_open_session_is_not_a_completed_bar():
    bars = make_bars(5, end=date(2026, 12, 23))
    during = datetime(2026, 12, 23, 19, 0, tzinfo=UTC)  # 14:00 New York
    settled = datetime(2026, 12, 23, 21, 15, tzinfo=UTC)  # 16:15 New York
    assert completed_sessions(bars, during)[-1].day == date(2026, 12, 22)
    assert completed_sessions(bars, settled)[-1].day == date(2026, 12, 23)


def test_load_series_caches_reuses_and_falls_back(tmp_path):
    now = datetime(2026, 12, 25, 13, 0, tzinfo=UTC)
    bars = tuple(make_bars(30))
    calls: list[str] = []

    def fetch(symbol):
        calls.append(symbol)
        return bars

    first = load_series(["AAA", "AAA"], cache_dir=tmp_path, now=now, fetch=fetch)
    assert calls == ["AAA"] and first["AAA"].bars == bars and not first["AAA"].from_cache

    def broken(symbol):
        raise PriceSourceError("boom")

    soon = load_series(["AAA"], cache_dir=tmp_path, now=now + timedelta(minutes=5), fetch=broken)
    assert soon["AAA"].from_cache and soon["AAA"].error is None  # young cache: the source is not asked

    later = load_series(["AAA", "BBB"], cache_dir=tmp_path, now=now + timedelta(hours=2), fetch=broken)
    assert later["AAA"].bars == bars and later["AAA"].from_cache and later["AAA"].error == "boom"
    assert later["BBB"].bars == () and later["BBB"].error == "boom"

    offline = load_series(
        ["AAA", "CCC"], cache_dir=tmp_path, now=now + timedelta(days=1), fetch=fetch, refresh=False
    )
    assert offline["AAA"].bars == bars and offline["CCC"].bars == () and offline["CCC"].error
    assert calls == ["AAA"]


def test_a_bar_that_was_still_moving_when_fetched_never_becomes_a_close(tmp_path):
    bars = make_bars(30, end=date(2026, 12, 23))
    during = datetime(2026, 12, 23, 15, 0, tzinfo=UTC)  # 10:00 New York: the last bar is unfinished
    after = datetime(2026, 12, 24, 1, 0, tzinfo=UTC)  # 20:00 New York the same day

    def down(symbol):
        raise RuntimeError("connection dropped mid-body")  # not a PriceSourceError: still must not escape

    load_series(["AAA"], cache_dir=tmp_path, now=during, fetch=lambda symbol: tuple(bars))
    entry = load_series(["AAA"], cache_dir=tmp_path, now=after, fetch=down)["AAA"]
    assert entry.last.day == date(2026, 12, 22) and "RuntimeError" in entry.error
    offline = load_series(["AAA"], cache_dir=tmp_path, now=after, refresh=False)["AAA"]
    assert offline.last.day == date(2026, 12, 22)


def test_a_cache_from_before_the_close_is_not_reused_after_it(tmp_path):
    bars = make_bars(30, end=date(2026, 12, 23))
    calls = []

    def fetch(symbol):
        calls.append(symbol)
        return tuple(bars)

    before = datetime(2026, 12, 23, 21, 5, tzinfo=UTC)  # 16:05 New York, not settled
    load_series(["AAA"], cache_dir=tmp_path, now=before, fetch=fetch)
    entry = load_series(["AAA"], cache_dir=tmp_path, now=before + timedelta(minutes=15), fetch=fetch)["AAA"]
    assert calls == ["AAA", "AAA"] and entry.last.day == date(2026, 12, 23)


def test_a_young_cache_that_lacks_the_expected_session_is_refreshed(tmp_path):
    bars = make_bars(30, end=date(2026, 12, 23))
    calls = []

    def fetch(symbol):
        calls.append(symbol)
        # The first answer comes back without the day's bar (the source is late), the second has it.
        return tuple(bars[:-1]) if len(calls) == 1 else tuple(bars)

    after = datetime(2026, 12, 23, 21, 20, tzinfo=UTC)  # 16:20 New York: the session has settled
    expected = date(2026, 12, 23)
    first = load_series(["AAA"], cache_dir=tmp_path, now=after, fetch=fetch, expected_day=expected)["AAA"]
    assert first.last.day == date(2026, 12, 22)
    soon = after + timedelta(minutes=5)
    second = load_series(["AAA"], cache_dir=tmp_path, now=soon, fetch=fetch, expected_day=expected)["AAA"]
    assert calls == ["AAA", "AAA"] and second.last.day == expected and not second.from_cache
    third = load_series(
        ["AAA"], cache_dir=tmp_path, now=soon + timedelta(minutes=5), fetch=fetch, expected_day=expected
    )["AAA"]
    assert calls == ["AAA", "AAA"] and third.from_cache  # complete and young: the source is left alone
