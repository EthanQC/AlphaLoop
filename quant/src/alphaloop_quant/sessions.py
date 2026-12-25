"""US trading sessions and the hand-written event list. Standard library only.

The NYSE calendar is computed from the exchange's holiday rules, not kept as a table of dates: the previous
system's hand-kept table stopped at the end of 2026 and its jobs would have failed on 2027-01-01. Rules as
in force since 2022 (Juneteenth added). What rules cannot know is an unscheduled closure (a day of mourning,
a storm); on such a day the card is one session early, and the price bars, which decide the scoring, are
unaffected.
"""

from __future__ import annotations

import tomllib
from dataclasses import dataclass
from datetime import date, datetime, time, timedelta
from functools import cache
from pathlib import Path
from zoneinfo import ZoneInfo

from .prices import CLOSE_SETTLED, NEW_YORK

BEIJING = ZoneInfo("Asia/Shanghai")
_OPEN, _CLOSE, _EARLY_CLOSE = time(9, 30), time(16, 0), time(13, 0)
_MON, _THU, _FRI, _SAT, _SUN = 0, 3, 4, 5, 6


class EventsError(ValueError):
    """events.toml is malformed."""


def _nth_weekday(year: int, month: int, weekday: int, n: int) -> date:
    first = date(year, month, 1)
    return first + timedelta(days=(weekday - first.weekday()) % 7 + 7 * (n - 1))


def _last_weekday(year: int, month: int, weekday: int) -> date:
    last = date(year + (month == 12), month % 12 + 1, 1) - timedelta(days=1)
    return last - timedelta(days=(last.weekday() - weekday) % 7)


