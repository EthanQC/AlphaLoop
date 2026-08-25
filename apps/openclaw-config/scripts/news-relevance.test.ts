import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

import { migrate, NewsDecisionEvaluationRepository } from "../../../packages/shared-types/src/index.js";

import {
  DEFAULT_RELEVANCE_THRESHOLD,
  evaluateAndPersistNewsForOwners,
  evaluateNewsForOwner,
  rankEvaluations,
  shouldShowEvaluation
} from "./news-relevance.mjs";

interface Sample {
  name: string;
  event: Record<string, unknown>;
  context: Record<string, unknown>;
  minRelevance?: number;
  maxRelevance?: number;
  admitted: boolean;
}

const samples = JSON.parse(readFileSync(fileURLToPath(new URL("./__fixtures__/news-relevance-samples.json", import.meta.url)), "utf8")) as Sample[];

describe("personal news relevance", () => {
  for (const sample of samples) {
    it(sample.name, () => {
      const evaluation = evaluateNewsForOwner(sample.event, sample.context, {
        ownerId: "member_a",
        evaluatedAt: "2026-08-25T12:00:00.000Z"
      });

      if (sample.minRelevance !== undefined) {
        expect(evaluation.relevanceScore).toBeGreaterThanOrEqual(sample.minRelevance);
      }
      if (sample.maxRelevance !== undefined) {
        expect(evaluation.relevanceScore).toBeLessThanOrEqual(sample.maxRelevance);
      }
      expect(shouldShowEvaluation(evaluation)).toBe(sample.admitted);
      if (sample.admitted) {
        expect(evaluation.whyShown.length).toBeGreaterThan(0);
      }
    });
  }

  it("does not reward a bullish label over an owner-relevant unclear event", () => {
    const ranked = rankEvaluations([
      {
        eventId: "irrelevant-bullish",
        ownerId: "member_a",
        relevanceScore: 10,
        materialityScore: 20,
        direction: "bullish",
        confidence: "medium",
        affectedSymbols: [],
        matchedReasons: [],
        whyShown: "",
        decisionHint: "quiet",
        engineVersion: "decision-v1",
        evaluatedAt: "2026-08-25T12:00:00.000Z"
      },
      {
        eventId: "relevant-unclear",
        ownerId: "member_a",
        relevanceScore: DEFAULT_RELEVANCE_THRESHOLD,
        materialityScore: 70,
        direction: "unclear",
        confidence: "medium",
        affectedSymbols: ["NVDA.US"],
        matchedReasons: ["持仓 NVDA.US"],
        whyShown: "直接影响你的 NVDA.US 持仓",
        decisionHint: "watch",
        engineVersion: "decision-v1",
        evaluatedAt: "2026-08-25T11:00:00.000Z"
      }
    ]);

    expect(ranked.map((value) => value.eventId)).toEqual(["relevant-unclear", "irrelevant-bullish"]);
  });

  it("persists different decisions for two owners against the same shared event", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(db);
    const insertMember = db.prepare(`INSERT INTO members
      (id,email,display_name,risk_tags,stock_tags,show_performance,status,created_at)
      VALUES (?,?,?,'[]','[]',1,'active','2026-08-25T00:00:00.000Z')`);
    insertMember.run("member_a", "a@example.com", "成员甲");
    insertMember.run("member_b", "b@example.com", "成员乙");
    const insertTarget = db.prepare(`INSERT INTO stock_analysis_targets
      (symbol,owner_id,active,created_at,updated_at)
      VALUES (?,?,1,'2026-08-25T00:00:00.000Z','2026-08-25T00:00:00.000Z')`);
    insertTarget.run("NVDA.US", "member_a");
    insertTarget.run("AMZN.US", "member_b");
    db.prepare(`INSERT INTO news_events
      (id,cluster_key,title_zh,summary_zh,impact_direction,impact_affected,impact_reason,
       first_published_at,last_published_at,source_count,zh_source_count,created_at,updated_at)
      VALUES ('event_nvda','cluster:nvda','英伟达发布财报','管理层上调指引','bullish','["NVDA.US"]','财报',
       '2026-08-25T10:00:00.000Z','2026-08-25T10:00:00.000Z',1,1,
       '2026-08-25T10:00:00.000Z','2026-08-25T10:00:00.000Z')`).run();

    const result = evaluateAndPersistNewsForOwners(db, [{
      id: "event_nvda",
      titleZh: "英伟达发布财报",
      summaryZh: "管理层上调指引",
      impact: { direction: "bullish", affected: ["NVDA.US"], reason: "财报" },
      lastPublishedAt: "2026-08-25T10:00:00.000Z"
    }], { evaluatedAt: "2026-08-25T12:00:00.000Z" });

    expect(result).toEqual({ owners: 2, events: 1, evaluations: 2, admitted: 1 });
    const repo = new NewsDecisionEvaluationRepository(db);
    expect(repo.listForOwner("member_a", { admittedOnly: true })).toHaveLength(1);
    expect(repo.listForOwner("member_b", { admittedOnly: true })).toHaveLength(0);
    expect(repo.listForOwner("member_b", { admittedOnly: false })).toEqual([
      expect.objectContaining({ eventId: "event_nvda", decisionHint: "quiet" })
    ]);
  });
});
