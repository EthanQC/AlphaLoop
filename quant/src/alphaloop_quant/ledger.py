"""The append-only judgement ledger (SQLite).

Every number shown to the owner is written here with the time it was produced and the price at that time.
Rows are never changed or removed: triggers reject UPDATE and DELETE, and scoring adds rows to a separate
table instead of filling in a column. One judgement per (symbol, kind, origin session, method): re-running
the card for the same origin session shows the same numbers and adds nothing.
"""

from __future__ import annotations

import json
import sqlite3
import uuid
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from pathlib import Path

from .prices import Bar, PriceSeries
from .sessions import last_completed_session, sessions_between
from .volatility import METHOD, Forecast, split_factor

_TABLES = ("runs", "judgments", "outcomes", "snapshots")
# What makes a row "the same row". An insert that meets an existing one is refused by a trigger, so
# INSERT OR REPLACE cannot swap a recorded judgement for another on any connection.
_ROW_KEYS = {
    "runs": "run_id = NEW.run_id",
    "judgments": "id = NEW.id OR (symbol = NEW.symbol AND kind = NEW.kind"
    " AND origin_day = NEW.origin_day AND method = NEW.method)",
    "outcomes": "id = NEW.id OR judgment_id = NEW.judgment_id",
    "snapshots": "id = NEW.id",
}
_SCHEMA = """
CREATE TABLE IF NOT EXISTS runs (
    run_id      TEXT PRIMARY KEY,
    created_at  TEXT NOT NULL,
    kind        TEXT NOT NULL,
    info        TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS judgments (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id             TEXT NOT NULL REFERENCES runs(run_id),
    created_at         TEXT NOT NULL,   -- information time (UTC)
    symbol             TEXT NOT NULL,
    kind               TEXT NOT NULL,
    stat               TEXT NOT NULL,   -- close | low | high | rule
    horizon_sessions   INTEGER NOT NULL, -- 0: a rule price, never scored
    nominal            REAL,
    lower              REAL,
    upper              REAL,
    origin_day         TEXT NOT NULL,   -- session of the price the judgement was made from
    origin_price       REAL NOT NULL,   -- that session's close
    target_day         TEXT,            -- expected session, from the exchange calendar
    evidence_level     TEXT NOT NULL,   -- rule | backtest
    evidence_n         INTEGER,
    evidence_coverage  REAL,
    method             TEXT NOT NULL,
    UNIQUE (symbol, kind, origin_day, method)
);
CREATE TABLE IF NOT EXISTS outcomes (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    judgment_id  INTEGER NOT NULL UNIQUE REFERENCES judgments(id),
    scored_at    TEXT NOT NULL,
    target_day   TEXT NOT NULL,   -- session actually used, from the price bars
    realized     REAL,
    hit          INTEGER,         -- 1 | 0 | NULL when void
    note         TEXT
);
CREATE TABLE IF NOT EXISTS snapshots (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id      TEXT NOT NULL REFERENCES runs(run_id),
    created_at  TEXT NOT NULL,
    kind        TEXT NOT NULL,
    payload     TEXT NOT NULL
);
"""
# The origin close stored with a judgement must still be what the price source reports, or the series was
# restated (for example back-adjusted) and the judgement cannot be scored against it.
_ORIGIN_TOLERANCE = 0.005
# Bars that do not line up with a judgement's target session (a bar is missing, or the market was closed on a
# day the calendar counted) may still be filled in by the source. Scoring waits this many sessions past the
# target before it gives up: an outcome row, once written, can never be replaced.
VOID_AFTER_SESSIONS = 5
# A symbol the source has stopped delivering (delisted, renamed) would otherwise stay open, and be
# downloaded, for ever: this many sessions past the target, a judgement is given up when the source itself
# has just answered and still has no bar for that session. A failed download, an offline run or an old
# cache says nothing about the source, and never voids anything: a void can not be taken back.
ABANDON_AFTER_SESSIONS = 20
_ANSWER_IS_FRESH = timedelta(hours=24)
_WAIT = "wait"


@dataclass(frozen=True)
class ScoreResult:
    scored: int  # outcome rows written by this call: hits, misses and voids
    waiting: int  # overdue and not settled yet (no bar, or bars that do not line up): left open


@dataclass(frozen=True)
class ForwardStat:
    kind: str
    nominal: float | None
    n: int
    hits: int

    @property
    def coverage(self) -> float | None:
        return self.hits / self.n if self.n else None


def _iso(moment: datetime) -> str:
    return moment.astimezone(UTC).isoformat(timespec="seconds")