def _easter(year: int) -> date:
    """Gregorian Easter Sunday (anonymous Gregorian algorithm)."""
    a, b, c = year % 19, year // 100, year % 100
    d, e = b // 4, b % 4
    g = (b - (b + 8) // 25 + 1) // 3
    h = (19 * a + b - d - g + 15) % 30
    i, k = c // 4, c % 4
    m = (32 + 2 * e + 2 * i - h - k) % 7
    n = (a + 11 * h + 22 * m) // 451
    month, day = divmod(h + m - 7 * n + 114, 31)
    return date(year, month, day + 1)


def _observed(day: date, *, saturday_moves_to_friday: bool = True) -> date | None:
    """A fixed-date holiday on Sunday is kept on Monday; on Saturday it is kept on Friday, or not at all."""
    if day.weekday() == _SUN:
        return day + timedelta(days=1)
    if day.weekday() == _SAT:
        return day - timedelta(days=1) if saturday_moves_to_friday else None
    return day


@cache
def holidays(year: int) -> frozenset[date]:
    """Full-day NYSE holidays that fall in `year`."""
    days = {
        # New Year's Day on a Saturday is not made up on the Friday before.
        _observed(date(year, 1, 1), saturday_moves_to_friday=False),
        _nth_weekday(year, 1, _MON, 3),  # Martin Luther King Jr. Day
        _nth_weekday(year, 2, _MON, 3),  # Washington's Birthday
        _easter(year) - timedelta(days=2),  # Good Friday
        _last_weekday(year, 5, _MON),  # Memorial Day
        _observed(date(year, 7, 4)),  # Independence Day
        _nth_weekday(year, 9, _MON, 1),  # Labor Day
        _nth_weekday(year, 11, _THU, 4),  # Thanksgiving
        _observed(date(year, 12, 25)),  # Christmas
    }
    if year >= 2022:
        days.add(_observed(date(year, 6, 19)))  # Juneteenth
    return frozenset(d for d in days if d is not None)


# Closures no rule produces. Checked against exchange_calendars 2022-01-03..2027-12-24: with this list the
# sessions and the 13:00 closes are identical. A future one has to be added here when it is announced.
UNSCHEDULED_CLOSURES = frozenset({date(2025, 1, 9)})  # national day of mourning


def is_session(day: date) -> bool:
    return day.weekday() < _SAT and day not in holidays(day.year) and day not in UNSCHEDULED_CLOSURES


def _closes_early(day: date) -> bool:
    """13:00 closes: the day after Thanksgiving, Christmas Eve and the day before Independence Day."""
    if not is_session(day):
        return False
    return (
        day == _nth_weekday(day.year, 11, _THU, 4) + timedelta(days=1)
        or (day.month, day.day) == (12, 24)
        or (day.month, day.day) == (7, 3)
    )


def session_after(day: date, count: int = 1) -> date:
    """The `count`-th session strictly after `day`."""
    if count < 1:
        raise ValueError("count must be at least 1")
    while count:
        day += timedelta(days=1)
        count -= is_session(day)
    return day


def sessions_between(after: date, until: date) -> int:
    """Number of sessions d with after < d <= until."""
    return sum(is_session(after + timedelta(days=i)) for i in range(1, (until - after).days + 1))


def session_hours(day: date) -> tuple[datetime, datetime]:
    """Regular-hours open and close of a session, in Beijing time."""
    if not is_session(day):
        raise ValueError(f"{day} is not a trading session")
    close = _EARLY_CLOSE if _closes_early(day) else _CLOSE
    return (
        datetime.combine(day, _OPEN, NEW_YORK).astimezone(BEIJING),
        datetime.combine(day, close, NEW_YORK).astimezone(BEIJING),
    )


def last_completed_session(now: datetime) -> date:
    """The latest session whose daily bar prices.completed_sessions accepts (same 16:15 New York rule)."""
    day = now.astimezone(NEW_YORK).date()
    while not (is_session(day) and datetime.combine(day, CLOSE_SETTLED, NEW_YORK) <= now):
        day -= timedelta(days=1)
    return day


def next_open_session(now: datetime) -> date:
    """The first session that has not closed yet."""
    day = now.astimezone(NEW_YORK).date()
    while not (is_session(day) and session_hours(day)[1] > now):
        day += timedelta(days=1)
    return day


@dataclass(frozen=True)
class Event:
    day: date  # New York date
    time_et: time | None
    title: str
    kind: str  # "macro" | "earnings" | "other"
    symbols: tuple[str, ...]

    def beijing(self) -> datetime | None:
        if self.time_et is None:
            return None
        return datetime.combine(self.day, self.time_et, NEW_YORK).astimezone(BEIJING)


def parse_events(text: str) -> tuple[Event, ...]:
    try:
        doc = tomllib.loads(text)
    except tomllib.TOMLDecodeError as exc:
        raise EventsError(f"not valid TOML: {exc}") from exc
    raw_events = doc.get("events", [])
    if not isinstance(raw_events, list):
        raise EventsError("events must be written as [[events]] entries")
    events: list[Event] = []
    for i, raw in enumerate(raw_events, 1):
        where = f"events #{i}"
        if not isinstance(raw, dict):
            raise EventsError(f"{where}: must be a table")
        day = raw.get("date")
        if isinstance(day, datetime) or not isinstance(day, date):
            raise EventsError(f"{where}: date is required, e.g. 2027-01-13 (New York date, no quotes)")
        title = raw.get("title")
        if not isinstance(title, str) or not title.strip():
            raise EventsError(f"{where}: title is required")
        kind = raw.get("kind", "other")
        if kind not in ("macro", "earnings", "other"):
            raise EventsError(f"{where}: kind must be macro, earnings or other")
        when = raw.get("time_et")
        if when is not None:
            try:
                when = time.fromisoformat(when) if isinstance(when, str) else when
            except ValueError as exc:
                raise EventsError(f'{where}: time_et must look like "08:30"') from exc
            if not isinstance(when, time):
                raise EventsError(f'{where}: time_et must look like "08:30"')
            when = when.replace(tzinfo=None)
        symbols = raw.get("symbols", [])
        if not isinstance(symbols, list) or not all(isinstance(s, str) for s in symbols):
            raise EventsError(f"{where}: symbols must be a list of tickers")
        events.append(Event(day, when, title.strip(), kind, tuple(s.strip().upper() for s in symbols)))
    return tuple(sorted(events, key=lambda e: (e.day, e.time_et or time.min, e.title)))


def load_events(path: Path) -> tuple[Event, ...] | None:
    """None when the file does not exist: the card then says the calendar is not configured."""
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return None
    try:
        return parse_events(text)
    except EventsError as exc:
        raise EventsError(f"{path}: {exc}") from exc
