"""Next earnings dates for the symbols on the card.

One request to the TradingView screener asks for every US-listed company that reports within
LOOKAHEAD_DAYS; the symbols on the card are matched here, so the request never says what is held or
watched. The dates are the source's. It has no field that says whether a company has announced its date,
so nothing here calls a date confirmed, and a hand-written earnings event for a symbol replaces the
source's.
"""

from __future__ import annotations

import http.client
import json
import urllib.request
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta

from .prices import NEW_YORK
from .sessions import Event

SOURCE = "tradingview-screener"
SOURCE_LABEL = "TradingView 选股器"
_URL = "https://scanner.tradingview.com/america/scan"
_COLUMNS = ("name", "type", "earnings_release_next_date", "earnings_release_next_time")
_EXCHANGES = frozenset({"NASDAQ", "NYSE", "AMEX"})
# Longer than the widest usual gap between two reports (a third quarter and the annual report can be four
# months apart; some foreign listings report twice a year), so a company the source knows has its next
# date inside the window and "no date" can be told from "nothing soon".
LOOKAHEAD_DAYS = 200
# A hand-written earnings date replaces the source's only when the two are this close: further apart they
# are two different reports, and the nearer one must not disappear.
SAME_REPORT_DAYS = 30
_MAX_ROWS = 20000
# The window holds several thousand companies. Far fewer means the source changed (a renamed column
# comes back as null with HTTP 200) or cut its answer short: not to be read as "no earnings".
MIN_ROWS = 200
_SESSION = {-1: "盘前", 1: "盘后"}


class EarningsSourceError(RuntimeError):
    """The screener could not be fetched or understood."""


@dataclass(frozen=True)
class EarningsDate:
    symbol: str  # as the source writes it, e.g. BRK.B
    day: date  # New York date
    session: str | None  # 盘前 / 盘后; None when the source does not say


@dataclass(frozen=True)
class Matched:
    events: tuple[Event, ...]
    rows: list[dict]  # what is stored: the source's date for every symbol on the card that has one
    missing: tuple[str, ...]  # symbols on the card, funds aside, that the source has no date for
    differing: tuple[str, ...]  # hand-written earnings dates that differ from the source's
    checked: int  # symbols looked up


def _key(symbol: str) -> str:
    return symbol.upper().replace("-", ".")  # class shares: BRK-B and BRK.B are the same listing


def parse_screen(body: str, today: date) -> dict[str, EarningsDate]:
    """Earliest earnings date from `today` on per symbol, for the three US listing exchanges.

    The source writes a date as an instant on that day in UTC (noon, so far), so the UTC date is the date.
    A date before `today` is not a next date, whatever the source calls it, and is left out.
    """
    try:
        doc = json.loads(body)
        rows, total = doc["data"], doc["totalCount"]
        if not isinstance(rows, list) or isinstance(total, bool) or not isinstance(total, int):
            raise TypeError("data or totalCount")
        found: dict[str, EarningsDate] = {}
        for row in rows:
            name, _kind, stamp, flag = row["d"]
            if str(row["s"]).partition(":")[0] not in _EXCHANGES or not isinstance(name, str):
                continue
            if not name.isascii():
                continue  # no ticker; and nothing that cannot be stored may leave this function
            if isinstance(stamp, bool) or not isinstance(stamp, int | float):
                continue
            day = datetime.fromtimestamp(stamp, UTC).date()
            if day < today:
                continue
            session = _SESSION.get(flag) if isinstance(flag, int) and not isinstance(flag, bool) else None
            if _key(name) not in found or day < found[_key(name)].day:
                found[_key(name)] = EarningsDate(name.upper(), day, session)
    except (ValueError, KeyError, TypeError, AttributeError, ArithmeticError, OSError, RecursionError) as exc:
        raise EarningsSourceError(f"unexpected screener response ({type(exc).__name__})") from None
    if total > len(rows):
        raise EarningsSourceError(f"the screener sent {len(rows)} of {total} rows")
    if len(found) < MIN_ROWS:
        raise EarningsSourceError(f"only {len(found)} dated companies in {LOOKAHEAD_DAYS} days")
    return found


