from __future__ import annotations

from datetime import date
from pathlib import Path

import pytest

from alphaloop_quant.holdings import HoldingsError, Rules, load_holdings, parse_holdings

EXAMPLE = Path(__file__).resolve().parents[1] / "examples" / "holdings.example.toml"
MINIMAL = "as_of = 2026-12-24\ncash = 100\n"


def test_the_shipped_example_parses():
    holdings = load_holdings(EXAMPLE)
    assert holdings.as_of == date(2026, 12, 24)
    assert holdings.held_symbols() == ("MSFT", "JNJ", "SPY")
    assert holdings.all_symbols() == ("MSFT", "JNJ", "SPY", "KO", "XOM")
    assert holdings.rules == Rules(0.30, 5, 2, None)
    assert holdings.lookthrough["SPY"]["MSFT"] == pytest.approx(0.065)
    assert [p.etf for p in holdings.positions] == [False, False, True]


def test_defaults_are_the_written_rules():
    holdings = parse_holdings(MINIMAL)
    assert holdings.rules == Rules(min_cash_ratio=0.30, max_sectors=5, max_names_per_sector=2)
    assert holdings.positions == () and holdings.watchlist == ()


def test_symbols_are_normalised_and_watchlist_deduplicated():
    holdings = parse_holdings(MINIMAL + 'watchlist = ["ko", " KO ", "xom"]\n')
    assert holdings.watchlist == ("KO", "XOM")


@pytest.mark.parametrize(
    ("text", "fragment"),
    [
        ("cash = 1\n", "as_of"),
        ('as_of = "2026-12-24"\ncash = 1\n', "as_of"),
        ("as_of = 2026-12-24\n", "cash"),
        ("as_of = 2026-12-24\ncash = -5\n", "cash"),
        (MINIMAL + '[[positions]]\nsymbol = "MSFT"\nshares = 0\nsector = "软件"\n', "shares"),
        (MINIMAL + '[[positions]]\nsymbol = "MSFT"\nshares = 1\n', "sector"),
        (MINIMAL + '[[positions]]\nsymbol = "not a ticker"\nshares = 1\nsector = "x"\n', "ticker"),
        (MINIMAL + '[[positions]]\nsymbol = "MSFT"\nshares = 1\nsector = "x"\ncost = 3\n', "unknown keys"),
        (
            MINIMAL + '[[positions]]\nsymbol = "MSFT"\nshares = 1\nsector = "x"\n'
            '[[positions]]\nsymbol = "msft"\nshares = 2\nsector = "x"\n',
            "more than once",
        ),
        (MINIMAL + "[rules]\nmin_cash_ratio = 30\n", "fraction"),
        (MINIMAL + "[rules]\nmax_sectors = 0\n", "max_sectors"),
        (MINIMAL + "[rules]\nmax_position = 3\n", "unknown keys"),
        (MINIMAL + "[lookthrough.SPY]\nMSFT = 0.7\nJNJ = 0.6\n", "more than 1"),
        ("as_of = [", "TOML"),
    ],
)
def test_bad_files_are_rejected_with_a_pointer(text, fragment):
    with pytest.raises(HoldingsError, match=fragment):
        parse_holdings(text)


def test_missing_file_says_what_to_do(tmp_path):
    with pytest.raises(HoldingsError, match="holdings.example.toml"):
        load_holdings(tmp_path / "holdings.toml")


def test_a_misspelled_table_is_an_error_not_an_empty_portfolio():
    text = 'as_of = 2026-12-24\ncash = 10\n[[position]]\nsymbol = "AAA"\nshares = 1\nsector = "x"\n'
    with pytest.raises(HoldingsError, match="position"):
        parse_holdings(text)
