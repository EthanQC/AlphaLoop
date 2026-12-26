"""Command line: `uv run --project quant alphaloop-quant <command>`.

card      build today's card, record it in the ledger, copy the ledger, save the card, push it to Feishu
score     score ledger judgements whose target session has closed (the card does this too)
backtest  walk-forward evidence of the range method for the given symbols
ledger    row counts and forward results of the ledger, and the state of its copies
backup    copy the ledger now (the card does this after every run)
"""

from __future__ import annotations

import argparse
import os
import sys
from dataclasses import replace
from datetime import UTC, datetime
from pathlib import Path

from . import backup, earnings, macro
from . import card as card_view
from .daily import build_card
from .feishu import FeishuError, send
from .holdings import HoldingsError, load_holdings
from .ledger import Ledger
from .paths import backup_dir, config_dir, data_dir, package_root
from .prices import NEW_YORK, load_series
from .sessions import BEIJING, EventsError, last_completed_session, load_events
from .volatility import InsufficientHistory, forecasts

EXIT_OK, EXIT_CONFIG, EXIT_NO_DATA, EXIT_PUSH_FAILED, EXIT_BACKUP_FAILED = 0, 1, 2, 3, 4


def load_env_file(path: Path) -> None:
    """Read KEY=VALUE lines from quant/.env into the environment without overriding what is already set."""
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except FileNotFoundError:
        return
    for line in lines:
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        key, value = key.strip(), value.strip()
        if value[:1] in ("'", '"') and value.find(value[0], 1) > 0:
            value = value[1 : value.find(value[0], 1)]  # what is inside the quotes; a comment may follow
        else:
            value = f" {value}".split(" #", 1)[0].strip()  # a comment is not part of the value
        if key and value:
            os.environ.setdefault(key, value)


def _ledger_path() -> Path:
    return data_dir() / "ledger.sqlite"


def _ledger() -> Ledger:
    return Ledger(_ledger_path())


def _load(symbols, now: datetime, offline: bool):
    return load_series(
        symbols,
        cache_dir=data_dir() / "prices",
        now=now,
        refresh=not offline,
        expected_day=last_completed_session(now),
    )


def _why(exc: Exception) -> str:
    """The source's own errors already read well; anything unforeseen is shown with its type."""
    if isinstance(exc, macro.MacroSourceError | earnings.EarningsSourceError | backup.BackupError):
        return str(exc)
    return f"{type(exc).__name__}: {exc}"


