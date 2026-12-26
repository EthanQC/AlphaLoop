from __future__ import annotations

import sqlite3
from dataclasses import replace
from datetime import UTC, date, datetime, timedelta

import pytest
from conftest import make_bars

from alphaloop_quant.ledger import ABANDON_AFTER_SESSIONS, VOID_AFTER_SESSIONS, Ledger, ScoreResult
from alphaloop_quant.prices import PriceSeries
from alphaloop_quant.sessions import session_after
from alphaloop_quant.volatility import SPECS, Evidence, Forecast

NOW = datetime(2026, 12, 25, 13, 0, tzinfo=UTC)
SPEC = {s.kind: s for s in SPECS}


def series(bars):
    return {"AAA": PriceSeries("AAA", tuple(bars), NOW, False, None)}


def forecast(kind, origin, lower, upper):
    return Forecast(SPEC[kind], origin.day, origin.close, 0.02, lower, upper, Evidence(1000, 0.8))


@pytest.fixture
def ledger(tmp_path):
    with Ledger(tmp_path / "ledger.sqlite") as opened:
        yield opened


def test_rows_cannot_be_changed_or_removed(ledger, tmp_path):
    bars = make_bars(10)
    run = ledger.start_run("card", NOW, {"x": 1})
    ledger.add_forecast(run, NOW, "AAA", forecast("close_1d_80", bars[-2], 1.0, 2.0), bars[-1].day)
    ledger.add_snapshot(run, NOW, "holdings", {"cash": 1})
    ledger.score_pending(series(bars), NOW)
    raw = sqlite3.connect(tmp_path / "ledger.sqlite")
    for table in ("runs", "judgments", "outcomes", "snapshots"):
        assert raw.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0] == 1
        with pytest.raises(sqlite3.IntegrityError, match="append-only"):
            raw.execute(f"DELETE FROM {table}")
        with pytest.raises(sqlite3.IntegrityError, match="append-only"):
            raw.execute(f"UPDATE {table} SET rowid = rowid")


def test_one_judgement_per_origin_session(ledger):
    bars = make_bars(10)
    run = ledger.start_run("card", NOW, {})
    first = forecast("close_1d_80", bars[-1], 90.0, 110.0)
    assert ledger.add_forecast(run, NOW, "AAA", first, date(2026, 12, 28)) is True
    assert ledger.add_forecast(run, NOW, "AAA", replace(first, lower=1.0), date(2026, 12, 28)) is False
    assert ledger.add_forecast(run, NOW, "BBB", first, date(2026, 12, 28)) is True
    assert ledger.counts()["judgments"] == 2


def test_scoring_waits_for_the_target_bar_then_records_hit_or_miss(ledger):
    bars = make_bars(12)
    origin, nxt = bars[-6], bars[-5]
    run = ledger.start_run("card", NOW, {})
    ledger.add_forecast(
        run, NOW, "AAA", forecast("close_1d_80", origin, nxt.close - 1, nxt.close + 1), nxt.day
    )
    ledger.add_forecast(
        run, NOW, "AAA", forecast("close_1d_95", origin, nxt.close + 1, nxt.close + 2), nxt.day
    )
    ledger.add_forecast(run, NOW, "AAA", forecast("low_1d_90", origin, nxt.low, None), nxt.day)
    ledger.add_forecast(run, NOW, "AAA", forecast("high_1d_90", origin, None, nxt.high - 0.01), nxt.day)
    five_close = bars[-1].close
    ledger.add_forecast(
        run, NOW, "AAA", forecast("close_5d_80", origin, five_close, five_close), bars[-1].day
    )

    # The target session has no bar yet: nothing is scored and nothing counts as waiting.
    assert ledger.score_pending(series(bars[:-5]), NOW) == ScoreResult(0, 0)
    assert ledger.pending_symbols() == ("AAA",)
    assert ledger.score_pending(series(bars[:-1]), NOW).scored == 4  # the 5-session judgement is still open
    assert ledger.score_pending(series(bars), NOW).scored == 1
    assert ledger.score_pending(series(bars), NOW).scored == 0
    assert ledger.pending_symbols() == ()
    stats = {s.kind: (s.n, s.hits) for s in ledger.forward_stats()}
    assert stats == {
        "close_1d_80": (1, 1),
        "close_1d_95": (1, 0),
        "low_1d_90": (1, 1),  # the low touching the bound still holds
        "high_1d_90": (1, 0),
        "close_5d_80": (1, 1),
    }


