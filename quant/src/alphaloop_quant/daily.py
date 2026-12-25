"""Assemble the daily card: prices -> ranges, rule checks and events, all recorded in the ledger."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from datetime import date, datetime

from .discipline import BREACH, UNKNOWN, DisciplineReport, check_discipline
from .holdings import Holdings
from .ledger import ForwardStat, Ledger
from .prices import NEW_YORK, PriceSeries
from .sessions import (
    Event,
    last_completed_session,
    next_open_session,
    session_after,
    session_hours,
    sessions_between,
)
from .volatility import (
    METHOD,
    POOL_MIN,
    Forecast,
    InsufficientHistory,
    forecasts,
    second_buy_rule_price,
    suspected_splits,
)

HOLDINGS_STALE_AFTER = 3  # sessions since holdings.as_of before the card warns
EVENT_WINDOW_SESSIONS = 5


@dataclass(frozen=True)
class SymbolLine:
    symbol: str
    held: bool
    last_day: date | None
    last_close: float | None
    forecasts: dict[str, Forecast]  # by RangeSpec.kind
    rule_price: float | None
    note: str | None  # why there is no range
    splits: tuple[date, ...]  # suspected split days removed from the return series


@dataclass(frozen=True)
class Card:
    generated_at: datetime
    next_session: date
    session_open: datetime  # Beijing time
    session_close: datetime  # Beijing time
    expected_bar_day: date
    holdings_as_of: date
    holdings_age_sessions: int
    report: DisciplineReport
    lines: tuple[SymbolLine, ...]
    failures: tuple[tuple[str, str], ...]  # (symbol, reason) for every symbol without a current bar
    events: tuple[Event, ...] | None  # None: no events file
    forward: tuple[ForwardStat, ...]
    newly_scored: int
    new_judgments: int

    @property
    def all_prices_failed(self) -> bool:
        return bool(self.lines) and len(self.failures) == len(self.lines)

    @property
    def holdings_stale(self) -> bool:
        return self.holdings_age_sessions > HOLDINGS_STALE_AFTER

    @property
    def alert(self) -> bool:
        return (
            bool(self.failures)
            or self.holdings_stale
            or any(c.status in (BREACH, UNKNOWN) for c in self.report.checks)
        )


def build_card(
    holdings: Holdings,
    series: Mapping[str, PriceSeries],
    now: datetime,
    events: tuple[Event, ...] | None,
    ledger: Ledger,
) -> Card:
    expected = last_completed_session(now)
    upcoming = next_open_session(now)
    session_open, session_close = session_hours(upcoming)

    newly_scored = ledger.score_pending(series, now)
    run_id = ledger.start_run("card", now, {"method": METHOD, "expected_bar_day": expected.isoformat()})

    held = set(holdings.held_symbols())
    lines: list[SymbolLine] = []
    failures: list[tuple[str, str]] = []
    closes: dict[str, float] = {}
    new_judgments = 0
    for symbol in holdings.all_symbols():
        entry = series.get(symbol)
        last = entry.last if entry else None
        if entry is None or last is None:
            reason = (entry.error if entry else None) or "没有取到行情"
            failures.append((symbol, reason))
            lines.append(SymbolLine(symbol, symbol in held, None, None, {}, None, "没有行情，未出区间", ()))
            continue
        if last.day < expected:
            reason = f"行情停在 {last.day}，应到 {expected}" + (f"（{entry.error}）" if entry.error else "")
            failures.append((symbol, reason))
            lines.append(
                SymbolLine(symbol, symbol in held, last.day, last.close, {}, None, "行情过期，未出区间", ())
            )
            continue
        closes[symbol] = last.close
        splits = tuple(suspected_splits(entry.bars))
        try:
            found = forecasts(entry.bars)
        except InsufficientHistory:
            note = f"干净的历史不足 {POOL_MIN} 个交易日（约一年），未出区间"
            lines.append(SymbolLine(symbol, symbol in held, last.day, last.close, {}, None, note, splits))
            continue
        for forecast in found:
            target = session_after(forecast.origin_day, forecast.spec.horizon)
            new_judgments += ledger.add_forecast(run_id, now, symbol, forecast, target)
        rule_price = second_buy_rule_price(entry.bars)
        if rule_price is not None:
            new_judgments += ledger.add_rule_price(
                run_id, now, symbol, "rule_second_buy", rule_price, last.day, last.close
            )
        lines.append(
            SymbolLine(
                symbol,
                symbol in held,
                last.day,
                last.close,
                {f.spec.kind: f for f in found},
                rule_price,
                None,
                splits,
            )
        )

    report = check_discipline(holdings, closes)
    ledger.add_snapshot(
        run_id,
        now,
        "holdings",
        {
            "as_of": holdings.as_of.isoformat(),
            "cash": holdings.cash,
            "positions": [
                {"symbol": p.symbol, "shares": p.shares, "sector": p.sector, "etf": p.etf}
                for p in holdings.positions
            ],
            "watchlist": list(holdings.watchlist),
            "closes": closes,
        },
    )
    ledger.add_snapshot(
        run_id,
        now,
        "discipline",
        {
            "total_assets": report.total_assets,
            "cash_ratio": report.cash_ratio,
            "checks": [
                {"key": c.key, "status": c.status, "title": c.title, "detail": c.detail}
                for c in report.checks
            ],
        },
    )

    visible: tuple[Event, ...] | None = None
    if events is not None:
        first = now.astimezone(NEW_YORK).date()
        last_day = session_after(upcoming, EVENT_WINDOW_SESSIONS - 1)
        visible = tuple(e for e in events if first <= e.day <= last_day)

    return Card(
        generated_at=now,
        next_session=upcoming,
        session_open=session_open,
        session_close=session_close,
        expected_bar_day=expected,
        holdings_as_of=holdings.as_of,
        holdings_age_sessions=sessions_between(holdings.as_of, expected),
        report=report,
        lines=tuple(lines),
        failures=tuple(failures),
        events=visible,
        forward=ledger.forward_stats(),
        newly_scored=newly_scored,
        new_judgments=new_judgments,
    )
