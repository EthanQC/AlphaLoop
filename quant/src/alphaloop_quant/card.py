"""Render a Card as plain Markdown (terminal, file) and as a Feishu interactive card.

Both renderings come from the same list of sections, so what is pushed and what is archived cannot differ.
Every number is labelled with its evidence level: 规则 (a written rule), 回测 N (walk-forward replay on the
symbol's own history) or 前瞻 N (ledger judgements scored after the fact).
"""

from __future__ import annotations

from .daily import Card, SymbolLine
from .discipline import BREACH, INFO, PASS, UNKNOWN
from .ledger import ABANDON_AFTER_SESSIONS, VOID_AFTER_SESSIONS
from .sessions import BEIJING

_STATUS_MARK = {PASS: "✅", BREACH: "❌", UNKNOWN: "❓", INFO: "ℹ️"}
_WEEKDAY = "一二三四五六日"
_KIND_LABEL = {
    "close_1d_80": "次日收盘 80%",
    "close_1d_95": "次日收盘 95%",
    "low_1d_90": "次日最低价下沿 90%",
    "high_1d_90": "次日最高价上沿 90%",
    "close_5d_80": "5 日后收盘 80%",
}


def _price(value: float) -> str:
    return f"{value:,.2f}"


def _pct(value: float) -> str:
    return f"{value * 100:.1f}%"


def _symbol_block(line: SymbolLine) -> str:
    head = f"**{line.symbol}**"
    if line.last_close is not None and line.last_day is not None:
        head += f"　收盘 {_price(line.last_close)}（{line.last_day:%m-%d}）"
    rows = [head]
    if line.note:
        rows.append(line.note)
    f = line.forecasts
    close = [
        f"{label} {_price(f[kind].lower)} – {_price(f[kind].upper)}"
        for kind, label in (("close_1d_80", "80%"), ("close_1d_95", "95%"))
        if kind in f
    ]
    if close:
        rows.append("次日收盘区间：" + "｜".join(close))
    intraday = []
    if "low_1d_90" in f:
        intraday.append(f"最低价 90% 不低于 {_price(f['low_1d_90'].lower)}")
    if "high_1d_90" in f:
        intraday.append(f"最高价 90% 不高于 {_price(f['high_1d_90'].upper)}")
    if intraday:
        rows.append("次日盘中：" + "｜".join(intraday))
    if "close_5d_80" in f:
        five = f["close_5d_80"]
        rows.append(f"5 个交易日后收盘：80% {_price(five.lower)} – {_price(five.upper)}")
    evidence = [
        f"{_KIND_LABEL[kind]}→{_pct(item.evidence.coverage)}（N={item.evidence.n}）"
        if item.evidence.coverage is not None
        else f"{_KIND_LABEL[kind]}→尚无回测（N=0）"
        for kind, item in f.items()
    ]
    if evidence:
        rows.append("证据（回测，本标的历史，标称→实际）：" + "；".join(evidence))
    if line.rule_price is not None:
        rows.append(f"你的第二批买点（规则：90 天最低与 180 天最低的均值）：{_price(line.rule_price)}")
    if line.splits:
        days = "、".join(d.isoformat() for d in line.splits)
        rows.append(f"已从波动率计算中剔除疑似拆股日：{days}")
    return "\n".join(rows)


