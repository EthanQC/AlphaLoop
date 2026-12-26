from __future__ import annotations

import json
from dataclasses import replace
from datetime import UTC, date, datetime

import pytest
from conftest import make_bars

from alphaloop_quant.card import feishu_payload, render_markdown
from alphaloop_quant.daily import build_card
from alphaloop_quant.holdings import parse_holdings
from alphaloop_quant.ledger import Ledger
from alphaloop_quant.prices import Bar, PriceSeries
from alphaloop_quant.sessions import parse_events

NOW = datetime(2026, 12, 25, 13, 0, tzinfo=UTC)  # 21:00 Beijing on a US holiday; last session 2026-12-24
HOLDINGS = parse_holdings(
    'as_of = 2026-12-23\ncash = 100\nwatchlist = ["WWW"]\n'
    '[[positions]]\nsymbol = "AAA"\nshares = 10\nsector = "甲"\n'
    '[[positions]]\nsymbol = "BBB"\nshares = 5\nsector = "乙"\n'
)


def good(symbol, seed, n=700, end=date(2026, 12, 24)):
    return PriceSeries(symbol, tuple(make_bars(n, seed=seed, end=end)), NOW, False, None)


@pytest.fixture
def ledger(tmp_path):
    with Ledger(tmp_path / "ledger.sqlite") as opened:
        yield opened


def test_card_records_every_number_it_shows_and_reruns_add_nothing(ledger):
    series = {"AAA": good("AAA", 1), "BBB": good("BBB", 2), "WWW": good("WWW", 3)}
    card = build_card(HOLDINGS, series, NOW, None, ledger)
    assert card.next_session == date(2026, 12, 28) and card.expected_bar_day == date(2026, 12, 24)
    assert not card.failures and not card.all_prices_failed
    assert [(line.symbol, line.held, len(line.forecasts)) for line in card.lines] == [
        ("AAA", True, 5), ("BBB", True, 5), ("WWW", False, 5),
    ]  # fmt: skip
    assert card.new_judgments == 3 * 6  # five ranges and one rule price per symbol
    assert ledger.counts() == {"runs": 1, "judgments": 18, "outcomes": 0, "snapshots": 2}

    text = render_markdown(card)
    for expected in (
        "每日一卡",
        "2026-12-28（周一）",
        "12-28 22:30",
        "现金占比",
        "**AAA**",
        "自选",
        "前瞻 N=0",
        "回测",
    ):
        assert expected in text
    assert "没有宏观日历，也没有手写的 events.toml" in text
    for line in card.lines:  # every shown bound is in the rendered card
        assert f"{line.forecasts['close_1d_80'].lower:,.2f}" in text

    again = build_card(HOLDINGS, series, NOW, None, ledger)
    assert again.new_judgments == 0 and ledger.counts()["judgments"] == 18


def test_judgements_are_scored_once_the_next_bar_exists(ledger):
    series = {s: good(s, i) for i, s in enumerate(("AAA", "BBB", "WWW"), 1)}
    build_card(HOLDINGS, series, NOW, None, ledger)
    later = datetime(2026, 12, 28, 22, 0, tzinfo=UTC)  # after the close of 2026-12-28
    grown = {}
    for symbol, entry in series.items():
        last = entry.bars[-1]
        nxt = Bar(date(2026, 12, 28), last.close, last.close * 1.001, last.close * 0.999, last.close, 1.0)
        grown[symbol] = PriceSeries(symbol, (*entry.bars, nxt), later, False, None)
    card = build_card(HOLDINGS, grown, later, None, ledger)
    assert card.newly_scored == 3 * 4  # the four one-session ranges per symbol; the 5-session one is open
    assert {s.kind: (s.n, s.hits) for s in card.forward} == {
        "close_1d_80": (3, 3), "close_1d_95": (3, 3), "low_1d_90": (3, 3), "high_1d_90": (3, 3),
    }  # fmt: skip
    assert "前瞻 N=3" in render_markdown(card)


