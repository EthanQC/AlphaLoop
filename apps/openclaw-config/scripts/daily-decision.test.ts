import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

import { migrate, NewsDecisionEvaluationRepository } from "../../../packages/shared-types/src/index.js";
import { parseScheduledReportRefreshOutput, runDailyDecision } from "./daily-decision.mjs";

function dbWithMember(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  migrate(db);
  db.prepare(`INSERT INTO members
    (id,email,feishu_open_id,display_name,risk_tags,stock_tags,show_performance,status,created_at)
    VALUES ('member_a','a@example.com','ou_member_a','成员甲','[]','[]',1,'active','2026-08-25T00:00:00.000Z')`).run();
  return db;
}

describe("scheduled daily decision", () => {
  it("reads the real source-health envelope from a noisy scheduled-report subprocess", () => {
    expect(parseScheduledReportRefreshOutput([
      "collector diagnostic",
      JSON.stringify({
        prepared: true,
        path: "/repo/reports/daily/2026-08-25.md",
        sourceHealth: { finnhub: "failed", "rsshub-cls": "ok" },
        degradedReasons: ["Finnhub 读取失败"]
      })
    ].join("\n"))).toEqual({
      sourceHealth: { finnhub: "failed", "rsshub-cls": "ok" },
      degradedReasons: ["Finnhub 读取失败"]
    });
    expect(() => parseScheduledReportRefreshOutput("/repo/reports/daily/2026-08-25.md\n")).toThrow(/源级健康/u);
  });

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
    const delivered: Array<{ ownerId: string; openId: string; title: string }> = [];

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
      },
      deliverCard: async ({ ownerId, openId, card }) => {
        delivered.push({ ownerId, openId, title: card.title });
        return { ok: true, messageId: "om_daily_1" };
      }
    });

    expect(result).toEqual({
      ok: true,
      marketDate: "2026-08-25",
      owners: [{ ownerId: "member_a", status: "action", itemCount: 1, delivery: "sent" }]
    });
    expect(delivered).toEqual([{ ownerId: "member_a", openId: "ou_member_a", title: "今日决策 · 需要处理" }]);
    expect(db.prepare(`SELECT status, message_id FROM decision_brief_deliveries ORDER BY rowid`).all()).toEqual([
      { status: "generated", message_id: null },
      { status: "sent", message_id: "om_daily_1" }
    ]);
    expect(db.prepare("SELECT status, headline FROM decision_briefs WHERE owner_id='member_a'").get()).toEqual({
      status: "action",
      headline: "今日有事项需要处理"
    });
  });

  it("does not send a second card for the same owner and market date", async () => {
    const db = dbWithMember();
    let sends = 0;
    const run = () => runDailyDecision({
      db,
      now: new Date("2026-08-25T12:00:00.000Z"),
      refreshFacts: async () => ({ sourceHealth: { scheduledReport: "ok" } }),
      deliverCard: async () => {
        sends += 1;
        return { ok: true, messageId: `om_${sends}` };
      }
    });

    expect((await run()).owners?.[0]?.delivery).toBe("sent");
    expect((await run()).owners?.[0]?.delivery).toBe("skipped");
    expect(sends).toBe(1);
    expect(db.prepare(`SELECT status FROM decision_brief_deliveries ORDER BY rowid`).all()).toEqual([
      { status: "generated" },
      { status: "sent" },
      { status: "generated" },
      { status: "skipped" }
    ]);
  });

  it("records a failed delivery and returns a failed envelope", async () => {
    const db = dbWithMember();
    const result = await runDailyDecision({
      db,
      now: new Date("2026-08-25T12:00:00.000Z"),
      refreshFacts: async () => ({ sourceHealth: { scheduledReport: "ok" } }),
      deliverCard: async () => ({ ok: false, error: "fake Feishu outage" })
    });

    expect(result.ok).toBe(false);
    expect(result.owners?.[0]).toEqual(expect.objectContaining({ delivery: "failed", deliveryReason: "fake Feishu outage" }));
    expect(db.prepare(`SELECT status, reason FROM decision_brief_deliveries WHERE status='failed'`).get()).toEqual({
      status: "failed",
      reason: "fake Feishu outage"
    });
  });
});
