from __future__ import annotations

from datetime import UTC, date, datetime

import pytest

from alphaloop_quant.prices import NEW_YORK
from alphaloop_quant.sessions import (
    EventsError,
    holidays,
    is_session,
    last_completed_session,
    load_events,
    next_open_session,
    parse_events,
    session_after,
    session_hours,
    sessions_between,
)


def test_holiday_rules_reproduce_the_published_nyse_schedule():
    assert holidays(2026) == {
        date(2026, 1, 1), date(2026, 1, 19), date(2026, 2, 16), date(2026, 4, 3), date(2026, 5, 25),
        date(2026, 6, 19), date(2026, 7, 3), date(2026, 9, 7), date(2026, 11, 26), date(2026, 12, 25),
    }  # fmt: skip
    assert holidays(2027) == {
        date(2027, 1, 1), date(2027, 1, 18), date(2027, 2, 15), date(2027, 3, 26), date(2027, 5, 31),
        date(2027, 6, 18), date(2027, 7, 5), date(2027, 9, 6), date(2027, 11, 25), date(2027, 12, 24),
    }  # fmt: skip
    # 2028-01-01 is a Saturday: not made up on Friday 2027-12-31, and 2028 itself has one holiday fewer.
    assert is_session(date(2027, 12, 31)) and len(holidays(2028)) == 9
    assert date(2021, 6, 18) not in holidays(2021)  # Juneteenth became a market holiday in 2022


def test_sessions_skip_weekends_and_holidays():
    assert is_session(date(2026, 12, 24))
    assert not is_session(date(2026, 12, 25))  # Christmas
    assert not is_session(date(2026, 12, 26))  # Saturday
    assert not is_session(date(2027, 1, 1))  # the old hand-kept calendar ended in 2026
    assert session_after(date(2026, 12, 24)) == date(2026, 12, 28)
    assert session_after(date(2026, 12, 24), 5) == date(2027, 1, 4)
    assert sessions_between(date(2026, 12, 21), date(2026, 12, 24)) == 3
    assert sessions_between(date(2026, 12, 24), date(2026, 12, 24)) == 0


def test_session_hours_are_in_beijing_time():
    opens, closes = session_hours(date(2026, 12, 28))  # winter: 09:30-16:00 New York
    assert (opens.month, opens.day, opens.hour, opens.minute) == (12, 28, 22, 30)
    assert (closes.month, closes.day, closes.hour, closes.minute) == (12, 29, 5, 0)
    summer_open, _ = session_hours(date(2026, 7, 1))
    assert (summer_open.hour, summer_open.minute) == (21, 30)
    for half_day in (date(2026, 12, 24), date(2026, 11, 27), date(2025, 7, 3)):  # 13:00 New York closes
        _, early = session_hours(half_day)
        assert early.astimezone(NEW_YORK).hour == 13
    with pytest.raises(ValueError):
        session_hours(date(2026, 12, 25))


def test_completed_and_upcoming_sessions_around_a_holiday():
    christmas_evening_beijing = datetime(2026, 12, 25, 13, 0, tzinfo=UTC)
    assert last_completed_session(christmas_evening_beijing) == date(2026, 12, 24)
    assert next_open_session(christmas_evening_beijing) == date(2026, 12, 28)
    during_session = datetime(2026, 12, 28, 18, 0, tzinfo=UTC)  # 13:00 New York
    assert last_completed_session(during_session) == date(2026, 12, 24)
    assert next_open_session(during_session) == date(2026, 12, 28)
    after_close = datetime(2026, 12, 28, 21, 15, tzinfo=UTC)  # 16:15 New York
    assert last_completed_session(after_close) == date(2026, 12, 28)
    assert next_open_session(after_close) == date(2026, 12, 29)


def test_events_are_sorted_and_converted_to_beijing_time():
    events = parse_events(
        '[[events]]\ndate = 2027-01-13\ntime_et = "08:30"\ntitle = "CPI"\nkind = "macro"\n'
        '[[events]]\ndate = 2027-01-12\ntitle = "某公司财报"\nkind = "earnings"\nsymbols = ["aaa"]\n'
    )
    assert [e.title for e in events] == ["某公司财报", "CPI"]
    assert events[0].beijing() is None and events[0].symbols == ("AAA",)
    when = events[1].beijing()
    assert (when.month, when.day, when.hour, when.minute) == (1, 13, 21, 30)


@pytest.mark.parametrize(
    "text",
    [
        '[[events]]\ntitle = "x"\n',
        "[[events]]\ndate = 2027-01-13\n",
        '[[events]]\ndate = 2027-01-13\ntitle = "x"\nkind = "rumour"\n',
        '[[events]]\ndate = 2027-01-13\ntitle = "x"\ntime_et = "8.30am"\n',
        "[[events",
    ],
)
def test_bad_event_files_are_rejected(text):
    with pytest.raises(EventsError):
        parse_events(text)


def test_a_missing_events_file_is_not_an_error(tmp_path):
    assert load_events(tmp_path / "events.toml") is None


def test_the_one_unscheduled_closure_on_record_is_not_a_session():
    from alphaloop_quant.sessions import is_session

    assert not is_session(date(2025, 1, 9)) and is_session(date(2025, 1, 10))
