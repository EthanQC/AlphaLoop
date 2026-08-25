import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

import { DecisionBriefRepository, migrate } from "@packages/shared-types";
import { loadTodayDecision } from "./decision.js";

describe("Today decision read model", () => {
  it("returns only the requested owner's latest brief with ranked sections", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(db);
    const insert = db.prepare(`INSERT INTO members
      (id,email,display_name,risk_tags,stock_tags,show_performance,status,created_at)
      VALUES (?,?,?,'[]','[]',1,'active','2026-08-25T00:00:00.000Z')`);
    insert.run("member_a", "a@example.com", "成员甲");
    insert.run("member_b", "b@example.com", "成员乙");
    const repo = new DecisionBriefRepository(db);
    repo.replaceBrief({
      id: "brief_a",
      ownerId: "member_a",
      marketDate: "2026-08-25",
      status: "watch",
      headline: "今日有 1 项需要观察",
      summary: "查看英伟达财报。",
      confidence: "high",
      dataAsOf: "2026-08-25T12:00:00.000Z",
      sourceHealth: { finnhub: "ok" },
      degradedReasons: [],
      createdAt: "2026-08-25T12:05:00.000Z",
      items: [{
        id: "item_a",
        kind: "event",
        rank: 0,
        title: "英伟达公布财报",
        whyShown: "直接影响你的 NVDA.US",
        affectedSymbols: ["NVDA.US"],
        direction: "mixed",
        confidence: "high",
        actionHint: "观察盘前指引",
        evidenceRefs: ["event_a"]
      }]
    });

    expect(loadTodayDecision(db, "member_a")).toEqual(expect.objectContaining({
      ownerId: "member_a",
      headline: "今日有 1 项需要观察",
      events: [expect.objectContaining({ title: "英伟达公布财报" })],
      risks: [],
      todos: []
    }));
    expect(loadTodayDecision(db, "member_b")).toBeNull();
  });
});
