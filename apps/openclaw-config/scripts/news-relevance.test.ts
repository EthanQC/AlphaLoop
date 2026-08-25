import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  DEFAULT_RELEVANCE_THRESHOLD,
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
});
