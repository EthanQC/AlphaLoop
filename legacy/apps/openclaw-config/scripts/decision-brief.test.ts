import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

import { migrate } from "../../../packages/shared-types/src/index.js";
import { buildDecisionBrief, persistDecisionBrief } from "./decision-brief.mjs";

function evaluation(id: string, relevanceScore: number, materialityScore: number, overrides: Record<string, unknown> = {}) {
  return {
    eventId: id,
    ownerId: "member_a",
    relevanceScore,
    materialityScore,
    direction: "unclear",
    confidence: "medium",
    affectedSymbols: ["NVDA.US"],
    matchedReasons: ["匹配标的池 NVDA.US"],
    whyShown: "匹配你的 NVDA.US 标的池",
    decisionHint: "watch",
    engineVersion: "decision-v1",
    evaluatedAt: "2026-08-25T12:00:00.000Z",
    title: `事件 ${id}`,
    ...overrides
  };
}

const baseInput = {
  ownerId: "member_a",
  marketDate: "2026-08-25",
  generatedAt: "2026-08-25T12:05:00.000Z",
  dataAsOf: "2026-08-25T12:00:00.000Z",
  sourceHealth: { finnhub: "ok", rsshub: "ok" },
  degradedReasons: [] as string[],
  evaluations: [] as Array<Record<string, unknown>>,
  risks: [] as Array<Record<string, unknown>>,
  todos: [] as Array<Record<string, unknown>>
};

describe("daily decision brief", () => {
  it("is quiet and concise when checks succeeded but nothing is material", () => {
    const brief = buildDecisionBrief(baseInput);

    expect(brief.status).toBe("quiet");
    expect(brief.headline).toBe("今日无新增动作");
    expect(brief.items).toEqual([]);
    expect(brief.summary.length).toBeLessThan(80);
  });

  it("shows at most the three highest-ranked admitted events", () => {
    const brief = buildDecisionBrief({
      ...baseInput,
      evaluations: [
        evaluation("low", 60, 50),
        evaluation("top", 95, 90, { direction: "bullish" }),
        evaluation("mid", 80, 70),
        evaluation("fourth", 70, 60),
        evaluation("archived", 20, 90, { whyShown: "" })
      ]
    });

    expect(brief.status).toBe("watch");
    expect(brief.items.filter((item) => item.kind === "event").map((item) => item.evidenceRefs[0])).toEqual([
      "top",
      "mid",
      "fourth"
    ]);
  });

  it("becomes action when an owner risk needs handling", () => {
    const brief = buildDecisionBrief({
      ...baseInput,
      risks: [{
        id: "risk_budget",
        title: "模拟盘预算接近 10% 上限",
        severity: "high",
        whyShown: "当前敞口已到 9.5%",
        actionHint: "暂停新增仓位",
        affectedSymbols: []
      }]
    });

    expect(brief.status).toBe("action");
    expect(brief.items).toEqual([
      expect.objectContaining({ kind: "risk", title: "模拟盘预算接近 10% 上限" })
    ]);
  });

  it("refuses to call a total source outage a quiet day", () => {
    expect(() => buildDecisionBrief({
      ...baseInput,
      sourceHealth: { finnhub: "failed", rsshub: "failed", longbridge: "failed" }
    })).toThrow(/所有基础事实源均不可用/u);
    expect(() => buildDecisionBrief({
      ...baseInput,
      sourceHealth: {}
    })).toThrow(/所有基础事实源均不可用/u);
  });

  it("persists the built brief through the shared atomic repository", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(db);
    db.prepare(`INSERT INTO members
      (id,email,display_name,risk_tags,stock_tags,show_performance,status,created_at)
      VALUES ('member_a','a@example.com','成员甲','[]','[]',1,'active','2026-08-25T00:00:00.000Z')`).run();

    const persisted = persistDecisionBrief(db, buildDecisionBrief(baseInput));

    expect(persisted).toEqual(expect.objectContaining({ ownerId: "member_a", status: "quiet" }));
    expect(db.prepare("SELECT COUNT(*) AS count FROM decision_briefs").get()).toEqual({ count: 1 });
  });
});