def cmd_card(args: argparse.Namespace) -> int:
    now = datetime.now(UTC)
    holdings = load_holdings(args.holdings or config_dir() / "holdings.toml")
    if holdings.as_of > now.astimezone(BEIJING).date():
        raise HoldingsError(f"as_of is {holdings.as_of}, which is in the future: check the date")
    handwritten = load_events(config_dir() / "events.toml")
    events = handwritten
    with _ledger() as ledger:
        symbols = (*holdings.all_symbols(), *ledger.pending_symbols())
        series = _load(symbols, now, args.offline)
        notes: list[str] = []
        if args.offline:
            notes.append("离线运行，没有取宏观日历和财报日历；要看财报日，写进 events.toml。")
        else:
            # The calendars are extras. Whatever goes wrong inside one (the source, or a response this
            # code did not foresee), the ranges, the scoring and the card itself must still happen.
            try:
                rows = macro.fetch_us_calendar(now)
                macro_events = macro.to_events(rows)
            except Exception as exc:  # noqa: BLE001
                notes.append(f"❌ 宏观日历没取到（{_why(exc)}），下面不含宏观数据日。")
            else:
                # Kept every day: the forecast that stood before a release cannot be fetched afterwards.
                run = ledger.start_run("macro_calendar", now, {"source": macro.SOURCE, "rows": len(rows)})
                ledger.add_snapshot(run, now, "macro_calendar", rows)
                events = (*(events or ()), *macro_events)
            # On its own: one calendar failing must not take the other one off the card.
            try:
                today = now.astimezone(NEW_YORK).date()
                funds = {p.symbol for p in holdings.positions if p.etf} | set(holdings.lookthrough)
                screen = earnings.fetch_screen(now)
                matched = earnings.match(screen, holdings.all_symbols(), funds, handwritten or (), today)
                earnings_note = earnings.note(matched)
            except Exception as exc:  # noqa: BLE001
                notes.append(
                    f"❌ 财报日历没取到（{_why(exc)}），下面不含自动的财报日；"
                    "手写在 events.toml 里的照常显示。"
                )
            else:
                # Kept every day as well: it is the only record of how often these dates move.
                run = ledger.start_run(
                    "earnings_calendar", now, {"source": earnings.SOURCE, "rows": len(matched.rows)}
                )
                ledger.add_snapshot(run, now, "earnings_calendar", matched.rows)
                events = (*(events or ()), *matched.events)
                notes.append(earnings_note)
        card = build_card(holdings, series, now, events, ledger, "\n".join(notes) or None)
    # After the ledger is closed, so the copy holds what this run wrote. The result goes on the card:
    # the card is the only thing the owner reads every day, and a backup that fails silently is none.
    # Whatever goes wrong here, the card is still saved and pushed, and says so.
    try:
        copy = backup.backup_ledger(_ledger_path(), backup_dir(), now)
    except Exception as exc:  # noqa: BLE001
        card = replace(card, backup_note=_why(exc), backup_failed=True)
        backup_line = f"backup: FAILED, {_why(exc)}"
    else:
        card = replace(card, backup_note=f"已存 {copy.path.name}（目录里共 {copy.kept} 份）")
        backup_line = f"backup: {copy.path}"
    text = card_view.render_markdown(card)

    stamp = now.astimezone(BEIJING)
    target = data_dir() / "cards" / f"{stamp:%Y-%m-%d-%H%M}.md"
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(text, encoding="utf-8")
    print(text)
    print(f"saved: {target}", file=sys.stderr)
    print(backup_line, file=sys.stderr)

    webhook = os.environ.get("FEISHU_WEBHOOK_URL")
    if args.no_send:
        print("push: skipped (--no-send)", file=sys.stderr)
    elif not webhook:
        print("push: skipped, FEISHU_WEBHOOK_URL is not set (see quant/.env.example)", file=sys.stderr)
    else:
        try:
            send(card_view.feishu_payload(card), webhook, os.environ.get("FEISHU_WEBHOOK_SECRET"))
        except FeishuError as exc:
            print(f"push: FAILED, {exc}", file=sys.stderr)
            return EXIT_PUSH_FAILED
        print("push: sent to Feishu", file=sys.stderr)
    if card.all_prices_failed:
        return EXIT_NO_DATA
    return EXIT_BACKUP_FAILED if card.backup_failed else EXIT_OK


def cmd_score(args: argparse.Namespace) -> int:
    now = datetime.now(UTC)
    with _ledger() as ledger:
        symbols = ledger.pending_symbols()
        series = _load(symbols, now, args.offline)
        settled = ledger.score_pending(series, now)
    failed = [s for s, entry in series.items() if not entry.bars]
    print(f"scored {settled.scored} judgement(s); {len(symbols)} symbol(s) had open judgements")
    if settled.waiting:
        print(
            f"{settled.waiting} judgement(s) are past their target session but the bars do not line up yet;"
            " left open (see ledger.VOID_AFTER_SESSIONS and ABANDON_AFTER_SESSIONS)"
        )
    for symbol, entry in series.items():
        if entry.bars and entry.error:
            print(f"{symbol}: refresh failed ({entry.error}); used cached bars up to {entry.bars[-1].day}")
    if failed:
        print(f"no bars for: {', '.join(failed)}", file=sys.stderr)
    return EXIT_NO_DATA if symbols and len(failed) == len(symbols) else EXIT_OK


