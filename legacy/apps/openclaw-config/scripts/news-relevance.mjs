import { normalizeSymbol } from "./report-data.mjs";
import { NewsDecisionEvaluationRepository } from "../../../packages/shared-types/dist/index.js";

export const DEFAULT_RELEVANCE_THRESHOLD = 60;
export const DEFAULT_MATERIALITY_THRESHOLD = 40;
export const NEWS_DECISION_ENGINE_VERSION = "decision-v1";

const FED_RE = /美联储|联邦基金|fed\b|fomc|powell|鲍威尔|利率路径|降息|加息/iu;
const WAR_SANCTION_RE = /战争|制裁|出口管制|出口限制|军事冲突|封锁|停火|关税|trade war/iu;
const SYSTEMIC_FINANCE_RE = /(?:摩根大通|高盛|美国银行|花旗|大型银行|系统性金融|融资市场|美元流动性).*(?:风险|危机|收紧|挤兑|违约|流动性)|(?:流动性|融资市场).*(?:摩根大通|高盛|美国银行|花旗|大型银行)/iu;
const GOVERNMENT_POLICY_RE = /(?:美国|欧盟|中国|日本|英国|主要政府|监管机构).*(?:监管|政策|法案|调查|禁令|税率|补贴)/iu;
const MAJOR_CATALYST_RE = /财报|业绩|指引|监管|调查|产品发布|召回|并购|破产|违约/iu;
const DISASTER_RE = /地震|洪水|防汛|暴雨|台风|山火|泥石流/iu;
const LOCAL_SOCIAL_RE = /社区活动|宣传教育|某地发布|地方倡议|当地组织/iu;

/** @param {unknown} values */
function normalizeSymbols(values) {
  return new Set((Array.isArray(values) ? values : []).map(normalizeSymbol).filter(Boolean));
}

/** @param {Set<string>} haystack @param {string[]} needles */
function intersect(haystack, needles) {
  return needles.filter((symbol) => haystack.has(symbol));
}

/** @param {unknown} value */
function asRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

/** @param {unknown} value */
function text(value) {
  return String(value ?? "").replace(/\s+/gu, " ").trim();
}

/**
 * @param {Record<string, unknown>} event
 * @param {Record<string, unknown>} context
 * @param {{ownerId:string,evaluatedAt:string,engineVersion?:string}} options
 */
export function evaluateNewsForOwner(event, context, options) {
  const impact = asRecord(event.impact);
  const affected = Array.from(normalizeSymbols(impact.affected));
  const holdings = normalizeSymbols(context.holdings);
  const targets = normalizeSymbols(context.targets);
  const strategySymbols = normalizeSymbols(context.strategySymbols);
  const combinedText = `${text(event.titleZh ?? event.title)} ${text(event.summaryZh ?? event.summary)} ${text(impact.reason)}`;

  const heldMatches = intersect(holdings, affected);
  const targetMatches = intersect(targets, affected);
  const strategyMatches = intersect(strategySymbols, affected);
  const reasons = [];
  let relevanceScore = 5;
  let materialityScore = MAJOR_CATALYST_RE.test(combinedText) ? 60 : 25;

  if (heldMatches.length > 0) {
    relevanceScore = 95;
    materialityScore = Math.max(materialityScore, 80);
    reasons.push(`直接影响持仓 ${heldMatches.join("、")}`);
  }
  if (targetMatches.length > 0) {
    relevanceScore = Math.max(relevanceScore, 85);
    materialityScore = Math.max(materialityScore, 65);
    reasons.push(`匹配标的池 ${targetMatches.join("、")}`);
  }
  if (strategyMatches.length > 0) {
    relevanceScore = Math.max(relevanceScore, 80);
    materialityScore = Math.max(materialityScore, 60);
    reasons.push(`匹配已有策略或论点 ${strategyMatches.join("、")}`);
  }

  if (FED_RE.test(combinedText)) {
    relevanceScore = Math.max(relevanceScore, 75);
    materialityScore = Math.max(materialityScore, 90);
    reasons.push("美联储与利率路径可能系统性影响估值和风险偏好");
  }
  if (WAR_SANCTION_RE.test(combinedText)) {
    relevanceScore = Math.max(relevanceScore, 70);
    materialityScore = Math.max(materialityScore, 85);
    reasons.push("战争、制裁或贸易限制可能系统性影响市场与供应链");
  }
  if (SYSTEMIC_FINANCE_RE.test(combinedText)) {
    relevanceScore = Math.max(relevanceScore, 70);
    materialityScore = Math.max(materialityScore, 85);
    reasons.push("大型金融机构或融资市场出现系统性风险信号");
  }
  if (GOVERNMENT_POLICY_RE.test(combinedText) && MAJOR_CATALYST_RE.test(combinedText)) {
    relevanceScore = Math.max(relevanceScore, 65);
    materialityScore = Math.max(materialityScore, 70);
    reasons.push("主要政府或监管政策可能改变相关资产预期");
  }

  const hasDirectOrSystemicReason = reasons.length > 0;
  if (!hasDirectOrSystemicReason && (DISASTER_RE.test(combinedText) || LOCAL_SOCIAL_RE.test(combinedText))) {
    relevanceScore = Math.min(relevanceScore, 10);
    materialityScore = Math.min(materialityScore, 20);
  }

  const rawDirection = text(impact.direction);
  const direction = rawDirection === "bullish" || rawDirection === "bearish" || rawDirection === "mixed"
    ? rawDirection
    : "unclear";
  const confidence = heldMatches.length > 0 || targetMatches.length > 0
    ? "high"
    : hasDirectOrSystemicReason
      ? "medium"
      : "low";
  const whyShown = reasons.join("；");
  const admitted = relevanceScore >= DEFAULT_RELEVANCE_THRESHOLD
    && materialityScore >= DEFAULT_MATERIALITY_THRESHOLD
    && whyShown.length > 0;
  const decisionHint = admitted
    ? relevanceScore >= 85 && materialityScore >= 80 ? "action" : "watch"
    : "quiet";

  return {
    eventId: text(event.id ?? event.clusterKey),
    ownerId: options.ownerId,
    relevanceScore,
    materialityScore,
    direction,
    confidence,
    affectedSymbols: affected,
    matchedReasons: reasons,
    whyShown,
    decisionHint,
    engineVersion: options.engineVersion ?? NEWS_DECISION_ENGINE_VERSION,
    evaluatedAt: options.evaluatedAt
  };
}

