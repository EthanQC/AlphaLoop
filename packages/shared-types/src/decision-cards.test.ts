import { describe, expect, it } from "vitest";

import type { DecisionBrief } from "./decision.js";
import { composeDecisionBriefCard } from "./decision-cards.js";

function brief(status: DecisionBrief["status"]): DecisionBrief {
  return {
    id: `brief_${status}`,
    ownerId: "member_a",
    marketDate: "2026-08-25",
    status,
    headline: status === "quiet" ? "今日无新增动作" : "今日有事项需要处理",
    summary: status === "quiet" ? "已检查持仓与系统性事件。" : "先处理风险，再观察盘前变化。",
    confidence: status === "action" ? "high" : "medium",
    dataAsOf: "2026-08-25T11:55:00.000Z",
    sourceHealth: { scheduledReport: "ok" },
    degradedReasons: [],
    createdAt: "2026-08-25T12:00:00.000Z",
    items: Array.from({ length: 5 }, (_, index) => ({
      id: `item_${index}`,
      kind: index === 0 ? "risk" as const : "event" as const,
      rank: index,
      title: `变化 ${index + 1}`,
      whyShown: `原因 ${index + 1}`,
      affectedSymbols: ["NVDA.US"],
      direction: "mixed" as const,
      confidence: "medium" as const,
      actionHint: `动作 ${index + 1}`,
      evidenceRefs: [`event_${index}`]
    }))
  };
}

describe("daily decision Feishu card", () => {
  it.each([
    ["action", "需要处理"],
    ["watch", "重点观察"],
    ["quiet", "平静日"]
  ] as const)("renders the %s state without recomputing the brief", (status, label) => {
    const card = composeDecisionBriefCard(brief(status), "https://alpha.example/");

    expect(card.title).toContain(label);
    expect(card.lines).toContain("市场日：2026-08-25");
    expect(card.lines).toContain("数据时间：2026-08-25 19:55（北京时间）");
    expect(card.url).toEqual({ text: "打开今日", href: "https://alpha.example/" });
  });

  it("caps important changes at three and keeps why/action separate", () => {
    const card = composeDecisionBriefCard(brief("watch"), "https://alpha.example");

    expect(card.lines.filter((line) => line.startsWith("变化 "))).toHaveLength(3);
    expect(card.lines).toContain("为什么给你看：原因 1");
    expect(card.lines).toContain("建议：动作 1");
    expect(card.lines.join("\n")).not.toContain("变化 4");
  });

  it("discloses degraded inputs and omits an unusable link", () => {
    const value = brief("watch");
    value.degradedReasons = ["Finnhub 超时", "英文源不可用"];
    const card = composeDecisionBriefCard(value, "not-a-url");

    expect(card.lines).toContain("数据降级：Finnhub 超时；英文源不可用");
    expect(card.url).toBeUndefined();
  });
});
