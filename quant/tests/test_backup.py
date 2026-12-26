from __future__ import annotations

import sqlite3
from datetime import UTC, datetime, timedelta

import pytest

from alphaloop_quant.backup import BackupError, backup_ledger, latest
from alphaloop_quant.ledger import Ledger

NOW = datetime(2026, 12, 25, 13, 0, tzinfo=UTC)


@pytest.fixture
def source(tmp_path):
    path = tmp_path / "data" / "ledger.sqlite"
    with Ledger(path) as ledger:
        run = ledger.start_run("card", NOW, {"x": 1})
        ledger.add_snapshot(run, NOW, "holdings", {"cash": 1})
    return path


def test_the_copy_is_a_complete_readable_ledger_that_stays_append_only(source, tmp_path):
    result = backup_ledger(source, tmp_path / "copies", NOW)
    assert result.path.name == "ledger-20261225T130000Z.sqlite" and result.kept == 1 and result.removed == 0
    assert result.rows == {"runs": 1, "judgments": 0, "outcomes": 0, "snapshots": 1}
    copy = sqlite3.connect(result.path)
    assert copy.execute("SELECT kind FROM runs").fetchall() == [("card",)]
    with pytest.raises(sqlite3.DatabaseError, match="append-only"):  # the triggers travel with the copy
        copy.execute("DELETE FROM runs")
    with Ledger(result.path) as reopened:  # and it opens as a ledger
        assert reopened.counts()["snapshots"] == 1
    assert latest(tmp_path / "copies") == (result.path, 1)
    assert latest(tmp_path / "nowhere") == (None, 0)


def test_a_missing_or_broken_ledger_fails_loudly_and_leaves_nothing_behind(source, tmp_path):
    copies = tmp_path / "copies"
    with pytest.raises(BackupError, match="no ledger"):
        backup_ledger(tmp_path / "absent.sqlite", copies, NOW)
    junk = tmp_path / "junk.sqlite"
    junk.write_text("this is not a database", encoding="utf-8")
    with pytest.raises(BackupError):
        backup_ledger(junk, copies, NOW)
    other = tmp_path / "other.sqlite"
    sqlite3.connect(other).executescript("CREATE TABLE t (x); INSERT INTO t VALUES (1);")
    with pytest.raises(BackupError):  # a database, but not a ledger
        backup_ledger(other, copies, NOW)
    assert not copies.exists() or list(copies.iterdir()) == []
    backup_ledger(source, copies, NOW)
    with pytest.raises(BackupError, match="already exists"):  # never written over
        backup_ledger(source, copies, NOW)
    assert [p.name for p in copies.iterdir()] == ["ledger-20261225T130000Z.sqlite"]


def test_old_copies_are_pruned_but_the_first_of_each_month_stays(source, tmp_path):
    copies = tmp_path / "copies"
    start = datetime(2026, 11, 20, 13, 0, tzinfo=UTC)
    for day in range(45):  # 2026-11-20 .. 2027-01-03, one a day
        result = backup_ledger(source, copies, start + timedelta(days=day), keep_recent=5)
    names = sorted(p.name for p in copies.iterdir())
    assert result.kept == len(names) == 5 + 2
    assert names[:2] == ["ledger-20261120T130000Z.sqlite", "ledger-20261201T130000Z.sqlite"]
    assert names[2:] == [f"ledger-202{stamp}T130000Z.sqlite" for stamp in
                         ("61230", "61231", "70101", "70102", "70103")]  # fmt: skip
    (copies / "notes.txt").write_text("not a copy", encoding="utf-8")
    backup_ledger(source, copies, start + timedelta(days=45), keep_recent=5)
    assert (copies / "notes.txt").exists()  # only files this module named are ever removed


def test_a_ledger_that_shrank_is_a_failure_and_nothing_is_pruned(source, tmp_path):
    """The case the copies exist for: the live ledger is lost and an empty one quietly takes its place."""
    copies = tmp_path / "copies"
    start = datetime(2026, 11, 20, 13, 0, tzinfo=UTC)
    for day in range(6):  # the ledger grows by a run a day
        with Ledger(source) as ledger:
            ledger.start_run("card", NOW, {})
        backup_ledger(source, copies, start + timedelta(days=day), keep_recent=3)
    good = sorted(p.name for p in copies.iterdir())
    source.unlink()
    with Ledger(source) as ledger:  # what the next run would do: start an empty ledger
        ledger.start_run("card", NOW, {})
    for day in range(6, 12):  # and every night after that
        with pytest.raises(BackupError, match="少了行") as failure:
            backup_ledger(source, copies, start + timedelta(days=day), keep_recent=3)
        assert "runs 1 < 7" in str(failure.value) or "runs" in str(failure.value)
    names = sorted(p.name for p in copies.iterdir())
    assert set(good) <= set(names) and len(names) == len(good) + 6  # every good copy is still there


def test_the_copy_just_made_is_never_pruned_and_an_unreadable_directory_is_said(source, tmp_path):
    copies = tmp_path / "copies"
    ahead = datetime(2030, 1, 1, 13, 0, tzinfo=UTC)  # the clock ran ahead for a while
    for day in range(4):
        backup_ledger(source, copies, ahead + timedelta(days=day), keep_recent=3)
    first = backup_ledger(source, copies, NOW, keep_recent=3)  # the first of its month: kept anyway
    result = backup_ledger(source, copies, NOW + timedelta(days=1), keep_recent=3)
    assert first.path.exists() and result.path.exists() and result.removed == 0

    import os

    if os.geteuid() != 0:  # root can list any directory
        copies.chmod(0o300)  # writable, not listable
        try:
            with pytest.raises(BackupError, match="备份目录读不了"):
                backup_ledger(source, copies, NOW + timedelta(days=2), keep_recent=3)
        finally:
            copies.chmod(0o700)
        assert (copies / "ledger-20261227T130000Z.sqlite").exists()  # the copy itself was made