/** @param {{relevanceScore:number,materialityScore:number,whyShown:string} | null | undefined} evaluation */
export function shouldShowEvaluation(evaluation) {
  return Boolean(
    evaluation
      && evaluation.relevanceScore >= DEFAULT_RELEVANCE_THRESHOLD
      && evaluation.materialityScore >= DEFAULT_MATERIALITY_THRESHOLD
      && text(evaluation.whyShown).length > 0
  );
}

/** @template T @param {T[]} values @returns {T[]} */
export function rankEvaluations(values) {
  return [...values].sort((left, right) => {
    const a = /** @type {any} */ (left);
    const b = /** @type {any} */ (right);
    return b.relevanceScore - a.relevanceScore
      || b.materialityScore - a.materialityScore
      || String(b.evaluatedAt).localeCompare(String(a.evaluatedAt))
      || String(a.eventId).localeCompare(String(b.eventId));
  });
}

/** @param {unknown} raw */
function positionSymbols(raw) {
  try {
    const rows = JSON.parse(String(raw ?? "[]"));
    return Array.isArray(rows)
      ? rows.map((row) => normalizeSymbol(row?.symbol)).filter(Boolean)
      : [];
  } catch {
    return [];
  }
}

/** @param {import("node:sqlite").DatabaseSync} db @param {string} ownerId */
function loadOwnerDecisionContext(db, ownerId) {
  const targets = db.prepare(`
    SELECT symbol FROM stock_analysis_targets
    WHERE active = 1 AND (owner_id = ? OR owner_id = '__legacy_shared__')
    ORDER BY symbol
  `).all(ownerId).map((row) => String(row.symbol));
  const thesisSymbols = db.prepare(`
    SELECT DISTINCT symbol FROM theses
    WHERE owner_id = ? AND status = 'active'
    ORDER BY symbol
  `).all(ownerId).map((row) => String(row.symbol));
  const disciplineTexts = db.prepare(`
    SELECT rule_text FROM discipline_rules
    WHERE owner_id = ? AND enabled = 1
    ORDER BY created_at DESC
  `).all(ownerId).map((row) => String(row.rule_text));
  const ownSnapshot = db.prepare(`
    SELECT positions FROM official_paper_snapshots
    WHERE owner_id = ? ORDER BY fetched_at DESC LIMIT 1
  `).get(ownerId);
  const fallbackSnapshot = ownSnapshot ?? db.prepare(`
    SELECT positions FROM official_paper_snapshots
    WHERE owner_id IS NULL ORDER BY fetched_at DESC LIMIT 1
  `).get();
  return {
    holdings: positionSymbols(fallbackSnapshot?.positions),
    targets,
    strategySymbols: thesisSymbols,
    disciplineTexts
  };
}

/**
 * @param {import("node:sqlite").DatabaseSync} db
 * @param {Record<string, unknown>[]} events
 * @param {{evaluatedAt?:string,engineVersion?:string}} options
 */
export function evaluateAndPersistNewsForOwners(db, events, options = {}) {
  const evaluatedAt = options.evaluatedAt ?? new Date().toISOString();
  const owners = db.prepare(`
    SELECT id FROM members
    WHERE status = 'active' AND id <> '__legacy_system__'
    ORDER BY id
  `).all().map((row) => String(row.id));
  const repository = new NewsDecisionEvaluationRepository(db);
  let evaluations = 0;
  let admitted = 0;

  for (const ownerId of owners) {
    const context = loadOwnerDecisionContext(db, ownerId);
    for (const event of events) {
      const evaluation = evaluateNewsForOwner(event, context, {
        ownerId,
        evaluatedAt,
        ...(options.engineVersion ? { engineVersion: options.engineVersion } : {})
      });
      repository.upsertEvaluation(evaluation);
      evaluations += 1;
      if (shouldShowEvaluation(evaluation)) {
        admitted += 1;
      }
    }
  }

  return { owners: owners.length, events: events.length, evaluations, admitted };
}