def test_restated_prices_and_splits_void_a_judgement_instead_of_scoring_it(ledger, tmp_path):
    bars = make_bars(12)
    origin, nxt = bars[-3], bars[-2]
    run = ledger.start_run("card", NOW, {})
    ledger.add_forecast(run, NOW, "AAA", forecast("close_1d_80", origin, 0.0, 1e9), nxt.day)
    restated = [replace(b, close=b.close * 0.9) if b.day == origin.day else b for b in bars]
    assert ledger.score_pending(series(restated), NOW).scored == 1

    ledger.add_forecast(run, NOW, "BBB", forecast("close_1d_80", origin, 0.0, 1e9), nxt.day)
    halved = bars[:-2] + [replace(b, low=b.low / 2, close=b.close / 2) for b in bars[-2:]]
    halved_series = {"BBB": PriceSeries("BBB", tuple(halved), NOW, False, None)}
    assert ledger.score_pending(halved_series, NOW).scored == 1

    assert ledger.forward_stats() == ()  # void rows are not evidence
    rows = (
        sqlite3.connect(tmp_path / "ledger.sqlite")
        .execute("SELECT hit, note FROM outcomes ORDER BY id")
        .fetchall()
    )
    assert [hit for hit, _ in rows] == [None, None]
    assert "different close" in rows[0][1] and "split" in rows[1][1]


def test_rule_prices_are_recorded_but_never_scored(ledger):
    bars = make_bars(10)
    run = ledger.start_run("card", NOW, {})
    assert ledger.add_rule_price(run, NOW, "AAA", "rule_second_buy", 80.0, bars[-3].day, bars[-3].close)
    assert ledger.pending_symbols() == ()
    assert ledger.score_pending(series(bars), NOW) == ScoreResult(0, 0)


def test_replace_cannot_overwrite_a_recorded_judgement(ledger, tmp_path):
    bars = make_bars(10)
    run = ledger.start_run("card", NOW, {})
    ledger.add_forecast(run, NOW, "AAA", forecast("close_1d_80", bars[-2], 1.0, 2.0), bars[-1].day)
    raw = sqlite3.connect(tmp_path / "ledger.sqlite")  # another connection, default settings
    with pytest.raises(sqlite3.DatabaseError, match="append-only"):
        raw.execute("INSERT OR REPLACE INTO judgments SELECT * FROM judgments")
    with pytest.raises(sqlite3.DatabaseError, match="append-only"):
        raw.execute("INSERT OR REPLACE INTO runs SELECT * FROM runs")
    # runs has no integer key of its own: naming an existing rowid with a new run_id must be refused too.
    with pytest.raises(sqlite3.DatabaseError, match="append-only"):
        raw.execute(
            "INSERT OR REPLACE INTO runs (rowid, run_id, created_at, kind, info)"
            " SELECT rowid, 'someone-else', created_at, kind, info FROM runs"
        )
    assert raw.execute("SELECT run_id FROM runs").fetchall() == [(run,)]
    raw.close()  # ends the transaction the refused statements left open on that connection
    assert ledger.recorded("AAA", "close_1d_80", bars[-2].day)["lower"] == 1.0
    for _ in range(50):  # ordinary inserts are not caught by the rowid guard
        ledger.start_run("card", NOW, {})
    assert ledger.counts()["runs"] == 51


def test_a_missing_bar_is_waited_for_and_only_then_voided(ledger, tmp_path):
    bars = make_bars(20)
    origin, target = bars[-9], bars[-8]
    run = ledger.start_run("card", NOW, {})
    ledger.add_forecast(run, NOW, "AAA", forecast("close_1d_80", origin, 0.0, 1e9), target.day)
    without = [b for b in bars if b.day != target.day]
    raw = sqlite3.connect(tmp_path / "ledger.sqlite")

    # The session after the target has a bar and the target has none: a later session is never scored
    # in its place, and nothing is written yet, because the source may still fill the gap.
    for seen in range(1, VOID_AFTER_SESSIONS):
        upto = [b for b in without if b.day <= bars[-8 + seen].day]
        assert ledger.score_pending(series(upto), NOW) == ScoreResult(0, 1)
    assert raw.execute("SELECT COUNT(*) FROM outcomes").fetchone()[0] == 0
    assert ledger.pending_symbols() == ("AAA",)

    # Still missing once VOID_AFTER_SESSIONS sessions have passed: void, for good.
    upto = [b for b in without if b.day <= bars[-8 + VOID_AFTER_SESSIONS].day]
    assert ledger.score_pending(series(upto), NOW) == ScoreResult(1, 0)
    hit, note, day = raw.execute("SELECT hit, note, target_day FROM outcomes").fetchone()
    assert hit is None and "do not line up" in note and day == target.day.isoformat()
    assert ledger.voided() == 1 and ledger.forward_stats() == ()
    assert ledger.score_pending(series(bars), NOW) == ScoreResult(0, 0)  # a void is never rescored