def sections(card: Card) -> list[tuple[str, str]]:
    """(title, body) pairs; bodies use line breaks, bold and nothing else."""
    out: list[tuple[str, str]] = []

    weekday = _WEEKDAY[card.next_session.weekday()]
    out.append(
        (
            "下一个交易日",
            f"{card.next_session}（周{weekday}），常规时段 北京时间 "
            f"{card.session_open:%m-%d %H:%M} – {card.session_close:%m-%d %H:%M}\n"
            f"以下数字基于 {card.expected_bar_day} 的收盘价",
        )
    )

    status: list[str] = []
    total = len(card.lines)
    if card.all_prices_failed:
        status.append("❌ 行情全部失败。这不是安静日，是数据坏了：下面没有任何区间，纪律检查也算不出来。")
    else:
        status.append(f"行情：{total - len(card.failures)}/{total} 个标的更新到 {card.expected_bar_day}")
    status.extend(f"❌ {symbol}：{reason}" for symbol, reason in card.failures)
    status.extend(
        f"⚠️ {symbol}：这次刷新失败（{reason}），用的是缓存里已结算的日线，日期没有落后"
        for symbol, reason in card.refresh_failed
    )
    age = card.holdings_age_sessions
    holdings_line = f"持仓文件日期：{card.holdings_as_of}（之后已过 {age} 个交易日）"
    if card.holdings_stale:
        holdings_line = f"❌ {holdings_line}，可能已过期，纪律检查按旧持仓算"
    status.append(holdings_line)
    if card.backup_failed:
        status.append(f"❌ 台账备份失败：{card.backup_note}")
    elif card.backup_note:
        status.append(f"台账备份：{card.backup_note}")
    out.append(("数据状态", "\n".join(status)))

    checks = [f"{_STATUS_MARK[c.status]} {c.title}\n　{c.detail}" for c in card.report.checks]
    out.append(("纪律检查（证据等级：规则）", "\n".join(checks)))

    held = [line for line in card.lines if line.held]
    watched = [line for line in card.lines if not line.held]
    if held:
        out.append(("持仓", "\n\n".join(_symbol_block(line) for line in held)))
    if watched:
        out.append(("自选", "\n\n".join(_symbol_block(line) for line in watched)))

    if card.events is None:
        out.append(("未来 5 个交易日的事件", card.event_note or "没有宏观日历，也没有手写的 events.toml。"))
    elif not card.events:
        out.append(
            ("未来 5 个交易日的事件", "\n".join(filter(None, ["这个窗口里没有事件。", card.event_note])))
        )
    else:
        rows = []
        for event in card.events:
            when = event.beijing()
            if when:
                stamp = f"北京时间 {when:%m-%d %H:%M}"
            else:
                said = "盘前" in event.title or "盘后" in event.title  # the title names the part of the day
                stamp = f"美东 {event.day:%m-%d}" + ("" if said else "（时间未填）")
            names = f"（{'、'.join(event.symbols)}）" if event.symbols else ""
            if len(event.symbols) == 1 and event.title.startswith(f"{event.symbols[0]} "):
                names = ""  # the title already leads with the symbol
            rows.append(f"{stamp}　{event.title}{names}")
        if card.event_note:
            rows.append(card.event_note)
        out.append(("未来 5 个交易日的事件", "\n".join(rows)))

    ledger = [f"本次新记入 {card.new_judgments} 条判断，新结算 {card.newly_scored} 条。"]
    if card.forward:
        ledger.extend(
            f"前瞻 N={s.n}：{_KIND_LABEL.get(s.kind, s.kind)}，实际 {_pct(s.coverage)}"
            for s in card.forward
            if s.coverage is not None
        )
    else:
        ledger.append("前瞻 N=0：还没有到期并结算的判断。")
    if card.waiting:
        ledger.append(
            f"有 {card.waiting} 条判断的目标日已过，但行情没取到或缺日线、对不上，先不结算："
            "行情补齐就照常结算。"
            f"目标日之后又出了 {VOID_AFTER_SESSIONS} 根日线还对不上，"
            f"或过了 {ABANDON_AFTER_SESSIONS} 个交易日、行情源当天答复正常却仍然没有这一天，才作废。"
        )
    if card.voided:
        ledger.append(f"作废 {card.voided} 条（疑似拆股、行情源改过基准价或缺日线），不计入上面的命中率。")
    out.append(("判断台账", "\n".join(ledger)))

    out.append(
        (
            "怎么读",
            "区间由确定性代码按波动率计算，只说明价格可能落在哪里，不含涨跌方向。"
            "“80%” 是标称概率，旁边的回测数字是同一方法在该标的历史上的实际比例。"
            "5 日区间的回测样本逐日重叠（相邻两次共用 4 天），独立样本约为 N 的五分之一。",
        )
    )
    return out


def title(card: Card) -> str:
    stamp = card.generated_at.astimezone(BEIJING)
    return f"AlphaLoop 每日一卡 · {stamp:%Y-%m-%d %H:%M}（北京时间）"


def render_markdown(card: Card) -> str:
    parts = [f"# {title(card)}"]
    parts.extend(f"## {heading}\n\n{body}" for heading, body in sections(card))
    return "\n\n".join(parts) + "\n"


def feishu_payload(card: Card) -> dict:
    elements: list[dict] = []
    for heading, body in sections(card):
        if elements:
            elements.append({"tag": "hr"})
        elements.append({"tag": "markdown", "content": f"**{heading}**\n{body}"})
    return {
        "msg_type": "interactive",
        "card": {
            "config": {"wide_screen_mode": True},
            "header": {
                "title": {"tag": "plain_text", "content": title(card)},
                "template": "red" if card.alert else "blue",
            },
            "elements": elements,
        },
    }
