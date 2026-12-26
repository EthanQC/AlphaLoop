from __future__ import annotations

import json
from datetime import UTC, date, datetime

import pytest

from alphaloop_quant.earnings import MIN_ROWS, EarningsSourceError, match, note, parse_screen
from alphaloop_quant.sessions import Event

NOON = 12 * 3600
TODAY = date(2027, 1, 4)


def stamp(day: date) -> int:
    """The source's way of writing a date: 12:00 UTC of that day."""
    return int(datetime(day.year, day.month, day.day, tzinfo=UTC).timestamp()) + NOON


def body(rows, total=None, filler=MIN_ROWS):
    rows = [
        *rows,
        *({"s": f"NYSE:F{i}", "d": [f"F{i}", "stock", stamp(date(2027, 2, 1)), 0]} for i in range(filler)),
    ]
    return json.dumps({"totalCount": len(rows) if total is None else total, "data": rows})


ROWS = [
    {"s": "NYSE:JPM", "d": ["JPM", "stock", stamp(date(2027, 1, 14)), -1]},
    {"s": "NASDAQ:AAPL", "d": ["AAPL", "stock", stamp(date(2027, 2, 4)), 0]},
    {"s": "NASDAQ:STZ", "d": ["STZ", "stock", stamp(date(2027, 1, 6)), 1]},
    {"s": "NYSE:BRK.B", "d": ["BRK.B", "stock", stamp(date(2027, 2, 22)), 0]},
    {"s": "OTC:JPM", "d": ["JPM", "stock", stamp(date(2027, 1, 2)), 0]},  # not a listing exchange
    {"s": "NYSE:NODATE", "d": ["NODATE", "stock", None, None]},
]


def test_dates_are_new_york_days_with_the_part_of_the_day_when_the_source_gives_it():
    found = parse_screen(body(ROWS), TODAY)
    assert (found["JPM"].day, found["JPM"].session) == (date(2027, 1, 14), "盘前")
    assert (found["STZ"].day, found["STZ"].session) == (date(2027, 1, 6), "盘后")
    assert (found["AAPL"].day, found["AAPL"].session) == (date(2027, 2, 4), None)
    assert "NODATE" not in found and found["BRK.B"].symbol == "BRK.B"
    odd = [{"s": "NYSE:BAD", "d": ["B\ud83dD", "stock", stamp(date(2027, 1, 14)), 0]}]  # cannot be stored
    assert all(name.isascii() for name in parse_screen(body(odd), TODAY))


def test_the_utc_day_of_the_stamp_is_the_date_and_a_past_date_is_not_a_next_date():
    midnight = stamp(date(2027, 1, 14)) - NOON  # 00:00 UTC is still the 14th, not the evening before
    late = stamp(date(2027, 1, 14)) + 11 * 3600  # and so is 23:00 UTC
    rows = [
        {"s": "NYSE:AAA", "d": ["AAA", "stock", midnight, 0]},
        {"s": "NYSE:BBB", "d": ["BBB", "stock", late, 0]},
        {"s": "NYSE:TDY", "d": ["TDY", "stock", stamp(TODAY), 1]},  # reports today: still ahead
        {"s": "NYSE:OLD", "d": ["OLD", "stock", stamp(date(2026, 10, 13)), 0]},  # last quarter's, not rolled
    ]
    found = parse_screen(body(rows), TODAY)
    assert found["AAA"].day == found["BBB"].day == date(2027, 1, 14) and found["TDY"].day == TODAY
    assert "OLD" not in found
    matched = match(found, ["OLD", "TDY"], (), (), TODAY)
    assert matched.missing == ("OLD",) and [e.symbols for e in matched.events] == [("TDY",)]
    # A whole answer of stale dates is the source failing, not a quiet season.
    stale = [{"s": f"NYSE:S{i}", "d": [f"S{i}", "stock", stamp(date(2026, 10, 13)), 0]} for i in range(400)]
    with pytest.raises(EarningsSourceError):
        parse_screen(body(stale, filler=0), TODAY)


