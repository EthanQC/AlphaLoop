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
