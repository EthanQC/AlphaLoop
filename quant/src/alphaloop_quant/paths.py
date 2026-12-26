"""Where private inputs and runtime data live. Both are outside the repository by default."""

from __future__ import annotations

import os
from pathlib import Path


def _dir(env: str, default: Path) -> Path:
    raw = os.environ.get(env)
    return Path(raw).expanduser() if raw else default


def config_dir() -> Path:
    """Hand-edited inputs: holdings.toml, events.toml."""
    return _dir("ALPHALOOP_CONFIG_DIR", Path.home() / ".config" / "alphaloop")


def data_dir() -> Path:
    """Runtime data: the SQLite ledger, the price cache, rendered cards."""
    return _dir("ALPHALOOP_DATA_DIR", Path.home() / ".local" / "share" / "alphaloop")


def backup_dir() -> Path:
    """Copies of the ledger. On the same disk as the ledger unless ALPHALOOP_BACKUP_DIR points elsewhere."""
    return _dir("ALPHALOOP_BACKUP_DIR", data_dir() / "backups")


def package_root() -> Path:
    """The quant/ directory (holds .env, which git ignores)."""
    return Path(__file__).resolve().parents[2]