class Ledger:
    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self._db = sqlite3.connect(path)
        self._db.row_factory = sqlite3.Row
        self._db.execute("PRAGMA foreign_keys = ON")
        # With this on, INSERT OR REPLACE fires the DELETE triggers below instead of slipping past them.
        self._db.execute("PRAGMA recursive_triggers = ON")
        with self._db:
            self._db.executescript(_SCHEMA)
            for table in _TABLES:
                self._db.execute(
                    f"CREATE TRIGGER IF NOT EXISTS {table}_no_overwrite BEFORE INSERT ON {table} BEGIN "
                    f"SELECT RAISE(ABORT, 'the ledger is append-only') "
                    f"WHERE EXISTS (SELECT 1 FROM {table} WHERE {_ROW_KEYS[table]}); END"
                )
            # runs has no integer key of its own, so the trigger above cannot see an insert that names an
            # existing rowid: on a connection without recursive_triggers, INSERT OR REPLACE would swap
            # the row.
            self._db.execute(
                "CREATE TRIGGER IF NOT EXISTS runs_no_rowid_overwrite BEFORE INSERT ON runs BEGIN "
                "SELECT RAISE(ABORT, 'the ledger is append-only') "
                "WHERE EXISTS (SELECT 1 FROM runs WHERE rowid = NEW.rowid); END"
            )
            for table in _TABLES:
                for verb in ("UPDATE", "DELETE"):
                    self._db.execute(
                        f"CREATE TRIGGER IF NOT EXISTS {table}_no_{verb.lower()} BEFORE {verb} ON {table} "
                        f"BEGIN SELECT RAISE(ABORT, 'the ledger is append-only'); END"
                    )

    def close(self) -> None:
        self._db.close()

    def __enter__(self) -> Ledger:
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    def start_run(self, kind: str, now: datetime, info: Mapping[str, object]) -> str:
        run_id = uuid.uuid4().hex
        with self._db:
            self._db.execute(
                "INSERT INTO runs (run_id, created_at, kind, info) VALUES (?, ?, ?, ?)",
                (run_id, _iso(now), kind, json.dumps(dict(info), ensure_ascii=False, sort_keys=True)),
            )
        return run_id

    def add_snapshot(self, run_id: str, now: datetime, kind: str, payload: object) -> None:
        with self._db:
            self._db.execute(
                "INSERT INTO snapshots (run_id, created_at, kind, payload) VALUES (?, ?, ?, ?)",
                (
                    run_id,
                    _iso(now),
                    kind,
                    json.dumps(payload, ensure_ascii=False, sort_keys=True, default=str),
                ),
            )

    def add_forecast(
        self, run_id: str, now: datetime, symbol: str, forecast: Forecast, target_day: date
    ) -> bool:
        """Record a range. False when this origin session already has one of this kind."""
        spec = forecast.spec
        return self._insert(
            run_id,
            now,
            symbol,
            spec.kind,
            spec.stat,
            spec.horizon,
            spec.nominal,
            forecast.lower,
            forecast.upper,
            forecast.origin_day,
            forecast.origin_close,
            target_day,
            "backtest",
            forecast.evidence.n,
            forecast.evidence.coverage,
        )

    def add_rule_price(
        self,
        run_id: str,
        now: datetime,
        symbol: str,
        kind: str,
        price: float,
        origin_day: date,
        origin_close: float,
    ) -> bool:
        """Record a price that follows from one of the owner's written rules. Never scored."""
        return self._insert(
            run_id,
            now,
            symbol,
            kind,
            "rule",
            0,
            None,
            price,
            None,
            origin_day,
            origin_close,
            None,
            "rule",
            None,
            None,
        )

    def _insert(
        self,
        run_id,
        now,
        symbol,
        kind,
        stat,
        horizon,
        nominal,
        lower,
        upper,
        origin_day,
        origin_price,
        target_day,
        level,
        evidence_n,
        evidence_coverage,
    ) -> bool:
        # The first judgement made from an origin session stands; a later one is not stored over it.
        if self.recorded(symbol, kind, origin_day) is not None:
            return False
        try:
            with self._db:
                cursor = self._db.execute(
                    "INSERT INTO judgments (run_id, created_at, symbol, kind, stat, horizon_sessions,"
                    " nominal, lower, upper, origin_day, origin_price, target_day, evidence_level,"
                    " evidence_n, evidence_coverage, method)"
                    " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (
                        run_id,
                        _iso(now),
                        symbol,
                        kind,
                        stat,
                        horizon,
                        nominal,
                        lower,
                        upper,
                        origin_day.isoformat(),
                        origin_price,
                        target_day.isoformat() if target_day else None,
                        level,
                        evidence_n,
                        evidence_coverage,
                        METHOD,
                    ),
                )
            return cursor.rowcount == 1
        except sqlite3.IntegrityError:
            if self.recorded(symbol, kind, origin_day) is None:
                raise
            return False  # another run recorded it between the check and the insert

    def recorded(self, symbol: str, kind: str, origin_day: date) -> sqlite3.Row | None:
        """The judgement already held for this symbol, kind and origin session (current method)."""
        return self._db.execute(
            "SELECT * FROM judgments WHERE symbol = ? AND kind = ? AND origin_day = ? AND method = ?",
            (symbol, kind, origin_day.isoformat(), METHOD),
        ).fetchone()

    def _pending(self) -> list[sqlite3.Row]:
        return self._db.execute(
            "SELECT j.* FROM judgments j LEFT JOIN outcomes o ON o.judgment_id = j.id"
            " WHERE o.id IS NULL AND j.horizon_sessions > 0 ORDER BY j.id"
        ).fetchall()

    def pending_symbols(self) -> tuple[str, ...]:
        return tuple(dict.fromkeys(row["symbol"] for row in self._pending()))

    def score_pending(self, series: Mapping[str, PriceSeries], now: datetime) -> ScoreResult:
        """Score every judgement whose target session has a completed bar that lines up with it."""
        scored = waiting = 0
        today = last_completed_session(now)
        for row in self._pending():
            entry = series.get(row["symbol"])
            answered = (
                entry is not None
                and entry.error is None
                and entry.fetched_at is not None
                and now - entry.fetched_at <= _ANSWER_IS_FRESH
            )
            verdict = _settle(row, entry.bars if entry else (), today, answered)
            if verdict is None:
                continue
            if verdict == _WAIT:
                waiting += 1
                continue
            target_day, realized, hit, note = verdict
            try:
                with self._db:
                    self._db.execute(
                        "INSERT INTO outcomes (judgment_id, scored_at, target_day, realized, hit, note)"
                        " VALUES (?, ?, ?, ?, ?, ?)",
                        (row["id"], _iso(now), target_day.isoformat(), realized, hit, note),
                    )
            except sqlite3.IntegrityError:
                continue  # another run scored it in the meantime
            scored += 1
        return ScoreResult(scored, waiting)

    def voided(self) -> int:
        """Judgements that reached their target but could not be scored."""
        return self._db.execute("SELECT COUNT(*) FROM outcomes WHERE hit IS NULL").fetchone()[0]

    def forward_stats(self) -> tuple[ForwardStat, ...]:
        rows = self._db.execute(
            "SELECT j.kind AS kind, MAX(j.nominal) AS nominal, COUNT(*) AS n, SUM(o.hit) AS hits"
            " FROM outcomes o JOIN judgments j ON j.id = o.judgment_id"
            " WHERE o.hit IS NOT NULL GROUP BY j.kind ORDER BY j.kind"
        ).fetchall()
        return tuple(ForwardStat(r["kind"], r["nominal"], r["n"], r["hits"]) for r in rows)

    def counts(self) -> dict[str, int]:
        return {t: self._db.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0] for t in _TABLES}


