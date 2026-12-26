"""Copies of the judgement ledger.

The ledger is the only record of what was shown to the owner, and it is append-only: a damaged file, a
mistaken command or a bad release cannot be repaired from anything else. Each copy is made with SQLite's
online backup, checked (integrity, row counts) and only then given its final name. A ledger can only
grow, so one that holds fewer rows than an earlier copy has been lost or swapped: that is reported as a
failure and nothing is pruned until someone has looked. Copies sit in
paths.backup_dir(): on the same disk as the ledger unless ALPHALOOP_BACKUP_DIR points somewhere else, so by
default they do not survive the loss of that disk.
"""

from __future__ import annotations

import contextlib
import os
import re
import sqlite3
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path

KEEP_RECENT = 14  # newest copies always kept; of the older ones, the first of each month stays
_TABLES = ("runs", "judgments", "outcomes", "snapshots")
_NAME = re.compile(r"^ledger-(\d{6})\d{2}T\d{6}Z\.sqlite$")


class BackupError(RuntimeError):
    """The copy could not be made or failed its check (no file with a final name is left behind), or it
    was made and something around it is wrong: the ledger shrank, or the directory cannot be read."""


@dataclass(frozen=True)
class BackupResult:
    path: Path
    rows: dict[str, int]
    kept: int  # copies in the directory after this one was added and old ones were pruned
    removed: int


def _counts(db: sqlite3.Connection) -> dict[str, int]:
    return {table: db.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0] for table in _TABLES}


def backup_ledger(
    source: Path, target_dir: Path, now: datetime, keep_recent: int = KEEP_RECENT
) -> BackupResult:
    """Copy the ledger at `source` into `target_dir` and prune old copies. Raises BackupError."""
    stamp = now.astimezone(UTC)
    final = target_dir / f"ledger-{stamp:%Y%m%dT%H%M%SZ}.sqlite"
    tmp = final.with_suffix(f".{os.getpid()}.tmp")
    try:
        if not source.is_file():
            raise BackupError(f"there is no ledger at {source}")
        target_dir.mkdir(parents=True, exist_ok=True)
        if final.exists():
            raise BackupError(f"{final.name} already exists")
        src = sqlite3.connect(f"{source.resolve().as_uri()}?mode=ro", uri=True)
        try:
            dst = sqlite3.connect(tmp)
            try:
                before = _counts(src)
                src.backup(dst)
                verdict = dst.execute("PRAGMA integrity_check").fetchone()[0]
                if verdict != "ok":
                    raise BackupError(f"the copy failed its integrity check: {verdict}")
                rows = _counts(dst)
                # The ledger only grows, so a copy made after the count cannot hold fewer rows than it.
                behind = {t: (rows[t], before[t]) for t in _TABLES if rows[t] < before[t]}
                if behind:
                    raise BackupError(f"the copy has fewer rows than the ledger had: {behind}")
            finally:
                dst.close()
        finally:
            src.close()
        tmp.replace(final)
    except (OSError, sqlite3.Error) as exc:
        _discard(tmp)
        raise BackupError(f"{type(exc).__name__}: {exc}") from exc
    except BackupError:
        _discard(tmp)
        raise
    try:
        earlier = [path for path in _copies(target_dir) if path != final]
        for path in reversed(earlier):
            held = _counts_of(path)
            shrunk = [f"{t} {rows[t]} < {held[t]}" for t in _TABLES if held and rows[t] < held[t]]
            if shrunk:
                # Shown on the card, so in the card's language: the owner has to act on this one.
                raise BackupError(
                    f"台账比备份 {path.name} 少了行（{'，'.join(shrunk)}），可能丢过或被换过。"
                    f"这次的副本 {final.name} 已写入，旧备份一份没删。查清原因之后，"
                    "要么用行数多的那份恢复台账，要么把行数更多的备份移出备份目录，这条才会消失"
                )
        removed = _prune(target_dir, keep_recent, final)
        return BackupResult(final, rows, len(_copies(target_dir)), removed)
    except OSError as exc:
        raise BackupError(
            f"副本 {final.name} 已写入，但备份目录读不了（{type(exc).__name__}: {exc}），没法清理和核对"
        ) from exc


def _counts_of(path: Path) -> dict[str, int] | None:
    """Row counts of a finished copy; None when it cannot be read (it was checked when it was written)."""
    try:
        db = sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro", uri=True)
        try:
            return _counts(db)
        finally:
            db.close()
    except (OSError, sqlite3.Error):
        return None


def _discard(path: Path) -> None:
    # When the directory itself could not be made this fails too; the error being reported is the one
    # that matters.
    with contextlib.suppress(OSError):
        path.unlink(missing_ok=True)


def _copies(target_dir: Path) -> list[Path]:
    """Finished copies, oldest first (the name is the UTC time, so name order is time order)."""
    return sorted(p for p in target_dir.iterdir() if _NAME.match(p.name))


def _prune(target_dir: Path, keep_recent: int, newest: Path) -> int:
    copies = _copies(target_dir)
    older = copies[:-keep_recent] if keep_recent > 0 else copies
    months: set[str] = set()
    removed = 0
    for path in older:
        month = _NAME.match(path.name).group(1)
        if month not in months:
            months.add(month)  # the first copy of a month is kept for good
            continue
        if path == newest:
            continue  # the copy just made stays, even when copies with later names exist (a wrong clock)
        try:
            path.unlink()
            removed += 1
        except OSError:
            pass  # a copy that cannot be removed is not a failed backup
    return removed


def latest(target_dir: Path) -> tuple[Path | None, int]:
    """The newest finished copy and how many there are."""
    try:
        copies = _copies(target_dir)
    except OSError:
        return None, 0
    return (copies[-1] if copies else None), len(copies)