def test_a_bar_that_arrives_late_is_scored_normally(ledger):
    bars = make_bars(20)
    origin, target = bars[-9], bars[-8]
    run = ledger.start_run("card", NOW, {})
    ledger.add_forecast(
        run, NOW, "AAA", forecast("close_1d_80", origin, target.close - 1, target.close + 1), target.day
    )
    late = [b for b in bars[:-5] if b.day != target.day]
    assert ledger.score_pending(series(late), NOW) == ScoreResult(0, 1)
    assert ledger.score_pending(series(bars[:-5]), NOW) == ScoreResult(1, 0)  # the source filled the gap
    assert {s.kind: (s.n, s.hits) for s in ledger.forward_stats()} == {"close_1d_80": (1, 1)}


def test_a_judgement_whose_origin_bar_disappears_is_voided_after_the_wait(ledger):
    bars = make_bars(20)
    origin, target = bars[-9], bars[-8]
    run = ledger.start_run("card", NOW, {})
    ledger.add_forecast(run, NOW, "AAA", forecast("close_1d_80", origin, 0.0, 1e9), target.day)
    gone = [b for b in bars if b.day != origin.day]
    assert ledger.score_pending(series(gone[:-4]), NOW) == ScoreResult(0, 1)
    assert ledger.score_pending(series(gone), NOW) == ScoreResult(1, 0)
    assert ledger.voided() == 1


def test_a_judgement_never_waits_for_ever_but_only_the_source_can_end_it(ledger, tmp_path):
    """A source that stops delivering a symbol must not leave its judgements open for good."""
    bars = make_bars(20)
    origin, target = bars[-9], bars[-8]
    run = ledger.start_run("card", NOW, {})
    for symbol in ("AAA", "BBB", "CCC", "DDD"):
        ledger.add_forecast(run, NOW, symbol, forecast("close_1d_80", origin, 0.0, 1e9), target.day)
    stuck = [b for b in bars if b.day != target.day][:-5]  # a gap at the target, one later bar, then nothing
    short = tuple(b for b in bars if b.day < target.day)  # the source stopped before the target
    assert stuck[-1].day > target.day

    def at(now, failing=True):
        return {
            "AAA": PriceSeries("AAA", tuple(stuck), now, False, None),  # the source answers, gap unfilled
            "BBB": PriceSeries("BBB", short, now, False, None),  # the source answers, nothing new
            # CCC: the download fails and the old cache stands in. Says nothing about the source.
            "CCC": PriceSeries("CCC", short, now - timedelta(days=40), True, "timeout")
            if failing
            else PriceSeries("CCC", tuple(bars), now, False, None),
            # DDD is not in the answer at all
        }

    assert ledger.score_pending(at(NOW), NOW) == ScoreResult(0, 4)  # all overdue by 5 sessions or more
    limit = session_after(target.day, ABANDON_AFTER_SESSIONS)
    before = datetime(limit.year, limit.month, limit.day, 13, 0, tzinfo=UTC)  # that session has not closed
    assert ledger.score_pending(at(before), before) == ScoreResult(0, 4)
    after = datetime(limit.year, limit.month, limit.day, 23, 0, tzinfo=UTC)
    # Only what the source itself answered for is given up. A failed download and a missing answer are not
    # the source's word, however long it has been: a void cannot be taken back.
    assert ledger.score_pending(at(after), after) == ScoreResult(2, 2)
    raw = sqlite3.connect(tmp_path / "ledger.sqlite")
    notes = dict(
        raw.execute("SELECT j.symbol, o.note FROM outcomes o JOIN judgments j ON j.id = o.judgment_id")
    )
    assert "do not line up" in notes["AAA"] and "the source has no bar" in notes["BBB"]
    assert ledger.pending_symbols() == ("CCC", "DDD")
    # Offline, with an old cache or none: nothing is voided either.
    offline = {
        "CCC": PriceSeries("CCC", short, after - timedelta(days=40), True, None),
        "DDD": PriceSeries("DDD", (), None, True, "no cached bars and refresh is off"),
    }
    assert ledger.score_pending(offline, after) == ScoreResult(0, 2)
    # And when the download works again, the judgement is scored as if nothing had happened.
    assert ledger.score_pending(at(after, failing=False), after) == ScoreResult(1, 1)
    assert ledger.voided() == 2 and ledger.forward_stats()[0].n == 1


def test_a_judgement_that_is_only_just_due_is_neither_waiting_nor_voided(ledger):
    bars = make_bars(20)
    run = ledger.start_run("card", NOW, {})
    ledger.add_forecast(run, NOW, "AAA", forecast("close_1d_80", bars[-2], 0.0, 1e9), bars[-1].day)
    late = {"AAA": PriceSeries("AAA", tuple(bars[:-1]), NOW, False, None)}  # the day's bar is not out yet
    assert ledger.score_pending(late, NOW) == ScoreResult(0, 0)
    assert ledger.score_pending({}, NOW) == ScoreResult(0, 0)
    assert ledger.score_pending(series(bars), NOW) == ScoreResult(1, 0)
