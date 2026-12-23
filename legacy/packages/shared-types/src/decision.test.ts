import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

import { migrate } from "./database.js";

function seededDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  migrate(db);
  db.prepare(`INSERT INTO members
    (id,email,display_name,risk_tags,stock_tags,show_performance,status,created_at)
    VALUES ('member_a','a@example.com','成员甲','[]','[]',1,'active','2026-08-25T00:00:00.000Z')`).run();
  db.prepare(`INSERT INTO news_events
    (id,cluster_key,title_zh,summary_zh,impact_direction,impact_affected,impact_reason,
     first_published_at,last_published_at,source_count,zh_source_count,created_at,updated_at)
    VALUES ('event_a','cluster:a','英伟达发布财报',NULL,'neutral','["NVDA.US"]',NULL,
     '2026-08-25T01:00:00.000Z','2026-08-25T01:00:00.000Z',1,1,
     '2026-08-25T01:00:00.000Z','2026-08-25T01:00:00.000Z')`).run();
  return db;
}

describe("owner decision repositories", () => {
  it("upserts one evaluation per event and owner without duplicating history", async () => {
    const { NewsDecisionEvaluationRepository } = await import("./decision.js");
    const db = seededDb();
    const repo = new NewsDecisionEvaluationRepository(db);

    repo.upsertEvaluation({
      eventId: "event_a",
      ownerId: "member_a",
      relevanceScore: 90,
      materialityScore: 80,
      direction: "mixed",
      confidence: "high",
      affectedSymbols: ["NVDA.US"],
      matchedReasons: ["持仓 NVDA.US"],
      whyShown: "直接影响你的 NVDA.US 持仓",
      decisionHint: "watch",
      engineVersion: "decision-v1",
      evaluatedAt: "2026-08-25T02:00:00.000Z"
    });
    repo.upsertEvaluation({
      eventId: "event_a",
      ownerId: "member_a",
      relevanceScore: 95,
      materialityScore: 85,
      direction: "bullish",
      confidence: "medium",
      affectedSymbols: ["NVDA.US"],
      matchedReasons: ["持仓 NVDA.US", "财报"],
      whyShown: "财报直接影响你的 NVDA.US 持仓",
      decisionHint: "action",
      engineVersion: "decision-v2",
      evaluatedAt: "2026-08-25T03:00:00.000Z"
    });

    expect(repo.listForOwner("member_a", { admittedOnly: false })).toEqual([
      expect.objectContaining({
        eventId: "event_a",
        relevanceScore: 95,
        materialityScore: 85,
        direction: "bullish",
        matchedReasons: ["持仓 NVDA.US", "财报"],
        engineVersion: "decision-v2"
      })
    ]);
  });

  it("replaces a same-day brief and its items atomically", async () => {
    const { DecisionBriefRepository } = await import("./decision.js");
    const db = seededDb();
    const repo = new DecisionBriefRepository(db);

    repo.replaceBrief({
      id: "brief_a",
      ownerId: "member_a",
      marketDate: "2026-08-25",
      status: "watch",
      headline: "今天重点观察英伟达财报",
      summary: "暂不调整仓位。",
      confidence: "medium",
      dataAsOf: "2026-08-25T03:00:00.000Z",
      sourceHealth: { finnhub: "ok" },
      degradedReasons: [],
      createdAt: "2026-08-25T03:05:00.000Z",
      items: [{
        id: "item_a",
        kind: "event",
        rank: 0,
        title: "英伟达发布财报",
        whyShown: "直接影响你的持仓",
        affectedSymbols: ["NVDA.US"],
        direction: "mixed",
        confidence: "medium",
        actionHint: "观察盘前指引",
        evidenceRefs: ["event_a"]
      }]
    });
    repo.replaceBrief({
      id: "brief_b",
      ownerId: "member_a",
      marketDate: "2026-08-25",
      status: "quiet",
      headline: "今日无新增动作",
      summary: "已检查持仓与系统性事件。",
      confidence: "high",
      dataAsOf: "2026-08-25T04:00:00.000Z",
      sourceHealth: { finnhub: "ok" },
      degradedReasons: [],
      createdAt: "2026-08-25T04:05:00.000Z",
      items: []
    });

    expect(repo.getLatestForOwner("member_a")).toEqual(expect.objectContaining({
      id: "brief_b",
      status: "quiet",
      items: []
    }));
    expect(db.prepare("SELECT COUNT(*) AS count FROM decision_briefs").get()).toEqual({ count: 1 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM decision_brief_items").get()).toEqual({ count: 0 });
  });

  it("records delivery lifecycle rows and detects a prior sent card", async () => {
    const { DecisionBriefRepository } = await import("./decision.js");
    const db = seededDb();
    const repo = new DecisionBriefRepository(db);

    repo.recordDelivery({ briefId: "brief_a", ownerId: "member_a", marketDate: "2026-08-25", status: "generated", createdAt: "2026-08-25T12:00:00.000Z" });
    expect(repo.wasSent("member_a", "2026-08-25")).toBe(false);
    repo.recordDelivery({ briefId: "brief_a", ownerId: "member_a", marketDate: "2026-08-25", status: "sent", messageId: "om_1", createdAt: "2026-08-25T12:00:01.000Z" });

    expect(repo.wasSent("member_a", "2026-08-25")).toBe(true);
    expect(repo.listDeliveries("member_a", "2026-08-25").map((entry) => entry.status)).toEqual(["generated", "sent"]);
  });
});
