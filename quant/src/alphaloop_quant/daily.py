"""Assemble the daily card: prices -> ranges, rule checks and events, all recorded in the ledger."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, replace
from datetime import date, datetime, time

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
    Evidence,
    Forecast,
    InsufficientHistory,
    forecasts,
    second_buy_rule_price,
    suspected_splits,
)

HOLDINGS_STALE_AFTER = 3  # sessions since holdings.as_of before the card warns
EVENT_WINDOW_SESSIONS = 5
RULE_SECOND_BUY = "rule_second_buy"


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
    events: tuple[Event, ...] | None  # None: no events file and no calendar
    event_note: str | None  # what is missing from the events, if anything
    forward: tuple[ForwardStat, ...]
    newly_scored: int
    new_judgments: int
    refresh_failed: tuple[tuple[str, str], ...] = ()  # (symbol, reason): current bar, but from the cache
    voided: int = 0  # judgements that could not be scored (split, restated close, missing bar)
    waiting: int = 0  # overdue judgements left open: no bar for the target yet, or bars that do not line up
    backup_note: str | None = None  # the ledger copy made after this card, or why there is none
    backup_failed: bool = False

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
            or self.backup_failed
            or any(c.status in (BREACH, UNKNOWN) for c in self.report.checks)
        )


def _event_order(event: Event) -> tuple:
    return (event.day, event.time_et is None, event.time_et or time(0), event.title)


def build_card(
    holdings: Holdings,
    series: Mapping[str, PriceSeries],
    now: datetime,
    events: tuple[Event, ...] | None,
    ledger: Ledger,
    event_note: str | None = None,
) -> Card:
    expected = last_completed_session(now)
    upcoming = next_open_session(now)
    session_open, session_close = session_hours(upcoming)

    settled = ledger.score_pending(series, now)
    run_id = ledger.start_run("card", now, {"method": METHOD, "expected_bar_day": expected.isoformat()})

    held = set(holdings.held_symbols())
    lines: list[SymbolLine] = []
    failures: list[tuple[str, str]] = []
    closes: dict[str, float] = {}
    stale_closes: dict[str, list] = {}
    refresh_failed: list[tuple[str, str]] = []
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
            stale_closes[symbol] = [last.day.isoformat(), last.close]  # shown on the card, so kept
            lines.append(
                SymbolLine(symbol, symbol in held, last.day, last.close, {}, None, "行情过期，未出区间", ())
            )
            continue
        if entry.error:
            refresh_failed.append((symbol, entry.error))
        closes[symbol] = last.close
        splits = tuple(suspected_splits(entry.bars))
        rule_price = second_buy_rule_price(entry.bars)
        if rule_price is not None:
            if ledger.add_rule_price(run_id, now, symbol, RULE_SECOND_BUY, rule_price, last.day, last.close):
                new_judgments += 1
            else:
                rule_price = ledger.recorded(symbol, RULE_SECOND_BUY, last.day)["lower"]
        try:
            found = forecasts(entry.bars)
        except InsufficientHistory:
            note = f"干净的历史不足 {POOL_MIN} 个交易日（约一年），未出区间"
            lines.append(
                SymbolLine(symbol, symbol in held, last.day, last.close, {}, rule_price, note, splits)
            )
            continue
        # The card shows what the ledger holds. The first judgement made from an origin session stands:
        # when a later run computes something else (the source restated a bar), the recorded one is shown.
        # And a range is only a forecast if it was recorded before its first target session opened.
        late = now >= session_hours(session_after(last.day, 1))[0]
        shown: dict[str, Forecast] = {}
        restated = False
        for forecast in found:
            kept = ledger.recorded(symbol, forecast.spec.kind, forecast.origin_day)
            if kept is None:
                if late:
                    continue
                target = session_after(forecast.origin_day, forecast.spec.horizon)
                new_judgments += ledger.add_forecast(run_id, now, symbol, forecast, target)
            else:
                restated = restated or abs(kept["origin_price"] / forecast.origin_close - 1) > 1e-9
                forecast = replace(
                    forecast,
                    lower=kept["lower"],
                    upper=kept["upper"],
                    origin_close=kept["origin_price"],
                    evidence=Evidence(kept["evidence_n"], kept["evidence_coverage"]),
                )
            shown[forecast.spec.kind] = forecast
        notes = []
        if len(shown) < len(found):
            notes.append("下一个交易日已经开盘，开盘后不再出新区间")
        if restated:
            notes.append("行情源改过这一天的收盘价；区间沿用首次记入台账的那一版")
        note = "；".join(notes) or None
        lines.append(
            SymbolLine(symbol, symbol in held, last.day, last.close, shown, rule_price, note, splits)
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
            "stale_closes": stale_closes,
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
        visible = tuple(sorted((e for e in events if first <= e.day <= last_day), key=_event_order))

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
        event_note=event_note,
        forward=ledger.forward_stats(),
        newly_scored=settled.scored,
        new_judgments=new_judgments,
        refresh_failed=tuple(refresh_failed),
        voided=ledger.voided(),
        waiting=settled.waiting,
    )
