import { createHash } from "node:crypto";

import { DecisionBriefRepository } from "../../../packages/shared-types/dist/index.js";
import { rankEvaluations, shouldShowEvaluation } from "./news-relevance.mjs";

function stableId(prefix, ...parts) {
  const digest = createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 20);
  return `${prefix}_${digest}`;
}

function sourceHealthIsTotalOutage(sourceHealth) {
  const values = Object.values(sourceHealth ?? {}).map((value) => String(value).toLowerCase());
  if (values.length === 0) {
    return false;
  }
  return !values.some((value) => value === "ok" || value === "healthy" || value === "available");
}

function mapEventItem(evaluation, rank, briefId) {
  return {
    id: stableId("decision_item", briefId, "event", String(rank), evaluation.eventId),
    kind: "event",
    rank,
    title: String(evaluation.title ?? "重要事件"),
    whyShown: evaluation.whyShown,
    affectedSymbols: evaluation.affectedSymbols ?? [],
    direction: evaluation.direction,
    confidence: evaluation.confidence,
    actionHint: String(evaluation.actionHint ?? (evaluation.decisionHint === "action" ? "需要检查是否调整" : "继续观察")),
    evidenceRefs: [evaluation.eventId]
  };
}

function mapOwnerItem(value, kind, rank, briefId) {
  return {
    id: stableId("decision_item", briefId, kind, String(rank), String(value.id ?? value.title)),
    kind,
    rank,
    title: String(value.title),
    whyShown: String(value.whyShown ?? ""),
    affectedSymbols: Array.isArray(value.affectedSymbols) ? value.affectedSymbols.map(String) : [],
    confidence: value.confidence === "low" || value.confidence === "high" ? value.confidence : "medium",
    actionHint: String(value.actionHint ?? ""),
    evidenceRefs: Array.isArray(value.evidenceRefs) ? value.evidenceRefs.map(String) : []
  };
}

/**
 * @param {{
 * ownerId:string,marketDate:string,generatedAt:string,dataAsOf?:string,
 * sourceHealth:Record<string,unknown>,degradedReasons:string[],
 * evaluations:Array<Record<string,any>>,risks:Array<Record<string,any>>,todos:Array<Record<string,any>>
 * }} input
 */
export function buildDecisionBrief(input) {
  if (sourceHealthIsTotalOutage(input.sourceHealth)) {
    throw new Error("所有基础事实源均不可用，不能把采集失败伪装成安静日。");
  }

  const briefId = stableId("decision_brief", input.ownerId, input.marketDate);
  const eventEvaluations = rankEvaluations(input.evaluations.filter(shouldShowEvaluation)).slice(0, 3);
  const eventItems = eventEvaluations.map((evaluation, index) => mapEventItem(evaluation, index, briefId));
  const riskItems = input.risks.map((risk, index) => mapOwnerItem(risk, "risk", index, briefId));
  const todoItems = input.todos.map((todo, index) => mapOwnerItem(todo, "todo", index, briefId));

  const actionRequired = eventEvaluations.some((value) => value.decisionHint === "action")
    || input.risks.some((value) => value.severity === "high")
    || input.todos.some((value) => value.severity === "high" || value.required === true);
  const status = actionRequired
    ? "action"
    : eventItems.length > 0 || riskItems.length > 0 || todoItems.length > 0
      ? "watch"
      : "quiet";
  const headline = status === "action"
    ? "今日有事项需要处理"
    : status === "watch"
      ? `今日有 ${eventItems.length + riskItems.length + todoItems.length} 项需要观察`
      : "今日无新增动作";
  const summary = status === "action"
    ? "请先处理风险与待办，再考虑新增模拟盘仓位。"
    : status === "watch"
      ? "已按持仓、标的池和系统性影响筛选，完整证据可在平台展开。"
      : "已检查持仓、标的池与系统性事件，当前没有需要调整的事项。";
  const confidence = input.degradedReasons.length > 0
    ? "low"
    : eventEvaluations.some((value) => value.confidence === "low")
      ? "medium"
      : "high";

  return {
    id: briefId,
    ownerId: input.ownerId,
    marketDate: input.marketDate,
    status,
    headline,
    summary,
    confidence,
    ...(input.dataAsOf ? { dataAsOf: input.dataAsOf } : {}),
    sourceHealth: input.sourceHealth,
    degradedReasons: input.degradedReasons,
    createdAt: input.generatedAt,
    items: [...eventItems, ...riskItems, ...todoItems]
  };
}

/** @param {import("node:sqlite").DatabaseSync} db @param {ReturnType<typeof buildDecisionBrief>} brief */
export function persistDecisionBrief(db, brief) {
  const repository = new DecisionBriefRepository(db);
  repository.replaceBrief(brief);
  return repository.getLatestForOwner(brief.ownerId);
}
