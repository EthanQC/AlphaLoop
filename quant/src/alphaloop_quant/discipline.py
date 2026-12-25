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


def check_discipline(holdings: Holdings, closes: Mapping[str, float]) -> DisciplineReport:
    rules = holdings.rules
    stocks = [p for p in holdings.positions if not p.etf]

    # Sector rules need no prices.
    sectors: dict[str, list[str]] = {}
    for p in stocks:
        sectors.setdefault(p.sector, []).append(p.symbol)
    sector_count = len(sectors)
    crowded = {s: names for s, names in sectors.items() if len(names) > rules.max_names_per_sector}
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
            "；".join(f"{s}：{'、'.join(names)}（{len(names)} 只）" for s, names in sorted(crowded.items()))
            if crowded
            else "没有超限的板块",
        ),
    ]

    missing = [p.symbol for p in holdings.positions if p.symbol not in closes]
    if missing:
        why = f"缺少收盘价：{'、'.join(missing)}"
        cash_check = Check(
            "min_cash_ratio", UNKNOWN, f"现金占比无法计算（规则：不低于 {_pct(rules.min_cash_ratio)}）", why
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
        PASS if cash_ratio >= rules.min_cash_ratio else BREACH,
        f"现金占比 {_pct(cash_ratio)}（规则：不低于 {_pct(rules.min_cash_ratio)}）",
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
    top = exposures[:3]
    listing = "；".join(
        f"{e.symbol} {_pct(e.ratio)}" + (f"（其中经 ETF {_pct(e.via_etf)}）" if e.via_etf > 0 else "")
        for e in top
    )
    if unmapped:
        listing += f"。未配置穿透权重、按整只计：{'、'.join(unmapped)}"
    limit = rules.max_single_name_ratio
    if limit is None:
        single = Check("single_name", INFO, "单一标的集中度（未设上限，仅展示）", listing or "没有持仓")
    else:
        over = [e for e in exposures if e.ratio > limit]
        single = Check(
            "single_name",
            BREACH if over else PASS,
            f"单一标的集中度（你设的上限：{_pct(limit)}）",
            (f"超限：{'、'.join(f'{e.symbol} {_pct(e.ratio)}' for e in over)}。" if over else "")
            + f"最大三项：{listing}",
        )
    return DisciplineReport(total, cash_ratio, (cash_check, *sector_checks, single), exposures)