@pytest.mark.parametrize(
    "text",
    [
        "",
        "<html>busy</html>",
        "{}",
        '{"totalCount":0,"error":"json parse error","data":null}',  # what the source sends for a bad request
        json.dumps({"totalCount": 1, "data": [{"s": "NYSE:JPM", "d": ["JPM"]}]}),
        body(ROWS, total=9000),  # cut short
        body(ROWS, filler=10),  # a real window holds thousands
        # A renamed column comes back as null with HTTP 200: every date missing.
        body([{"s": "NYSE:JPM", "d": ["JPM", "stock", None, None]}], filler=0),
    ],
)
def test_anything_else_is_a_source_error_never_an_empty_calendar(text):
    with pytest.raises(EarningsSourceError):
        parse_screen(text, TODAY)


def test_symbols_are_matched_here_and_what_the_source_cannot_answer_is_listed():
    found = parse_screen(body(ROWS), TODAY)
    today = TODAY
    matched = match(found, ["JPM", "BRK-B", "SPY", "QQQ", "ZZZZ", "JPM"], {"SPY"}, (), today)
    assert [(e.day, e.time_et, e.kind, e.symbols) for e in matched.events] == [
        (date(2027, 1, 14), None, "earnings", ("JPM",)),
        (date(2027, 2, 22), None, "earnings", ("BRK-B",)),
    ]
    assert matched.events[0].title == "JPM 财报（盘前；来源 TradingView 选股器，日期未必已由公司确认）"
    assert "盘前盘后未知" in matched.events[1].title
    # SPY is marked as a fund in the holdings file; QQQ is not, so it is listed along with the unknown one.
    assert matched.missing == ("QQQ", "ZZZZ") and matched.checked == 5
    assert matched.rows[0] == {
        "symbol": "JPM",
        "source_symbol": "JPM",
        "date": "2027-01-14",
        "session": "盘前",
    }
    text = note(matched)
    assert "5 个标的里 2 个查到了未来 200 天内的财报日；查不到的：QQQ、ZZZZ（基金没有财报" in text
    assert "另有 1 个标成了基金或只有你手写的财报日，不算缺" in text
    alone = note(match(found, ["JPM"], (), (), today))
    assert alone.endswith("1 个标的里 1 个查到了未来 200 天内的财报日")
    # Funds only: nothing is claimed to have a date.
    funds = note(match(found, ["SPY", "QQQ"], {"SPY", "QQQ"}, (), today))
    assert "2 个标的里 0 个查到了" in funds and "另有 2 个标成了基金" in funds and "查不到的" not in funds


def test_a_handwritten_earnings_date_wins_and_a_difference_is_said():
    found = parse_screen(body(ROWS), TODAY)
    today = TODAY
    own = (
        Event(date(2027, 1, 15), None, "摩根大通财报", "earnings", ("JPM",)),
        Event(date(2027, 2, 4), None, "苹果财报", "earnings", ("AAPL",)),
        Event(date(2026, 10, 13), None, "上个季度的", "earnings", ("STZ",)),  # in the past: does not count
        Event(date(2027, 1, 20), None, "一条别的事", "other", ("BRK.B",)),  # not an earnings event
        Event(date(2027, 3, 1), None, "来源没有的", "earnings", ("ZZZZ",)),
    )
    matched = match(found, ["JPM", "AAPL", "STZ", "BRK.B", "ZZZZ"], (), own, today)
    assert [e.symbols for e in matched.events] == [("STZ",), ("BRK.B",)]
    assert matched.differing == ("JPM：手写的财报日是 01-15，来源给的是 01-14",)
    assert matched.missing == ()  # ZZZZ has a hand-written date, so nothing is missing for it
    assert len(matched.rows) == 4  # the source's dates are stored whoever wins
    assert "卡片按手写的显示" in note(matched)


def test_a_handwritten_date_for_a_later_quarter_does_not_hide_the_nearer_report():
    found = parse_screen(body(ROWS), TODAY)
    april = (Event(date(2027, 4, 15), None, "摩根大通下个季度", "earnings", ("JPM",)),)
    matched = match(found, ["JPM"], (), april, TODAY)
    assert [(e.day, e.symbols) for e in matched.events] == [(date(2027, 1, 14), ("JPM",))]
    assert matched.differing == ()  # two different reports, not two versions of one
    both = (*april, Event(date(2027, 1, 13), None, "摩根大通", "earnings", ("JPM",)))
    matched = match(found, ["JPM"], (), both, TODAY)
    assert matched.events == () and matched.differing == ("JPM：手写的财报日是 01-13，来源给的是 01-14",)
