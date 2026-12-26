"""Daily bars from a key-free source, with an on-disk cache.

Source: Sina's US daily K-line endpoint. Prices are unadjusted (splits are not back-adjusted), which is what
price levels need; volatility.py removes the split days from the return series. The endpoint is unofficial
and slow from this deployment (about 15 s per symbol), hence the cache and the thread pool. It is the stopgap
until the read-only Longbridge quote adapter exists; when that lands, this source goes.
"""

from __future__ import annotations

import http.client
import json
import os
import re
import urllib.request
from collections.abc import Callable, Iterable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta
from pathlib import Path
from time import sleep
from zoneinfo import ZoneInfo

NEW_YORK = ZoneInfo("America/New_York")
SOURCE = "sina-daily"
_SINA_URL = "https://stock.finance.sina.com.cn/usstock/api/jsonp_v2.php/var%20d=/US_MinKService.getDailyK?symbol={symbol}"
_JSONP = re.compile(r"\(\s*(\[.*\])\s*\)", re.S)
# A session's bar is trusted from 16:15 New York time (the regular close plus the closing auction print).
CLOSE_SETTLED = time(16, 15)


class PriceSourceError(RuntimeError):
    """The price source did not return usable bars."""


@dataclass(frozen=True)
class Bar:
    day: date
    open: float
    high: float
    low: float
    close: float
    volume: float


@dataclass(frozen=True)
class PriceSeries:
    symbol: str
    bars: tuple[Bar, ...]  # completed sessions only, oldest first
    fetched_at: datetime | None
    from_cache: bool
    error: str | None  # why the refresh failed, or why there are no bars at all

    @property
    def last(self) -> Bar | None:
        return self.bars[-1] if self.bars else None


def parse_sina_daily(body: str) -> tuple[Bar, ...]:
    match = _JSONP.search(body)
    if not match:
        raise PriceSourceError("response holds no bar list (unknown symbol, or the endpoint changed)")
    try:
        rows = json.loads(match.group(1))
    except json.JSONDecodeError as exc:
        raise PriceSourceError(f"bar list is not valid JSON: {exc}") from exc
    bars: dict[date, Bar] = {}
    for row in rows:
        try:
            bar = Bar(
                day=date.fromisoformat(row["d"]),
                open=float(row["o"]),
                high=float(row["h"]),
                low=float(row["l"]),
                close=float(row["c"]),
                volume=float(row["v"]),
            )
        except (KeyError, TypeError, ValueError):
            continue
        if min(bar.open, bar.high, bar.low, bar.close) <= 0 or bar.high < bar.low:
            continue
        bars[bar.day] = bar
    if not bars:
        raise PriceSourceError("response holds no valid bars")
    return tuple(bars[d] for d in sorted(bars))


def fetch_sina_daily(
    symbol: str, timeout: float = 90.0, attempts: int = 3, pause: Callable[[float], None] = sleep
) -> tuple[Bar, ...]:
    """Fetch the full daily history, retrying a dropped connection. Uses the environment's proxy settings."""
    request = urllib.request.Request(
        _SINA_URL.format(symbol=symbol.lower()),
        headers={"User-Agent": "Mozilla/5.0", "Referer": "https://finance.sina.com.cn/"},
    )
    error = "no attempt was made"
    for attempt in range(attempts):
        if attempt:
            pause(2.0 * attempt)
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:  # noqa: S310 (fixed https URL)
                return parse_sina_daily(response.read().decode("utf-8", "replace"))
        except (OSError, http.client.HTTPException, PriceSourceError) as exc:
            error = f"{type(exc).__name__}: {exc}"
    raise PriceSourceError(error)


def completed_sessions(bars: Iterable[Bar], now: datetime) -> tuple[Bar, ...]:
    """Drop the bar of a session that is still open (or not yet settled) at `now`."""
    cutoff = settled_through(now)
    return tuple(b for b in bars if b.day <= cutoff)


def settled_through(now: datetime) -> date:
    """The last calendar day whose closing bar can be final at `now`."""
    local = now.astimezone(NEW_YORK)
    return local.date() if local.time() >= CLOSE_SETTLED else local.date() - timedelta(days=1)


