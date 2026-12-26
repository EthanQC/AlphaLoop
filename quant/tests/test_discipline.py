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


def test_a_placeholder_file_is_not_reported_as_compliant():
    empty = parse_holdings('as_of = 2026-12-24\ncash = 0\nwatchlist = ["AAA"]\n')
    report = check_discipline(empty, {"AAA": 100.0})
    assert {c.key: c.status for c in report.checks} == {
        "min_cash_ratio": UNKNOWN, "max_sectors": UNKNOWN, "max_names_per_sector": UNKNOWN,
    }  # fmt: skip
    assert all("无从检查" in c.detail for c in report.checks if c.key != "min_cash_ratio")
    # All cash is a real answer: no sectors, and that does comply.
    all_cash = check_discipline(parse_holdings("as_of = 2026-12-24\ncash = 5000\n"), {})
    assert status(all_cash, "max_sectors") == PASS and status(all_cash, "max_names_per_sector") == PASS
    assert status(all_cash, "min_cash_ratio") == PASS


def test_a_ratio_just_short_of_its_limit_does_not_print_as_the_limit():
    def cash_title(cash):
        report = check_discipline(holdings(cash), CLOSES)
        check = next(c for c in report.checks if c.key == "min_cash_ratio")
        return check.status, check.title

    # 3500 of positions: cash 1498.5 is 29.98% of total assets, a breach that used to print as 30.0%.
    status_, title = cash_title(1498.5)
    assert status_ == BREACH and "现金占比 29.98%" in title and "不低于 30.0%" in title
    status_, title = cash_title(1499.8)  # 29.997...%: two decimals would still read 30.00%
    assert status_ == BREACH and "现金占比 29.997%" in title
    assert "现金占比 30.0%（" in cash_title(1500)[1]  # exactly at the limit: nothing to tell apart
    assert "现金占比 28.6%" in cash_title(1400)[1]  # far from the limit: one decimal as before

    over = check_discipline(holdings(1500, "[rules]\nmax_single_name_ratio = 0.3999\n"), CLOSES)
    detail = next(c.detail for c in over.checks if c.key == "single_name")
    assert "超限：IDX 40.00%" in detail  # 40% against a 39.99% limit


def test_a_holding_exactly_at_a_limit_is_not_a_breach_because_of_float_noise():
    exact = parse_holdings(
        'as_of = 2026-12-24\ncash = 493.20\n[[positions]]\nsymbol = "AAA"\nshares = 70\nsector = "甲"\n'
    )
    report = check_discipline(exact, {"AAA": 16.44})  # 493.20 of 1,644.00 is 30%, computed as 0.2999999…
    check = next(c for c in report.checks if c.key == "min_cash_ratio")
    assert report.cash_ratio < 0.30 and check.status == PASS and "现金占比 30.0%（" in check.title

    cent = parse_holdings(
        'as_of = 2026-12-24\ncash = 29999.99\n[[positions]]\nsymbol = "AAA"\nshares = 1\nsector = "甲"\n'
    )
    check = next(c for c in check_discipline(cent, {"AAA": 70000.01}).checks if c.key == "min_cash_ratio")
    assert check.status == BREACH and "现金占比 29.99999%（规则：不低于 30.0%）" in check.title


def test_a_limit_is_printed_with_the_decimals_it_was_written_with():
    third = "[rules]\nmin_cash_ratio = 0.3333\nmax_single_name_ratio = 0.3333\n"
    # 3500 of positions (AAA 1000, BBB 500, IDX 2000) and 1745 of cash: cash is 33.27% of the total.
    report = check_discipline(holdings(1745, third), CLOSES)
    cash = next(c for c in report.checks if c.key == "min_cash_ratio")
    assert cash.status == BREACH and "现金占比 33.27%（规则：不低于 33.33%）" in cash.title
    single = next(c for c in report.checks if c.key == "single_name")
    assert "你设的上限：33.33%" in single.title and "超限：IDX 38.13%" in single.detail
    assert "最大三项：IDX 38.13%" in single.detail  # the same exposure is not printed two ways


def test_the_part_held_through_etfs_is_printed_like_the_whole_and_long_limits_are_not_cut():
    # NVDA only through the ETF: 2000 * 0.7491 of 5000 is 29.964%. Against a 30% limit the whole needs two
    # decimals; the part must not round up past it.
    through = "[rules]\nmax_single_name_ratio = 0.30\n[lookthrough.IDX]\nNVDA = 0.7491\n"
    report = check_discipline(holdings(1500, through), CLOSES)
    detail = next(c.detail for c in report.checks if c.key == "single_name")
    assert "NVDA 29.96%（其中经 ETF 29.96%）" in detail

    long = parse_holdings(
        'as_of = 2026-12-24\ncash = 3333332\n[[positions]]\nsymbol = "AAA"\nshares = 1\nsector = "甲"\n'
        "[rules]\nmin_cash_ratio = 0.3333333\n"
    )
    check = next(c for c in check_discipline(long, {"AAA": 6666668.0}).checks if c.key == "min_cash_ratio")
    assert check.status == BREACH and "现金占比 33.33332%（规则：不低于 33.33333%）" in check.title