def _settle(row: sqlite3.Row, bars: tuple[Bar, ...], today: date, answered: bool):
    """What to do with one open judgement, given the bars now on hand.

    `today` is the latest completed session; `answered` says the bars are what the source itself sent
    within the last day (not a failed download, not an old cache).

    None: the target session is not due, or only just. _WAIT: it is overdue and cannot be settled yet (no
    bar for it, or bars that do not line up with it); the source may still fill the gap. Otherwise
    (session, realized, hit, note) for the outcome row; a void has no realized value and no hit.
    """
    origin_day = date.fromisoformat(row["origin_day"])
    target_day = date.fromisoformat(row["target_day"])
    overdue = sessions_between(target_day, today)
    abandoned = answered and overdue >= ABANDON_AFTER_SESSIONS
    if not bars or bars[-1].day < target_day:
        if abandoned:
            note = f"void: the source has no bar for the target session {ABANDON_AFTER_SESSIONS} sessions on"
            return target_day, None, None, note
        return _WAIT if overdue >= VOID_AFTER_SESSIONS else None
    last_day = bars[-1].day
    origin = next((i for i, b in enumerate(bars) if b.day == origin_day), None)
    if origin is not None and abs(bars[origin].close / row["origin_price"] - 1) > _ORIGIN_TOLERANCE:
        note = "void: the price source now reports a different close for the origin session"
        return target_day, None, None, note
    target = None if origin is None else origin + row["horizon_sessions"]
    if target is None or target >= len(bars) or bars[target].day != target_day:
        # Counting bars only equals counting sessions when no bar is missing.
        if sessions_between(target_day, last_day) < VOID_AFTER_SESSIONS and not abandoned:
            return _WAIT
        note = "void: the bars do not line up with the target session (missing bar or closed market)"
        return target_day, None, None, note
    if any(split_factor(bars[i - 1].close, bars[i].close) for i in range(origin + 1, target + 1)):
        return target_day, None, None, "void: suspected split inside the target window"
    window = bars[origin + 1 : target + 1]
    if row["stat"] == "close":
        realized = window[-1].close
    elif row["stat"] == "low":
        realized = min(b.low for b in window)
    else:
        realized = max(b.high for b in window)
    lower, upper = row["lower"], row["upper"]
    hit = int((lower is None or realized >= lower) and (upper is None or realized <= upper))
    return target_day, realized, hit, None
