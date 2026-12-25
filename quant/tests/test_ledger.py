from __future__ import annotations

import sqlite3
from dataclasses import replace
from datetime import UTC, date, datetime

import pytest
from conftest import make_bars

from alphaloop_quant.ledger import Ledger
from alphaloop_quant.prices import PriceSeries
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

    assert ledger.score_pending(series(bars[:-5]), NOW) == 0  # the target session has no bar yet
    assert ledger.pending_symbols() == ("AAA",)
    assert ledger.score_pending(series(bars[:-1]), NOW) == 4  # the 5-session judgement is still open
    assert ledger.score_pending(series(bars), NOW) == 1
    assert ledger.score_pending(series(bars), NOW) == 0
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
    assert ledger.score_pending(series(restated), NOW) == 1

    ledger.add_forecast(run, NOW, "BBB", forecast("close_1d_80", origin, 0.0, 1e9), nxt.day)
    halved = bars[:-2] + [replace(b, low=b.low / 2, close=b.close / 2) for b in bars[-2:]]
    assert ledger.score_pending({"BBB": PriceSeries("BBB", tuple(halved), NOW, False, None)}, NOW) == 1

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
    assert ledger.score_pending(series(bars), NOW) == 0


def test_replace_cannot_overwrite_a_recorded_judgement(ledger, tmp_path):
    bars = make_bars(10)
    run = ledger.start_run("card", NOW, {})
    ledger.add_forecast(run, NOW, "AAA", forecast("close_1d_80", bars[-2], 1.0, 2.0), bars[-1].day)
    raw = sqlite3.connect(tmp_path / "ledger.sqlite")  # another connection, default settings
    with pytest.raises(sqlite3.DatabaseError, match="append-only"):
        raw.execute("INSERT OR REPLACE INTO judgments SELECT * FROM judgments")
    with pytest.raises(sqlite3.DatabaseError, match="append-only"):
        raw.execute("INSERT OR REPLACE INTO runs SELECT * FROM runs")
    assert ledger.recorded("AAA", "close_1d_80", bars[-2].day)["lower"] == 1.0


def test_a_missing_bar_voids_the_judgement_instead_of_scoring_a_later_session(ledger, tmp_path):
    bars = make_bars(10)
    run = ledger.start_run("card", NOW, {})
    ledger.add_forecast(run, NOW, "AAA", forecast("close_1d_80", bars[-3], 0.0, 1e9), bars[-2].day)
    assert ledger.score_pending(series([*bars[:-2], bars[-1]]), NOW) == 1  # the target bar is absent
    raw = sqlite3.connect(tmp_path / "ledger.sqlite")
    hit, note = raw.execute("SELECT hit, note FROM outcomes").fetchone()
    assert hit is None and "do not line up" in note
    assert ledger.voided() == 1
    assert ledger.forward_stats() == ()