def test_stale_missing_and_short_series_are_reported_not_hidden(ledger):
    series = {
        "AAA": good("AAA", 1, end=date(2026, 12, 23)),  # one session behind
        "BBB": PriceSeries("BBB", (), None, False, "TimeoutError: timed out"),
        "WWW": good("WWW", 3, n=120),  # listed recently
    }
    card = build_card(HOLDINGS, series, NOW, None, ledger)
    assert [s for s, _ in card.failures] == ["AAA", "BBB"]
    assert card.alert and not card.all_prices_failed
    assert all(not line.forecasts for line in card.lines)
    assert {c.key: c.status for c in card.report.checks}["min_cash_ratio"] == "unknown"
    text = render_markdown(card)
    assert "行情停在 2026-12-23" in text and "TimeoutError" in text and "不足 250 个交易日" in text
    assert "行情：1/3" in text
    assert feishu_payload(card)["card"]["header"]["template"] == "red"


def test_total_price_failure_is_loud(ledger):
    series = {s: PriceSeries(s, (), None, False, "boom") for s in ("AAA", "BBB", "WWW")}
    card = build_card(HOLDINGS, series, NOW, None, ledger)
    assert card.all_prices_failed and card.new_judgments == 0
    assert "不是安静日" in render_markdown(card)


def test_events_in_the_window_and_old_holdings_show_up(ledger):
    events = parse_events(
        '[[events]]\ndate = 2026-12-30\ntime_et = "14:00"\ntitle = "FOMC 纪要"\nkind = "macro"\n'
        '[[events]]\ndate = 2027-02-01\ntitle = "太远的事"\n'
    )
    old = parse_holdings(
        'as_of = 2026-12-10\ncash = 100\n[[positions]]\nsymbol = "AAA"\nshares = 1\nsector = "甲"\n'
    )
    card = build_card(old, {"AAA": good("AAA", 1)}, NOW, events, ledger)
    text = render_markdown(card)
    assert "北京时间 12-31 03:00　FOMC 纪要" in text and "太远的事" not in text
    assert card.holdings_stale and "可能已过期" in text and card.alert


def test_feishu_payload_is_a_serialisable_interactive_card(ledger):
    card = build_card(
        HOLDINGS, {s: good(s, i) for i, s in enumerate(("AAA", "BBB", "WWW"), 1)}, NOW, (), ledger
    )
    payload = feishu_payload(card)
    assert payload["msg_type"] == "interactive"
    assert payload["card"]["header"]["title"]["content"].startswith("AlphaLoop 每日一卡 · 2026-12-25 21:00")
    blocks = [e["content"] for e in payload["card"]["elements"] if e["tag"] == "markdown"]
    assert any("**AAA**" in b for b in blocks) and any("纪律检查" in b for b in blocks)
    assert (
        len(json.dumps(payload, ensure_ascii=False).encode()) < 25_000
    )  # Feishu limits a card to about 30 KB


def test_a_rerun_after_the_source_restates_a_bar_shows_what_the_ledger_holds(ledger):
    series = {"AAA": good("AAA", 1), "BBB": good("BBB", 2), "WWW": good("WWW", 3)}
    first = build_card(HOLDINGS, series, NOW, None, ledger)
    bars = series["AAA"].bars
    moved = (*bars[:-1], replace(bars[-1], close=bars[-1].close * 1.01))
    again = build_card(
        HOLDINGS, {**series, "AAA": PriceSeries("AAA", moved, NOW, False, None)}, NOW, None, ledger
    )
    assert again.new_judgments == 0
    before, after = first.lines[0], again.lines[0]
    assert after.symbol == "AAA" and "沿用首次记入台账" in after.note
    for kind, forecast in before.forecasts.items():
        assert (after.forecasts[kind].lower, after.forecasts[kind].upper) == (forecast.lower, forecast.upper)
    assert after.rule_price == before.rule_price
    assert again.lines[1].note is None  # an identical rerun is not flagged
    assert "沿用首次记入台账" in render_markdown(again)


