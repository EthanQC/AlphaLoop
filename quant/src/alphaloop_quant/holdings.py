"""The hand-written holdings file: positions, cash, watchlist and the owner's own rule thresholds.

The file lives outside the repository (see paths.config_dir). It is the only source of holdings until a
read-only broker adapter exists, so every number in it carries the date it was read from the broker app.
"""

from __future__ import annotations

import re
import tomllib
from dataclasses import dataclass, field
from datetime import date, datetime
from pathlib import Path

_SYMBOL = re.compile(r"^[A-Z][A-Z0-9.\-]{0,9}$")


class HoldingsError(ValueError):
    """The holdings file is missing, malformed or inconsistent."""


@dataclass(frozen=True)
class Position:
    symbol: str
    shares: float
    sector: str
    etf: bool = False


@dataclass(frozen=True)
class Rules:
    """The owner's written rules. Defaults are the three thresholds in knowledge/notes (粗略流程.md)."""

    min_cash_ratio: float = 0.30
    max_sectors: int = 5
    max_names_per_sector: int = 2
    max_single_name_ratio: float | None = None  # not a written rule: only checked when the owner sets it


@dataclass(frozen=True)
class Holdings:
    as_of: date
    cash: float
    positions: tuple[Position, ...]
    watchlist: tuple[str, ...]
    rules: Rules = field(default_factory=Rules)
    lookthrough: dict[str, dict[str, float]] = field(default_factory=dict)

    def held_symbols(self) -> tuple[str, ...]:
        return tuple(p.symbol for p in self.positions)

    def all_symbols(self) -> tuple[str, ...]:
        """Held symbols first, then watchlist symbols that are not held."""
        seen = dict.fromkeys(self.held_symbols())
        seen.update(dict.fromkeys(self.watchlist))
        return tuple(seen)


def _symbol(raw: object, where: str) -> str:
    if not isinstance(raw, str):
        raise HoldingsError(f"{where}: symbol must be a string, got {raw!r}")
    sym = raw.strip().upper()
    if not _SYMBOL.match(sym):
        raise HoldingsError(f"{where}: {raw!r} is not a valid ticker symbol")
    return sym


def _number(raw: object, where: str, *, minimum: float, strict: bool = False) -> float:
    if isinstance(raw, bool) or not isinstance(raw, int | float):
        raise HoldingsError(f"{where}: expected a number, got {raw!r}")
    value = float(raw)
    if value != value or value in (float("inf"), float("-inf")):
        raise HoldingsError(f"{where}: {raw!r} is not a finite number")
    if value < minimum or (strict and value == minimum):
        bound = "greater than" if strict else "at least"
        raise HoldingsError(f"{where}: must be {bound} {minimum:g}, got {value:g}")
    return value


def _rules(raw: object) -> Rules:
    if raw is None:
        return Rules()
    if not isinstance(raw, dict):
        raise HoldingsError("[rules] must be a table")
    known = {"min_cash_ratio", "max_sectors", "max_names_per_sector", "max_single_name_ratio"}
    unknown = set(raw) - known
    if unknown:
        raise HoldingsError(f"[rules]: unknown keys {sorted(unknown)}")
    defaults = Rules()
    cash_ratio = _number(
        raw.get("min_cash_ratio", defaults.min_cash_ratio), "rules.min_cash_ratio", minimum=0
    )
    if cash_ratio >= 1:
        raise HoldingsError("rules.min_cash_ratio is a fraction below 1 (0.30 means 30%)")
    single = raw.get("max_single_name_ratio")
    if single is not None:
        single = _number(single, "rules.max_single_name_ratio", minimum=0, strict=True)
        if single > 1:
            raise HoldingsError("rules.max_single_name_ratio is a fraction of at most 1")
    counts = {}
    for key in ("max_sectors", "max_names_per_sector"):
        value = raw.get(key, getattr(defaults, key))
        if isinstance(value, bool) or not isinstance(value, int) or value < 1:
            raise HoldingsError(f"rules.{key} must be a positive whole number, got {value!r}")
        counts[key] = value
    return Rules(cash_ratio, counts["max_sectors"], counts["max_names_per_sector"], single)


