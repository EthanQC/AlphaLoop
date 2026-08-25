import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

import { migrate, NewsDecisionEvaluationRepository } from "../../../packages/shared-types/src/index.js";
import { runDailyDecision } from "./daily-decision.mjs";

function dbWithMember(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  migrate(db);
  db.prepare(`INSERT INTO members
    (id,email,display_name,risk_tags,stock_tags,show_performance,status,created_at)
    VALUES ('member_a','a@example.com','成员甲','[]','[]',1,'active','2026-08-25T00:00:00.000Z')`).run();
  return db;
}

describe("scheduled daily decision", () => {
  it("skips the non-due candidate slot without refreshing data", async () => {
    const db = dbWithMember();
    let refreshCalls = 0;

    const result = await runDailyDecision({
      db,
      now: new Date("2026-08-25T13:00:00.000Z"),
      refreshFacts: async () => {
        refreshCalls += 1;
        return { sourceHealth: { scheduledReport: "ok" } };
      }
    });

    expect(result).toEqual({ ok: true, skipped: "not-decision-slot" });
    expect(refreshCalls).toBe(0);
  });

  it("refreshes facts and persists one owner brief at the due slot", async () => {
    const db = dbWithMember();

    const result = await runDailyDecision({
      db,
      now: new Date("2026-08-25T12:00:00.000Z"),
      refreshFacts: async () => {
        db.prepare(`INSERT INTO news_events
          (id,cluster_key,title_zh,summary_zh,impact_direction,impact_affected,impact_reason,
           first_published_at,last_published_at,source_count,zh_source_count,created_at,updated_at)
          VALUES ('event_a','cluster:a','英伟达公布财报','上调指引','bullish','["NVDA.US"]','财报',
           '2026-08-25T10:00:00.000Z','2026-08-25T10:00:00.000Z',1,1,
           '2026-08-25T10:00:00.000Z','2026-08-25T10:00:00.000Z')`).run();
        new NewsDecisionEvaluationRepository(db).upsertEvaluation({
          eventId: "event_a",
          ownerId: "member_a",
          relevanceScore: 90,
          materialityScore: 80,
          direction: "bullish",
          confidence: "high",
          affectedSymbols: ["NVDA.US"],
          matchedReasons: ["匹配标的池 NVDA.US"],
          whyShown: "直接影响你的 NVDA.US",
          decisionHint: "action",
          engineVersion: "decision-v1",
          evaluatedAt: "2026-08-25T11:55:00.000Z"
        });
        return { sourceHealth: { scheduledReport: "ok", finnhub: "ok" } };
      }
    });

    expect(result).toEqual({
      ok: true,
      marketDate: "2026-08-25",
      owners: [{ ownerId: "member_a", status: "action", itemCount: 1 }]
    });
    expect(db.prepare("SELECT status, headline FROM decision_briefs WHERE owner_id='member_a'").get()).toEqual({
      status: "action",
      headline: "今日有事项需要处理"
    });
  });
});