def cmd_backtest(args: argparse.Namespace) -> int:
    now = datetime.now(UTC)
    symbols = [s.upper() for s in args.symbols]
    series = _load(symbols, now, args.offline)
    status = EXIT_OK
    for symbol in symbols:
        entry = series[symbol]
        if not entry.bars:
            print(f"{symbol}: no bars ({entry.error})")
            status = EXIT_NO_DATA
            continue
        try:
            found = forecasts(entry.bars)
        except InsufficientHistory as exc:
            print(f"{symbol}: {exc}")
            continue
        last = entry.bars[-1]
        print(f"{symbol}: bars to {last.day}, close {last.close:.2f}, sigma {found[0].sigma:.4f}")
        for f in found:
            coverage = f"{f.evidence.coverage * 100:.1f}%" if f.evidence.coverage is not None else "n/a"
            print(
                f"  {f.spec.kind:<12} nominal {f.spec.nominal * 100:.0f}%  walk-forward N={f.evidence.n:<5}"
                f" actual {coverage}"
            )
    return status


def cmd_ledger(_: argparse.Namespace) -> int:
    with _ledger() as ledger:
        counts = ledger.counts()
        stats = ledger.forward_stats()
    print("rows: " + ", ".join(f"{table} {n}" for table, n in counts.items()))
    if not stats:
        print("forward: no scored judgements yet")
    for s in stats:
        nominal = f"{s.nominal * 100:.0f}%" if s.nominal is not None else "n/a"
        print(f"forward: {s.kind:<12} nominal {nominal}  N={s.n}  held {s.hits} ({s.coverage * 100:.1f}%)")
    newest, copies = backup.latest(backup_dir())
    print(f"backups: {copies} in {backup_dir()}" + (f", newest {newest.name}" if newest else ""))
    return EXIT_OK


def cmd_backup(_: argparse.Namespace) -> int:
    try:
        copy = backup.backup_ledger(_ledger_path(), backup_dir(), datetime.now(UTC))
    except (backup.BackupError, OSError, RuntimeError) as exc:
        print(f"backup: FAILED, {_why(exc)}", file=sys.stderr)
        return EXIT_BACKUP_FAILED
    rows = ", ".join(f"{table} {n}" for table, n in copy.rows.items())
    print(f"backup: {copy.path} ({rows}); {copy.kept} kept, {copy.removed} removed")
    return EXIT_OK


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="alphaloop-quant", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    commands = parser.add_subparsers(dest="command", required=True)

    card = commands.add_parser("card", help="build, record, save and push today's card")
    card.add_argument("--holdings", type=Path, help="holdings file (default: <config dir>/holdings.toml)")
    card.add_argument("--no-send", action="store_true", help="do not push to Feishu")
    card.add_argument("--offline", action="store_true", help="use cached prices only")
    card.set_defaults(run=cmd_card)

    score = commands.add_parser("score", help="score judgements whose target session has closed")
    score.add_argument("--offline", action="store_true", help="use cached prices only")
    score.set_defaults(run=cmd_score)

    backtest = commands.add_parser("backtest", help="walk-forward evidence for symbols")
    backtest.add_argument("symbols", nargs="+")
    backtest.add_argument("--offline", action="store_true", help="use cached prices only")
    backtest.set_defaults(run=cmd_backtest)

    ledger = commands.add_parser("ledger", help="ledger row counts, forward results and copies")
    ledger.set_defaults(run=cmd_ledger)

    copy = commands.add_parser("backup", help="copy the ledger now")
    copy.set_defaults(run=cmd_backup)

    args = parser.parse_args(argv)
    load_env_file(package_root() / ".env")
    try:
        return args.run(args)
    except (HoldingsError, EventsError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return EXIT_CONFIG


if __name__ == "__main__":
    sys.exit(main())