def _lookthrough(raw: object) -> dict[str, dict[str, float]]:
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise HoldingsError("[lookthrough] must be a table of ETF tables")
    result: dict[str, dict[str, float]] = {}
    for etf_raw, weights_raw in raw.items():
        etf = _symbol(etf_raw, "lookthrough")
        if not isinstance(weights_raw, dict):
            raise HoldingsError(f"[lookthrough.{etf}] must be a table of symbol = weight")
        weights = {
            _symbol(k, f"lookthrough.{etf}"): _number(v, f"lookthrough.{etf}.{k}", minimum=0, strict=True)
            for k, v in weights_raw.items()
        }
        if sum(weights.values()) > 1.0 + 1e-9:
            raise HoldingsError(
                f"[lookthrough.{etf}]: weights are fractions and may not add up to more than 1"
            )
        result[etf] = weights
    return result


_TOP_LEVEL = frozenset({"as_of", "cash", "watchlist", "positions", "rules", "lookthrough"})


def parse_holdings(text: str) -> Holdings:
    try:
        doc = tomllib.loads(text)
    except tomllib.TOMLDecodeError as exc:
        raise HoldingsError(f"not valid TOML: {exc}") from exc

    unknown = sorted(set(doc) - _TOP_LEVEL)
    if unknown:
        raise HoldingsError(
            f"unknown top-level entries: {', '.join(unknown)} (allowed: {', '.join(sorted(_TOP_LEVEL))})"
        )
    as_of = doc.get("as_of")
    if isinstance(as_of, datetime) or not isinstance(as_of, date):
        raise HoldingsError("as_of is required and must be a date such as 2026-12-24 (no quotes)")
    cash = _number(doc.get("cash"), "cash", minimum=0)

    raw_positions = doc.get("positions", [])
    if not isinstance(raw_positions, list):
        raise HoldingsError("positions must be written as [[positions]] entries")
    positions: list[Position] = []
    for i, raw in enumerate(raw_positions, 1):
        where = f"positions #{i}"
        if not isinstance(raw, dict):
            raise HoldingsError(f"{where}: must be a table")
        unknown = set(raw) - {"symbol", "shares", "sector", "etf"}
        if unknown:
            raise HoldingsError(f"{where}: unknown keys {sorted(unknown)}")
        symbol = _symbol(raw.get("symbol"), where)
        shares = _number(raw.get("shares"), f"{where} ({symbol}) shares", minimum=0, strict=True)
        etf = raw.get("etf", False)
        if not isinstance(etf, bool):
            raise HoldingsError(f"{where} ({symbol}): etf must be true or false")
        sector = raw.get("sector", "")
        if not isinstance(sector, str) or (not sector.strip() and not etf):
            raise HoldingsError(
                f'{where} ({symbol}): sector is required for a stock (free text, e.g. "半导体")'
            )
        positions.append(Position(symbol, shares, sector.strip(), etf))
    symbols = [p.symbol for p in positions]
    duplicates = sorted({s for s in symbols if symbols.count(s) > 1})
    if duplicates:
        raise HoldingsError(f"positions: {duplicates} listed more than once; merge them into one entry")

    raw_watch = doc.get("watchlist", [])
    if not isinstance(raw_watch, list):
        raise HoldingsError("watchlist must be a list of symbols")
    watchlist = tuple(dict.fromkeys(_symbol(s, "watchlist") for s in raw_watch))

    return Holdings(
        as_of=as_of,
        cash=cash,
        positions=tuple(positions),
        watchlist=watchlist,
        rules=_rules(doc.get("rules")),
        lookthrough=_lookthrough(doc.get("lookthrough")),
    )


def load_holdings(path: Path) -> Holdings:
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError as exc:
        raise HoldingsError(
            f"{path} does not exist. Copy quant/examples/holdings.example.toml there and fill it in."
        ) from exc
    try:
        return parse_holdings(text)
    except HoldingsError as exc:
        raise HoldingsError(f"{path}: {exc}") from exc
