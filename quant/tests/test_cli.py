from __future__ import annotations

from pathlib import Path

import pytest

from alphaloop_quant import cli, earnings, macro

EXAMPLE = Path(__file__).resolve().parents[1] / "examples" / "holdings.example.toml"


@pytest.fixture
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("ALPHALOOP_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("ALPHALOOP_CONFIG_DIR", str(tmp_path / "config"))
    monkeypatch.delenv("FEISHU_WEBHOOK_URL", raising=False)
    monkeypatch.setattr(cli, "package_root", lambda: tmp_path)  # never read the real quant/.env
    return tmp_path


def test_env_file_fills_gaps_but_never_overrides(tmp_path, monkeypatch):
    monkeypatch.setenv("ALREADY", "kept")
    monkeypatch.delenv("FRESH", raising=False)
    monkeypatch.delenv("EMPTY", raising=False)
    env = tmp_path / ".env"
    env.write_text(
        '# comment\nALREADY=replaced\nFRESH="quoted value"\nEMPTY=\nnot a pair\n', encoding="utf-8"
    )
    cli.load_env_file(env)
    cli.load_env_file(tmp_path / "missing.env")
    import os

    assert (
        os.environ["ALREADY"] == "kept"
        and os.environ["FRESH"] == "quoted value"
        and "EMPTY" not in os.environ
    )


def test_card_without_any_prices_still_writes_a_loud_card_and_exits_2(home, capsys):
    status = cli.main(["card", "--holdings", str(EXAMPLE), "--offline", "--no-send"])
    assert status == cli.EXIT_NO_DATA
    out = capsys.readouterr()
    assert "不是安静日" in out.out and "push: skipped" in out.err
    saved = list((home / "data" / "cards").glob("*.md"))
    assert len(saved) == 1 and "不是安静日" in saved[0].read_text(encoding="utf-8")
    assert (home / "data" / "ledger.sqlite").exists()
    # Every card run copies the ledger and says so, on the card and in the log.
    copies = list((home / "data" / "backups").glob("ledger-*.sqlite"))
    assert len(copies) == 1 and f"台账备份：已存 {copies[0].name}" in out.out
    assert f"backup: {copies[0]}" in out.err


def test_a_failed_backup_is_on_the_card_and_in_the_exit_status(home, capsys, monkeypatch, tmp_path):
    blocked = tmp_path / "blocked"
    blocked.write_text("a file where the backup directory should be", encoding="utf-8")
    monkeypatch.setenv("ALPHALOOP_BACKUP_DIR", str(blocked))
    status = cli.main(["card", "--holdings", str(EXAMPLE), "--offline", "--no-send"])
    out = capsys.readouterr()
    assert "❌ 台账备份失败" in out.out and "backup: FAILED" in out.err
    assert status == cli.EXIT_NO_DATA  # no prices is still the first thing wrong with this run


def test_backup_command_and_ledger_summary(home, capsys):
    assert cli.main(["backup"]) == cli.EXIT_BACKUP_FAILED  # nothing to copy yet
    assert "no ledger" in capsys.readouterr().err
    assert cli.main(["ledger"]) == cli.EXIT_OK  # creates the empty ledger
    assert "backups: 0 in" in capsys.readouterr().out
    assert cli.main(["backup"]) == cli.EXIT_OK
    assert "1 kept, 0 removed" in capsys.readouterr().out
    assert cli.main(["ledger"]) == cli.EXIT_OK
    assert (
        "backups: 1 in" in capsys.readouterr().out and len(list((home / "data" / "backups").iterdir())) == 1
    )


def test_missing_holdings_file_is_a_config_error(home, capsys):
    assert cli.main(["card", "--offline", "--no-send"]) == cli.EXIT_CONFIG
    assert "holdings.example.toml" in capsys.readouterr().err


def test_ledger_and_score_commands_work_on_an_empty_ledger(home, capsys):
    assert cli.main(["ledger"]) == cli.EXIT_OK
    assert cli.main(["score", "--offline"]) == cli.EXIT_OK
    out = capsys.readouterr().out
    assert "no scored judgements yet" in out and "scored 0 judgement(s)" in out


def test_env_file_comments_and_quotes(tmp_path, monkeypatch):
    import os

    from alphaloop_quant.cli import load_env_file

    for key in ("AL_T_A", "AL_T_B", "AL_T_C", "AL_T_D"):
        monkeypatch.delenv(key, raising=False)
    path = tmp_path / ".env"
    path.write_text(
        'AL_T_A="x y" # note\nAL_T_B= # nothing set\nAL_T_C=plain # note\nAL_T_D=a#b\n', encoding="utf-8"
    )
    load_env_file(path)
    assert os.environ.get("AL_T_A") == "x y" and "AL_T_B" not in os.environ
    assert os.environ.get("AL_T_C") == "plain" and os.environ.get("AL_T_D") == "a#b"
    for key in ("AL_T_A", "AL_T_C", "AL_T_D"):
        monkeypatch.delenv(key, raising=False)


def test_card_puts_both_calendars_on_the_card_and_keeps_them_apart(home, capsys, monkeypatch):
    from datetime import UTC, datetime

    from alphaloop_quant.ledger import Ledger
    from alphaloop_quant.sessions import next_open_session

    day = next_open_session(datetime.now(UTC))
    monkeypatch.setattr(cli, "_load", lambda symbols, now, offline: {})  # no price source in tests
    monkeypatch.setattr(macro, "fetch_us_calendar", lambda now: [])
    found = {"MSFT": earnings.EarningsDate("MSFT", day, "盘后"), "KO": earnings.EarningsDate("KO", day, None)}
    monkeypatch.setattr(earnings, "fetch_screen", lambda now: found)
    assert cli.main(["card", "--holdings", str(EXAMPLE), "--no-send"]) == cli.EXIT_NO_DATA
    out = capsys.readouterr().out
    assert f"美东 {day:%m-%d}　MSFT 财报（盘后；来源 TradingView 选股器" in out
    assert "KO 财报（盘前盘后未知" in out and "（MSFT）" not in out
    # JNJ and XOM are stocks the source did not answer for; SPY is marked as a fund and is not listed.
    assert "5 个标的里 2 个查到了未来 200 天内的财报日；查不到的：JNJ、XOM（" in out
    assert "另有 1 个标成了基金或只有你手写的财报日，不算缺" in out
    with Ledger(home / "data" / "ledger.sqlite") as ledger:
        assert ledger.counts()["snapshots"] == 4  # both calendars, holdings, discipline

    def down(now):
        raise earnings.EarningsSourceError("TimeoutError: timed out")

    monkeypatch.setattr(earnings, "fetch_screen", down)
    monkeypatch.setattr(
        macro, "fetch_us_calendar", lambda now: (_ for _ in ()).throw(macro.MacroSourceError("x"))
    )
    assert cli.main(["card", "--holdings", str(EXAMPLE), "--no-send"]) == cli.EXIT_NO_DATA
    out = capsys.readouterr().out
    assert "❌ 财报日历没取到（TimeoutError: timed out）" in out and "❌ 宏观日历没取到（x）" in out
    assert "MSFT 财报" not in out

    # Something nobody foresaw inside a calendar or the backup: the card still goes out and says what.
    monkeypatch.setattr(macro, "fetch_us_calendar", lambda now: 1 / 0)
    monkeypatch.setattr(earnings, "match", lambda *a: [][0])
    monkeypatch.setattr(earnings, "fetch_screen", lambda now: found)
    monkeypatch.setattr(cli.backup, "backup_ledger", lambda *a: (_ for _ in ()).throw(PermissionError("no")))
    before = len(list((home / "data" / "cards").glob("*.md")))
    assert cli.main(["card", "--holdings", str(EXAMPLE), "--no-send"]) == cli.EXIT_NO_DATA
    out = capsys.readouterr()
    assert "宏观日历没取到（ZeroDivisionError: division by zero）" in out.out
    assert "财报日历没取到（IndexError: list index out of range）" in out.out
    assert (
        "❌ 台账备份失败：PermissionError: no" in out.out and "backup: FAILED, PermissionError: no" in out.err
    )
    assert len(list((home / "data" / "cards").glob("*.md"))) >= before  # saved (same minute: same file)
