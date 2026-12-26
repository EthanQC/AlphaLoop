from __future__ import annotations

import json
from datetime import date, time

import pytest

from alphaloop_quant.macro import MacroSourceError, parse_calendar, to_events

ROW = {"id": "1", "title": "Non Farm Payrolls", "period": "Dec. 2026", "importance": 1, "unit": None}
BODY = json.dumps(
    {
        "status": "ok",
        "result": [
            {**ROW, "date": "2027-01-08T13:30:00.000Z", "forecast": 70, "previous": -6, "actual": None,
             "scale": "K", "forecastRaw": 70000, "previousRaw": -6000},
            {**ROW, "id": "2", "title": "Unemployment Rate", "date": "2027-01-08T13:30:00.000Z",
             "forecast": 4.1, "previous": 4, "actual": None, "unit": "%"},
            {**ROW, "id": "3", "title": "Minor Survey", "importance": 0, "date": "2027-01-08T15:00:00.000Z"},
            {**ROW, "id": "4", "title": "No Date", "date": "soon"},
        ],
    }
)  # fmt: skip


def test_only_high_importance_rows_with_a_time_are_kept_with_their_forecasts():
    rows = parse_calendar(BODY)
    assert [row["title"] for row in rows] == ["Non Farm Payrolls", "Unemployment Rate"]
    assert rows[0]["forecast"] == 70 and rows[0]["previous"] == -6 and "country" not in rows[0]
    assert rows[0]["scale"] == "K" and rows[0]["forecastRaw"] == 70000


def test_events_carry_new_york_time_the_source_and_its_numbers():
    payrolls, unemployment = to_events(parse_calendar(BODY))
    assert (payrolls.day, payrolls.time_et, payrolls.kind) == (date(2027, 1, 8), time(8, 30), "macro")
    assert "预期 70K，前值 -6K" in payrolls.title and "TradingView" in payrolls.title
    assert "预期 4.1%，前值 4%" in unemployment.title
    assert payrolls.beijing().hour == 21


@pytest.mark.parametrize("body", ["", "<html>busy</html>", "{}", '{"result": 3}'])
def test_anything_else_is_a_source_error(body):
    with pytest.raises(MacroSourceError):
        parse_calendar(body)


def test_numbers_keep_every_digit_and_never_turn_into_exponents():
    def shown(value, **extra):
        row = {**ROW, "date": "2027-01-08T13:30:00.000Z", "forecast": value, "previous": None, **extra}
        return to_events(parse_calendar(json.dumps({"result": [row]})))[0].title

    assert "预期 1234567，前值 —" in shown(1234567)
    assert "预期 1234567.25，" in shown(1234567.25)
    assert "预期 7750000，" in shown(7750000.0)
    assert "预期 0.0000125%，" in shown(1.25e-05, unit="%")
    assert "预期 -0.3%，" in shown(-0.3, unit="%")
    assert "预期 0，" in shown(-0.0)
    assert "预期 —，" in shown(float("nan"))
    assert "e+" not in shown(1e21) and "e-" not in shown(1e-9)
    assert "预期 0.3，" in shown(0.1 + 0.2)  # binary noise is not something the source said
    assert "预期 123456789012，" in shown(123456789012)  # an integer keeps every digit


def test_a_time_without_a_zone_is_read_as_utc_not_as_the_local_zone(monkeypatch):
    import time as clock

    monkeypatch.setenv("TZ", "Asia/Shanghai")
    clock.tzset()
    try:
        row = {**ROW, "date": "2027-01-08T13:30:00", "forecast": 1, "previous": 1}
        (event,) = to_events(parse_calendar(json.dumps({"result": [row]})))
    finally:
        monkeypatch.undo()
        clock.tzset()
    assert (event.day, event.time_et) == (date(2027, 1, 8), time(8, 30))


def test_a_day_without_a_time_stays_that_day_and_an_absurd_date_is_dropped_not_fatal():
    rows = [
        {**ROW, "date": "2027-01-13", "forecast": 1, "previous": 1},  # a day, not midnight UTC
        {
            **ROW,
            "id": "9",
            "title": "Zero Time",
            "date": "0001-01-01T00:00:00Z",
        },  # would overflow a zone shift
    ]
    (event,) = to_events(parse_calendar(json.dumps({"result": rows})))
    assert (event.day, event.time_et) == (date(2027, 1, 13), None) and event.beijing() is None
    with pytest.raises(MacroSourceError):
        parse_calendar("[" * 100_000)
    # A title that cannot be written to the ledger or the card file is the source failing, here and now.
    good = json.dumps({"result": [{**ROW, "date": "2027-01-08T13:30:00Z"}]})
    assert len(parse_calendar(good)) == 1
    with pytest.raises(MacroSourceError):
        parse_calendar(good.replace("Non Farm", "CPI \\ud83d"))
