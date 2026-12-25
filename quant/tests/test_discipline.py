from __future__ import annotations

import pytest

from alphaloop_quant.discipline import BREACH, INFO, PASS, UNKNOWN, check_discipline
from alphaloop_quant.holdings import parse_holdings


def holdings(cash: float, extra: str = "") -> object:
    return parse_holdings(
        f"as_of = 2026-12-24\ncash = {cash}\n"
        '[[positions]]\nsymbol = "AAA"\nshares = 10\nsector = "甲"\n'
        '[[positions]]\nsymbol = "BBB"\nshares = 10\nsector = "甲"\n'
        '[[positions]]\nsymbol = "IDX"\nshares = 10\netf = true\n' + extra
    )


CLOSES = {"AAA": 100.0, "BBB": 50.0, "IDX": 200.0}  # market value 1000 + 500 + 2000 = 3500


def status(report, key):
    return next(c.status for c in report.checks if c.key == key)


def test_cash_ratio_passes_at_the_threshold_and_breaches_below_it():
    at_threshold = check_discipline(holdings(1500), CLOSES)  # 1500 / 5000 = 30%
    assert at_threshold.cash_ratio == pytest.approx(0.30)
    assert status(at_threshold, "min_cash_ratio") == PASS
    below = check_discipline(holdings(1400), CLOSES)
    assert status(below, "min_cash_ratio") == BREACH


def test_etfs_do_not_count_as_sectors_or_names():
    report = check_discipline(holdings(1500), CLOSES)
    assert status(report, "max_sectors") == PASS
    assert status(report, "max_names_per_sector") == PASS  # two stocks in 甲, the ETF is not a stock


def test_sector_rules_breach():
    third = '[[positions]]\nsymbol = "CCC"\nshares = 1\nsector = "甲"\n'
    report = check_discipline(holdings(1500, third), {**CLOSES, "CCC": 10.0})
    assert status(report, "max_names_per_sector") == BREACH
    tight = check_discipline(holdings(1500, "[rules]\nmax_sectors = 1\n"), CLOSES)
    assert status(tight, "max_sectors") == PASS
    two = '[[positions]]\nsymbol = "CCC"\nshares = 1\nsector = "乙"\n[rules]\nmax_sectors = 1\n'
    assert status(check_discipline(holdings(1500, two), {**CLOSES, "CCC": 10.0}), "max_sectors") == BREACH


def test_lookthrough_adds_the_etf_share_to_the_single_name():
    report = check_discipline(holdings(1500, "[lookthrough.IDX]\nAAA = 0.25\nZZZ = 0.10\n"), CLOSES)
    exposure = {e.symbol: e for e in report.exposures}
    assert exposure["AAA"].ratio == pytest.approx((1000 + 2000 * 0.25) / 5000)
    assert exposure["AAA"].via_etf == pytest.approx(2000 * 0.25 / 5000)
    assert exposure["ZZZ"].ratio == pytest.approx(2000 * 0.10 / 5000)
    assert "IDX" not in exposure  # mapped ETFs are spread over their constituents
    assert report.exposures[0].symbol == "AAA"
    assert status(report, "single_name") == INFO  # no limit configured: shown, not judged


def test_unmapped_etf_counts_as_one_name_and_the_optional_limit_is_enforced():
    report = check_discipline(holdings(1500, "[rules]\nmax_single_name_ratio = 0.35\n"), CLOSES)
    exposure = {e.symbol: e.ratio for e in report.exposures}
    assert exposure["IDX"] == pytest.approx(0.40)
    assert status(report, "single_name") == BREACH
    assert (
        status(
            check_discipline(holdings(1500, "[rules]\nmax_single_name_ratio = 0.45\n"), CLOSES), "single_name"
        )
        == PASS
    )


def test_a_missing_price_is_unknown_never_pass():
    report = check_discipline(holdings(1500), {"AAA": 100.0, "IDX": 200.0})
    assert status(report, "min_cash_ratio") == UNKNOWN
    assert status(report, "single_name") == UNKNOWN
    assert report.total_assets is None and report.exposures == ()
    assert status(report, "max_sectors") == PASS  # needs no prices