def _cache_path(cache_dir: Path, symbol: str) -> Path:
    return cache_dir / f"{symbol}.json"


def _read_cache(cache_dir: Path, symbol: str) -> tuple[tuple[Bar, ...], datetime] | None:
    try:
        doc = json.loads(_cache_path(cache_dir, symbol).read_text(encoding="utf-8"))
        bars = tuple(Bar(date.fromisoformat(d), o, h, lo, c, v) for d, o, h, lo, c, v in doc["bars"])
        return bars, datetime.fromisoformat(doc["fetched_at"])
    except (OSError, KeyError, TypeError, ValueError):
        return None


def _write_cache(cache_dir: Path, symbol: str, bars: tuple[Bar, ...], fetched_at: datetime) -> None:
    cache_dir.mkdir(parents=True, exist_ok=True)
    doc = {
        "symbol": symbol,
        "source": SOURCE,
        "fetched_at": fetched_at.isoformat(),
        "bars": [[b.day.isoformat(), b.open, b.high, b.low, b.close, b.volume] for b in bars],
    }
    path = _cache_path(cache_dir, symbol)
    tmp = path.with_suffix(f".{os.getpid()}.tmp")
    tmp.write_text(json.dumps(doc), encoding="utf-8")
    tmp.replace(path)


def _load_one(
    symbol: str,
    cache_dir: Path,
    now: datetime,
    fetch: Callable[[str], tuple[Bar, ...]],
    refresh: bool,
    reuse_within: timedelta,
    expected_day: date | None,
) -> PriceSeries:
    cached = _read_cache(cache_dir, symbol)
    if cached:
        # A bar is final only if it had settled when it was fetched. Judge cached bars by their fetch
        # time, so a bar that was still moving then can never pass as a close later.
        cached = (completed_sessions(cached[0], cached[1]), cached[1])
    # A young cache stands in for the source only if it already holds the session the caller expects: a
    # fetch made just after the close can come back without that day's bar, and must not block a retry.
    complete = expected_day is None or bool(cached and cached[0] and cached[0][-1].day >= expected_day)
    recent = (
        cached
        and complete
        and now - cached[1] < reuse_within
        and settled_through(cached[1]) == settled_through(now)
    )
    if cached and (not refresh or recent):
        return PriceSeries(symbol, cached[0], cached[1], True, None)
    if not refresh:
        return PriceSeries(symbol, (), None, True, "no cached bars and refresh is off")
    try:
        bars = completed_sessions(fetch(symbol), now)
    except Exception as exc:  # whatever one symbol's download does, the other symbols still get a card
        reason = str(exc) if isinstance(exc, PriceSourceError) else f"{type(exc).__name__}: {exc}"
        if cached:
            return PriceSeries(symbol, cached[0], cached[1], True, reason)
        return PriceSeries(symbol, (), None, False, reason)
    _write_cache(cache_dir, symbol, bars, now)
    return PriceSeries(symbol, bars, now, False, None)


def load_series(
    symbols: Iterable[str],
    *,
    cache_dir: Path,
    now: datetime | None = None,
    fetch: Callable[[str], tuple[Bar, ...]] = fetch_sina_daily,
    refresh: bool = True,
    reuse_within: timedelta = timedelta(minutes=30),
    max_workers: int = 6,
    expected_day: date | None = None,
) -> dict[str, PriceSeries]:
    """Load every symbol, refreshing from the source unless the cache is younger than `reuse_within`.

    `expected_day` is the latest session that should have a bar by now (sessions.last_completed_session);
    a young cache that stops before it is refreshed anyway.

    A failed refresh falls back to the cache and reports the error; it never raises. Whether the bars are
    recent enough is the caller's decision (see daily.build_card).
    """
    now = now or datetime.now(UTC)
    unique = list(dict.fromkeys(symbols))
    if not unique:
        return {}
    with ThreadPoolExecutor(max_workers=max_workers) as pool:
        results = pool.map(
            lambda s: _load_one(s, cache_dir, now, fetch, refresh, reuse_within, expected_day), unique
        )
        return dict(zip(unique, results, strict=True))
