from __future__ import annotations

from pathlib import Path

import pytest

from alphaloop_quant import cli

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
