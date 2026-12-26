"""The owner's own position rules, checked against the holdings file and the latest closes.

Evidence level of everything here: rule. Nothing is estimated; a check that lacks a price is "unknown",
never "pass".
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass

from .holdings import Holdings

PASS, BREACH, UNKNOWN, INFO = "pass", "breach", "unknown", "info"


@dataclass(frozen=True)
class Check:
    key: str
    status: str  # PASS | BREACH | UNKNOWN | INFO
    title: str
    detail: str


@dataclass(frozen=True)
class Exposure:
    symbol: str
    ratio: float  # share of total assets, direct holding plus look-through
    via_etf: float  # the look-through part of `ratio`


@dataclass(frozen=True)
class DisciplineReport:
    total_assets: float | None
    cash_ratio: float | None
    checks: tuple[Check, ...]
    exposures: tuple[Exposure, ...]  # largest first; empty when a price is missing


def _pct(value: float) -> str:
    return f"{value * 100:.1f}%"


# Ratios are sums and quotients of floats: a holding that is exactly at a limit can compute a hair to
# either side of it. Anything closer than this counts as at the limit.
_AT_LIMIT = 1e-9


_MAX_DIGITS = 9


def _limit_digits(limit: float) -> int:
    """Decimals a limit needs to be printed as it was written (30% -> 1, 33.33% -> 2), at least one."""
    for digits in range(1, _MAX_DIGITS):
        if abs(round(limit * 100, digits) - limit * 100) < 1e-9:
            return digits
    return _MAX_DIGITS


def _pct_limit(limit: float) -> str:
    return f"{limit * 100:.{_limit_digits(limit)}f}%"


def _digits_against(value: float, limit: float) -> int:
    """Decimals for a ratio shown next to the limit it is judged by: never fewer than the limit's, and as
    many more as it takes to look different from it unless it is at the limit.

    29.98% against a 30% floor is a breach; printed with one decimal it would read "30.0%".
    """
    first = _limit_digits(limit)
    if abs(value - limit) <= _AT_LIMIT:
        return first
    for digits in range(first, _MAX_DIGITS):
        if f"{value * 100:.{digits}f}" != f"{limit * 100:.{digits}f}":
            return digits
    return _MAX_DIGITS


def _pct_against(value: float, limit: float) -> str:
    if abs(value - limit) <= _AT_LIMIT:
        return _pct_limit(limit)  # at the limit: printed as the limit, not as float noise beside it
    return f"{value * 100:.{_digits_against(value, limit)}f}%"


def check_discipline(holdings: Holdings, closes: Mapping[str, float]) -> DisciplineReport:
    rules = holdings.rules
    stocks = [p for p in holdings.positions if not p.etf]

    # Sector rules need no prices.
    sectors: dict[str, list[str]] = {}
    for p in stocks:
        sectors.setdefault(p.sector, []).append(p.symbol)
    sector_count = len(sectors)
    crowded = {s: names for s, names in sectors.items() if len(names) > rules.max_names_per_sector}
    if not holdings.positions and holdings.cash <= 0:
        # A file with neither cash nor positions is a placeholder. "0 sectors" would pass both rules and
        # read as "the account complies", which nobody has checked.
        why = "持仓文件里没有现金也没有持仓，无从检查"
        sector_checks = [
            Check("max_sectors", UNKNOWN, f"板块数无法检查（规则：不超过 {rules.max_sectors} 个）", why),
            Check(
                "max_names_per_sector",
                UNKNOWN,
                f"每个板块的个股数无法检查（规则：不超过 {rules.max_names_per_sector} 只）",
                why,
            ),
        ]
    else:
        sector_checks = [
            Check(
                "max_sectors",
                PASS if sector_count <= rules.max_sectors else BREACH,
                f"板块数 {sector_count}（规则：不超过 {rules.max_sectors} 个）",
                "、".join(sorted(sectors)) if sectors else "没有个股持仓",
            ),
            Check(
                "max_names_per_sector",
                BREACH if crowded else PASS,
                f"每个板块的个股数（规则：不超过 {rules.max_names_per_sector} 只）",
                "；".join(
                    f"{s}：{'、'.join(names)}（{len(names)} 只）" for s, names in sorted(crowded.items())
                )
                if crowded
                else "没有超限的板块",
            ),
        ]

    missing = [p.symbol for p in holdings.positions if p.symbol not in closes]
    if missing:
        why = f"缺少收盘价：{'、'.join(missing)}"
        cash_check = Check(
            "min_cash_ratio",
            UNKNOWN,
            f"现金占比无法计算（规则：不低于 {_pct_limit(rules.min_cash_ratio)}）",
            why,
        )
        single = Check("single_name", UNKNOWN, "单一标的集中度无法计算", why)
        return DisciplineReport(None, None, (cash_check, *sector_checks, single), ())

    values = {p.symbol: p.shares * closes[p.symbol] for p in holdings.positions}
    total = holdings.cash + sum(values.values())
    if total <= 0:
        empty = Check("min_cash_ratio", UNKNOWN, "总资产为 0，无法计算占比", "持仓文件里没有现金也没有持仓")
        return DisciplineReport(0.0, None, (empty, *sector_checks), ())

    cash_ratio = holdings.cash / total
    cash_check = Check(
        "min_cash_ratio",
        PASS if cash_ratio >= rules.min_cash_ratio - _AT_LIMIT else BREACH,
        f"现金占比 {_pct_against(cash_ratio, rules.min_cash_ratio)}"
        f"（规则：不低于 {_pct_limit(rules.min_cash_ratio)}）",
        f"现金 {holdings.cash:,.0f}，总资产 {total:,.0f}（美元，按最近收盘价）",
    )

    direct: dict[str, float] = {p.symbol: values[p.symbol] for p in stocks}
    through: dict[str, float] = {}
    unmapped: list[str] = []
    for p in holdings.positions:
        if not p.etf:
            continue
        weights = holdings.lookthrough.get(p.symbol)
        if weights is None:
            unmapped.append(p.symbol)
            direct[p.symbol] = direct.get(p.symbol, 0.0) + values[p.symbol]
            continue
        for underlying, weight in weights.items():
            through[underlying] = through.get(underlying, 0.0) + values[p.symbol] * weight
    exposures = tuple(
        sorted(
            (
                Exposure(s, (direct.get(s, 0.0) + through.get(s, 0.0)) / total, through.get(s, 0.0) / total)
                for s in {*direct, *through}
            ),
            key=lambda e: (-e.ratio, e.symbol),
        )
    )
    limit = rules.max_single_name_ratio
    top = exposures[:3]

    def entry(e: Exposure) -> str:
        if limit is None:
            whole, part = _pct(e.ratio), _pct(e.via_etf)
        else:
            # The part through ETFs gets the decimals of the whole, or it could read larger than it.
            whole = _pct_against(e.ratio, limit)
            part = f"{e.via_etf * 100:.{_digits_against(e.ratio, limit)}f}%"
        return f"{e.symbol} {whole}" + (f"（其中经 ETF {part}）" if e.via_etf > 0 else "")

    listing = "；".join(entry(e) for e in top)
    if unmapped:
        listing += f"。未配置穿透权重、按整只计：{'、'.join(unmapped)}"
    if limit is None:
        single = Check("single_name", INFO, "单一标的集中度（未设上限，仅展示）", listing or "没有持仓")
    else:
        over = [e for e in exposures if e.ratio > limit + _AT_LIMIT]
        single = Check(
            "single_name",
            BREACH if over else PASS,
            f"单一标的集中度（你设的上限：{_pct_limit(limit)}）",
            (
                f"超限：{'、'.join(f'{e.symbol} {_pct_against(e.ratio, limit)}' for e in over)}。"
                if over
                else ""
            )
            + f"最大三项：{listing}",
        )
    return DisciplineReport(total, cash_ratio, (cash_check, *sector_checks, single), exposures)
