"""US macro calendar: scheduled releases with the consensus forecast and the previous value.

Stored every day because it cannot be backfilled: once a number is released, the forecast that stood
before it is gone from the source. The numbers here are the source's, shown with its name; nothing in
this package derives a price or a probability from them.
"""

from __future__ import annotations

import http.client
import json
import urllib.parse
import urllib.request
from datetime import UTC, date, datetime, time, timedelta
from decimal import Decimal

from .prices import NEW_YORK
from .sessions import Event

SOURCE = "tradingview-economic-calendar"
SOURCE_LABEL = "TradingView 经济日历"
_URL = "https://economic-calendar.tradingview.com/events"
# Everything needed to read a number later without the source: the displayed value, its magnitude
# ("scale", such as K or M, when the source gives one), its unit, and the raw value.
_KEPT = (
    "id", "date", "title", "indicator", "period", "importance", "unit", "scale", "currency",
    "forecast", "previous", "actual", "forecastRaw", "previousRaw", "actualRaw", "source",
)  # fmt: skip
HIGH_IMPORTANCE = 1


class MacroSourceError(RuntimeError):
    """The calendar could not be fetched or understood."""


def parse_calendar(body: str) -> list[dict]:
    """The rows of a calendar response, reduced to the fields that are stored. High importance only."""
    try:
        doc = json.loads(body)
        rows = doc["result"]
        kept = [
            {key: row.get(key) for key in _KEPT}
            for row in rows
            if row.get("importance") == HIGH_IMPORTANCE and row.get("title") and _when(row) is not None
        ]
        # The rows are stored and their titles printed: text that cannot be written (an unpaired
        # surrogate escape) is caught here, not when the ledger or the card file is written.
        json.dumps(kept, ensure_ascii=False).encode("utf-8")
    except (ValueError, KeyError, TypeError, AttributeError, ArithmeticError, RecursionError) as exc:
        raise MacroSourceError(f"unexpected calendar response ({type(exc).__name__})") from None
    return sorted(kept, key=lambda row: (row["date"], row["title"]))


def fetch_us_calendar(now: datetime, days: int = 14, timeout: float = 60.0) -> list[dict]:
    """High-importance US releases from `now` to `days` ahead. Uses the environment's proxy settings."""
    start = now.astimezone(UTC).replace(hour=0, minute=0, second=0, microsecond=0)
    query = urllib.parse.urlencode(
        {
            "from": f"{start:%Y-%m-%dT%H:%M:%S}.000Z",
            "to": f"{start + timedelta(days=days):%Y-%m-%dT%H:%M:%S}.000Z",
            "countries": "US",
        }
    )
    request = urllib.request.Request(
        f"{_URL}?{query}",
        headers={"User-Agent": "Mozilla/5.0", "Origin": "https://www.tradingview.com"},
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:  # noqa: S310 (fixed https URL)
            return parse_calendar(response.read().decode("utf-8", "replace"))
    except (OSError, http.client.HTTPException) as exc:
        raise MacroSourceError(f"{type(exc).__name__}: {exc}") from exc


def _when(row: dict) -> tuple[date, time | None] | None:
    """New York day and time of a release. A value with no time part is a day, not midnight."""
    try:
        text = str(row["date"])
        if len(text) <= 10:
            return date.fromisoformat(text), None
        moment = datetime.fromisoformat(text.replace("Z", "+00:00"))
        if moment.tzinfo is None:
            # The source writes UTC. A time without a zone is read as UTC too, never as this machine's zone.
            moment = moment.replace(tzinfo=UTC)
        moment = moment.astimezone(NEW_YORK)
    except (KeyError, ValueError, OverflowError):
        return None
    return moment.date(), moment.time().replace(tzinfo=None)


def _number(value: object, row: dict) -> str:
    if isinstance(value, bool) or not isinstance(value, int | float) or value != value:
        return "—"
    if value in (float("inf"), float("-inf")):
        return "—"
    # In plain notation with the digits the source gave: "%g" rounds to six and writes 1234567 as
    # 1.23457e+06. A float keeps twelve significant digits, which drops binary noise (0.1 + 0.2) and
    # nothing a release would carry; the stored row has the value as it came.
    text = format(Decimal(value if isinstance(value, int) else format(value, ".12g")), "f")
    if "." in text:
        text = text.rstrip("0").rstrip(".")
    if text in ("-0", ""):
        text = "0"
    return f"{text}{row.get('scale') or ''}{row.get('unit') or ''}"


def to_events(rows: list[dict]) -> tuple[Event, ...]:
    """Calendar rows as card events. The title carries the source's forecast and previous value."""
    events = []
    for row in rows:
        when = _when(row)
        if when is None:
            continue
        period = f"{row['period']}；" if row.get("period") else ""
        detail = f"预期 {_number(row.get('forecast'), row)}，前值 {_number(row.get('previous'), row)}"
        title = f"{row['title']}（{period}{detail}；来源 {SOURCE_LABEL}）"
        events.append(Event(when[0], when[1], title, "macro", ()))
    return tuple(events)


def first_day(rows: list[dict]) -> date | None:
    days = [w[0] for w in map(_when, rows) if w is not None]
    return min(days) if days else None
