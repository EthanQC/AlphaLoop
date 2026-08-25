import type { InteractiveCard } from "./notifications.js";
import { buildTodayDeepLink } from "./deep-links.js";
import type { DecisionBrief, DecisionBriefItemInput } from "./decision.js";

const STATUS_LABELS: Record<DecisionBrief["status"], string> = {
  action: "需要处理",
  watch: "重点观察",
  quiet: "平静日"
};

function formatBeijing(iso: string | undefined): string {
  if (!iso) {
    return "暂无可靠数据时间";
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "暂无可靠数据时间";
  }
  const parts = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).formatToParts(date);
  const value = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${value.year}-${value.month}-${value.day} ${value.hour}:${value.minute}（北京时间）`;
}

function itemLines(item: DecisionBriefItemInput, index: number): string[] {
  const symbols = item.affectedSymbols.length > 0 ? ` · ${item.affectedSymbols.join("、")}` : "";
  return [
    `变化 ${index + 1}：${item.title}${symbols}`,
    `为什么给你看：${item.whyShown}`,
    `建议：${item.actionHint}`
  ];
}

/** Render the persisted brief verbatim; this layer never recomputes a verdict. */
export function composeDecisionBriefCard(brief: DecisionBrief, baseUrl?: string): InteractiveCard {
  const lines = [
    `市场日：${brief.marketDate}`,
    `数据时间：${formatBeijing(brief.dataAsOf)}`,
    brief.headline,
    brief.summary
  ];

  brief.items.slice(0, 3).forEach((item, index) => lines.push(...itemLines(item, index)));
  if (brief.degradedReasons.length > 0) {
    lines.push(`数据降级：${brief.degradedReasons.join("；")}`);
  }
  lines.push("仅供决策辅助；实盘不会自动下单，任何真实资金操作均须本人确认。");

  const href = buildTodayDeepLink(baseUrl);
  return {
    title: `今日决策 · ${STATUS_LABELS[brief.status]}`,
    lines,
    ...(href ? { url: { text: "打开今日", href } } : {})
  };
}