def test_no_new_range_once_the_target_session_has_opened(ledger):
    series = {"AAA": good("AAA", 1), "BBB": good("BBB", 2), "WWW": good("WWW", 3)}
    opened = datetime(2026, 12, 28, 15, 0, tzinfo=UTC)  # 10:00 New York on the session after the last bar
    card = build_card(HOLDINGS, series, opened, None, ledger)
    assert all(not line.forecasts and "开盘后不再出新区间" in line.note for line in card.lines)
    assert ledger.counts()["judgments"] == 3  # the rule prices only


def test_ranges_recorded_before_the_open_are_still_shown_after_it(ledger):
    series = {"AAA": good("AAA", 1), "BBB": good("BBB", 2), "WWW": good("WWW", 3)}
    first = build_card(HOLDINGS, series, NOW, None, ledger)
    later = build_card(HOLDINGS, series, datetime(2026, 12, 28, 15, 0, tzinfo=UTC), None, ledger)
    assert later.new_judgments == 0 and later.lines[0].note is None
    assert later.lines[0].forecasts["close_1d_80"].lower == first.lines[0].forecasts["close_1d_80"].lower


def test_the_event_section_says_what_is_missing(ledger):
    series = {"AAA": good("AAA", 1), "BBB": good("BBB", 2), "WWW": good("WWW", 3)}
    card = build_card(HOLDINGS, series, NOW, None, ledger, "❌ 宏观日历没取到（timeout）")
    assert "宏观日历没取到" in render_markdown(card)


def test_a_failed_refresh_served_from_a_current_cache_is_said_on_the_card(ledger):
    cached = PriceSeries("AAA", good("AAA", 1).bars, NOW, True, "URLError: timed out")
    card = build_card(
        HOLDINGS, {"AAA": cached, "BBB": good("BBB", 2), "WWW": good("WWW", 3)}, NOW, None, ledger
    )
    assert card.refresh_failed == (("AAA", "URLError: timed out"),) and not card.failures
    assert len(card.lines[0].forecasts) == 5
    assert "AAA：这次刷新失败（URLError: timed out），用的是缓存" in render_markdown(card)


def test_judgements_waiting_for_a_missing_bar_and_the_backup_are_said_on_the_card(ledger):
    series = {s: good(s, i) for i, s in enumerate(("AAA", "BBB", "WWW"), 1)}
    build_card(HOLDINGS, series, NOW, None, ledger)
    later = datetime(2026, 12, 29, 22, 0, tzinfo=UTC)  # after the close of 2026-12-29
    grown = {}
    for symbol, entry in series.items():
        last = entry.bars[-1]
        extra = [
            Bar(day, last.close, last.close * 1.001, last.close * 0.999, last.close, 1.0)
            for day in (date(2026, 12, 28), date(2026, 12, 29))
        ]
        if symbol == "AAA":
            extra = extra[1:]  # the source has no bar for AAA on 2026-12-28
        grown[symbol] = PriceSeries(symbol, (*entry.bars, *extra), later, False, None)
    card = build_card(HOLDINGS, grown, later, None, ledger)
    assert card.newly_scored == 2 * 4 and card.waiting == 4 and card.voided == 0
    text = render_markdown(card)
    assert "有 4 条判断的目标日已过" in text and "又出了 5 根日线还对不上" in text
    assert "过了 20 个交易日、行情源当天答复正常却仍然没有这一天，才作废" in text
    assert "台账备份" not in text  # build_card makes no copy; the command line adds the result

    done = replace(card, backup_note="已存 ledger-20261229T220000Z.sqlite（目录里共 3 份）")
    assert "台账备份：已存 ledger-20261229T220000Z.sqlite" in render_markdown(done)
    failed = replace(card, backup_note="OSError: disk full", backup_failed=True)
    assert "❌ 台账备份失败：OSError: disk full" in render_markdown(failed)
    assert failed.alert and feishu_payload(failed)["card"]["header"]["template"] == "red"
