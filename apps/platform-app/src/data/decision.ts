import type { DatabaseSync } from "node:sqlite";

import {
  DecisionBriefRepository,
  type DecisionBrief,
  type DecisionBriefItemInput
} from "@packages/shared-types";

export interface TodayDecision extends DecisionBrief {
  events: DecisionBriefItemInput[];
  risks: DecisionBriefItemInput[];
  todos: DecisionBriefItemInput[];
}

export function loadTodayDecision(db: DatabaseSync, ownerId: string): TodayDecision | null {
  const brief = new DecisionBriefRepository(db).getLatestForOwner(ownerId);
  if (!brief) {
    return null;
  }
  return {
    ...brief,
    events: brief.items.filter((item) => item.kind === "event"),
    risks: brief.items.filter((item) => item.kind === "risk"),
    todos: brief.items.filter((item) => item.kind === "todo")
  };
}