def fetch_screen(now: datetime, timeout: float = 60.0) -> dict[str, EarningsDate]:
    """Every US-listed company's next earnings date from today on. Uses the environment's proxy settings."""
    today = now.astimezone(NEW_YORK).date()
    start = datetime(today.year, today.month, today.day, tzinfo=UTC)  # the source dates in UTC
    end = start + timedelta(days=LOOKAHEAD_DAYS)
    query = {
        "filter": [
            {
                "left": "earnings_release_next_date",
                "operation": "in_range",
                "right": [int(start.timestamp()), int(end.timestamp())],
            }
        ],
        "columns": list(_COLUMNS),
        "sort": {"sortBy": "earnings_release_next_date", "sortOrder": "asc"},
        "range": [0, _MAX_ROWS],
    }
    request = urllib.request.Request(
        _URL,
        data=json.dumps(query).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "User-Agent": "Mozilla/5.0",
            "Origin": "https://www.tradingview.com",
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:  # noqa: S310 (fixed https URL)
            return parse_screen(response.read().decode("utf-8", "replace"), today)
    except (OSError, http.client.HTTPException) as exc:
        raise EarningsSourceError(f"{type(exc).__name__}: {exc}") from exc


def match(
    found: Mapping[str, EarningsDate],
    symbols: Iterable[str],
    funds: Iterable[str],
    handwritten: Iterable[Event],
    today: date,
) -> Matched:
    """The card's symbols against the screener. `funds` have no earnings and are never reported missing.

    A hand-written earnings event dated today or later replaces the source's date for its symbols when
    the two are within SAME_REPORT_DAYS: the owner wrote it from the company's own announcement. When the
    dates differ, that is said, not hidden. Further apart they are different reports and both are shown.
    """
    own: dict[str, list[date]] = {}
    for event in handwritten:
        if event.kind == "earnings" and event.day >= today:
            for symbol in event.symbols:
                own.setdefault(_key(symbol), []).append(event.day)
    skip = {_key(symbol) for symbol in funds}
    events: list[Event] = []
    rows: list[dict] = []
    missing: list[str] = []
    differing: list[str] = []
    checked = 0
    for symbol in dict.fromkeys(symbols):
        checked += 1
        entry = found.get(_key(symbol))
        if entry is None:
            if _key(symbol) not in skip and _key(symbol) not in own:
                missing.append(symbol)
            continue
        rows.append(
            {
                "symbol": symbol,
                "source_symbol": entry.symbol,
                "date": entry.day.isoformat(),
                "session": entry.session,
            }
        )
        near = [d for d in own.get(_key(symbol), ()) if abs((d - entry.day).days) <= SAME_REPORT_DAYS]
        if near:
            written = min(near, key=lambda d: abs((d - entry.day).days))
            if written != entry.day:
                differing.append(f"{symbol}：手写的财报日是 {written:%m-%d}，来源给的是 {entry.day:%m-%d}")
            continue
        title = (
            f"{symbol} 财报（{entry.session or '盘前盘后未知'}；来源 {SOURCE_LABEL}，日期未必已由公司确认）"
        )
        events.append(Event(entry.day, None, title, "earnings", (symbol,)))
    return Matched(tuple(events), rows, tuple(missing), tuple(differing), checked)


def note(matched: Matched) -> str:
    """One line for the card: what was looked up, and what the source could not answer."""
    line = (
        f"财报日历（{SOURCE_LABEL}，非官方）：{matched.checked} 个标的里 {len(matched.rows)} 个"
        f"查到了未来 {LOOKAHEAD_DAYS} 天内的财报日"
    )
    if matched.missing:
        line += (
            f"；查不到的：{'、'.join(matched.missing)}"
            "（基金没有财报，属正常；个股出现在这里，是来源不认识这个代码或还没排期，要自己核对）"
        )
    rest = matched.checked - len(matched.rows) - len(matched.missing)
    if rest:
        line += f"；另有 {rest} 个标成了基金或只有你手写的财报日，不算缺"
    if matched.differing:
        line += "\n⚠️ " + "；".join(matched.differing) + "。卡片按手写的显示。"
    return line
