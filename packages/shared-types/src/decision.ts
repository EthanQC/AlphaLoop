import type { DatabaseSync } from "node:sqlite";

import { createId } from "./domain.js";

export type DecisionDirection = "bullish" | "bearish" | "mixed" | "unclear";
export type DecisionConfidence = "low" | "medium" | "high";
export type DecisionBriefStatus = "action" | "watch" | "quiet";
export type DecisionBriefItemKind = "event" | "risk" | "todo";
export type DecisionBriefDeliveryStatus = "generated" | "sent" | "skipped" | "failed";

export interface NewsDecisionEvaluationInput {
  eventId: string;
  ownerId: string;
  relevanceScore: number;
  materialityScore: number;
  direction: DecisionDirection;
  confidence: DecisionConfidence;
  affectedSymbols: string[];
  matchedReasons: string[];
  whyShown: string;
  decisionHint: DecisionBriefStatus;
  engineVersion: string;
  evaluatedAt: string;
}

export interface NewsDecisionEvaluation extends NewsDecisionEvaluationInput {}

export interface DecisionBriefItemInput {
  id: string;
  kind: DecisionBriefItemKind;
  rank: number;
  title: string;
  whyShown: string;
  affectedSymbols: string[];
  direction?: DecisionDirection;
  confidence: DecisionConfidence;
  actionHint: string;
  evidenceRefs: string[];
}

export interface DecisionBriefInput {
  id: string;
  ownerId: string;
  marketDate: string;
  status: DecisionBriefStatus;
  headline: string;
  summary: string;
  confidence: DecisionConfidence;
  dataAsOf?: string;
  sourceHealth: Record<string, unknown>;
  degradedReasons: string[];
  createdAt: string;
  items: DecisionBriefItemInput[];
}

export interface DecisionBrief extends DecisionBriefInput {}

export interface DecisionBriefDelivery {
  id: string;
  briefId: string;
  ownerId: string;
  marketDate: string;
  status: DecisionBriefDeliveryStatus;
  messageId?: string;
  reason?: string;
  createdAt: string;
}

function parseJson<T>(raw: unknown, fallback: T): T {
  try {
    return raw === null || raw === undefined ? fallback : JSON.parse(String(raw)) as T;
  } catch {
    return fallback;
  }
}

function stringify(value: unknown): string {
  return JSON.stringify(value ?? null);
}

function mapEvaluation(row: Record<string, unknown>): NewsDecisionEvaluation {
  return {
    eventId: String(row.event_id),
    ownerId: String(row.owner_id),
    relevanceScore: Number(row.relevance_score),
    materialityScore: Number(row.materiality_score),
    direction: String(row.direction) as DecisionDirection,
    confidence: String(row.confidence) as DecisionConfidence,
    affectedSymbols: parseJson<string[]>(row.affected_symbols, []),
    matchedReasons: parseJson<string[]>(row.matched_reasons, []),
    whyShown: String(row.why_shown),
    decisionHint: String(row.decision_hint) as DecisionBriefStatus,
    engineVersion: String(row.engine_version),
    evaluatedAt: String(row.evaluated_at)
  };
}

export class NewsDecisionEvaluationRepository {
  constructor(private readonly db: DatabaseSync) {}

  upsertEvaluation(input: NewsDecisionEvaluationInput): void {
    this.db.prepare(`
      INSERT INTO news_decision_evaluations
        (event_id, owner_id, relevance_score, materiality_score, direction, confidence,
         affected_symbols, matched_reasons, why_shown, decision_hint, engine_version, evaluated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(event_id, owner_id) DO UPDATE SET
        relevance_score = excluded.relevance_score,
        materiality_score = excluded.materiality_score,
        direction = excluded.direction,
        confidence = excluded.confidence,
        affected_symbols = excluded.affected_symbols,
        matched_reasons = excluded.matched_reasons,
        why_shown = excluded.why_shown,
        decision_hint = excluded.decision_hint,
        engine_version = excluded.engine_version,
        evaluated_at = excluded.evaluated_at
    `).run(
      input.eventId,
      input.ownerId,
      input.relevanceScore,
      input.materialityScore,
      input.direction,
      input.confidence,
      stringify(input.affectedSymbols),
      stringify(input.matchedReasons),
      input.whyShown,
      input.decisionHint,
      input.engineVersion,
      input.evaluatedAt
    );
  }

  listForOwner(ownerId: string, options: { admittedOnly?: boolean; limit?: number } = {}): NewsDecisionEvaluation[] {
    const admittedOnly = options.admittedOnly ?? true;
    const limit = Math.max(1, Math.trunc(options.limit ?? 100));
    const rows = this.db.prepare(`
      SELECT * FROM news_decision_evaluations
      WHERE owner_id = ?
        ${admittedOnly ? "AND relevance_score >= 60 AND materiality_score >= 40" : ""}
      ORDER BY relevance_score DESC, materiality_score DESC, evaluated_at DESC, event_id ASC
      LIMIT ?
    `).all(ownerId, limit) as Array<Record<string, unknown>>;
    return rows.map(mapEvaluation);
  }
}

function mapBriefItem(row: Record<string, unknown>): DecisionBriefItemInput {
  return {
    id: String(row.id),
    kind: String(row.kind) as DecisionBriefItemKind,
    rank: Number(row.rank),
    title: String(row.title),
    whyShown: String(row.why_shown),
    affectedSymbols: parseJson<string[]>(row.affected_symbols_json, []),
    ...(row.direction === null || row.direction === undefined
      ? {}
      : { direction: String(row.direction) as DecisionDirection }),
    confidence: String(row.confidence) as DecisionConfidence,
    actionHint: String(row.action_hint),
    evidenceRefs: parseJson<string[]>(row.evidence_refs_json, [])
  };
}

export class DecisionBriefRepository {
  constructor(private readonly db: DatabaseSync) {}

  replaceBrief(input: DecisionBriefInput): void {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const previous = this.db.prepare(`
        SELECT id FROM decision_briefs WHERE owner_id = ? AND market_date = ?
      `).get(input.ownerId, input.marketDate) as { id?: unknown } | undefined;
      if (previous?.id) {
        this.db.prepare("DELETE FROM decision_briefs WHERE id = ?").run(String(previous.id));
      }

      this.db.prepare(`
        INSERT INTO decision_briefs
          (id, owner_id, market_date, status, headline, summary, confidence, data_as_of,
           source_health_json, degraded_reasons_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        input.id,
        input.ownerId,
        input.marketDate,
        input.status,
        input.headline,
        input.summary,
        input.confidence,
        input.dataAsOf ?? null,
        stringify(input.sourceHealth),
        stringify(input.degradedReasons),
        input.createdAt
      );

      const insertItem = this.db.prepare(`
        INSERT INTO decision_brief_items
          (id, brief_id, kind, rank, title, why_shown, affected_symbols_json,
           direction, confidence, action_hint, evidence_refs_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const item of input.items) {
        insertItem.run(
          item.id,
          input.id,
          item.kind,
          item.rank,
          item.title,
          item.whyShown,
          stringify(item.affectedSymbols),
          item.direction ?? null,
          item.confidence,
          item.actionHint,
          stringify(item.evidenceRefs)
        );
      }
      this.db.exec("COMMIT;");
    } catch (error) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {
        // Preserve the write failure that caused the rollback.
      }
      throw error;
    }
  }

  getLatestForOwner(ownerId: string): DecisionBrief | null {
    const row = this.db.prepare(`
      SELECT * FROM decision_briefs
      WHERE owner_id = ?
      ORDER BY market_date DESC, created_at DESC
      LIMIT 1
    `).get(ownerId) as Record<string, unknown> | undefined;
    if (!row) {
      return null;
    }
    const items = this.db.prepare(`
      SELECT * FROM decision_brief_items WHERE brief_id = ? ORDER BY kind, rank, id
    `).all(String(row.id)) as Array<Record<string, unknown>>;
    return {
      id: String(row.id),
      ownerId: String(row.owner_id),
      marketDate: String(row.market_date),
      status: String(row.status) as DecisionBriefStatus,
      headline: String(row.headline),
      summary: String(row.summary),
      confidence: String(row.confidence) as DecisionConfidence,
      ...(row.data_as_of === null || row.data_as_of === undefined ? {} : { dataAsOf: String(row.data_as_of) }),
      sourceHealth: parseJson<Record<string, unknown>>(row.source_health_json, {}),
      degradedReasons: parseJson<string[]>(row.degraded_reasons_json, []),
      createdAt: String(row.created_at),
      items: items.map(mapBriefItem)
    };
  }

  recordDelivery(input: Omit<DecisionBriefDelivery, "id">): DecisionBriefDelivery {
    const delivery: DecisionBriefDelivery = { id: createId("decision_delivery"), ...input };
    this.db.prepare(`
      INSERT INTO decision_brief_deliveries
        (id, brief_id, owner_id, market_date, status, message_id, reason, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      delivery.id,
      delivery.briefId,
      delivery.ownerId,
      delivery.marketDate,
      delivery.status,
      delivery.messageId ?? null,
      delivery.reason ?? null,
      delivery.createdAt
    );
    return delivery;
  }

  wasSent(ownerId: string, marketDate: string): boolean {
    const row = this.db.prepare(`
      SELECT 1 AS value FROM decision_brief_deliveries
      WHERE owner_id = ? AND market_date = ? AND status = 'sent'
      LIMIT 1
    `).get(ownerId, marketDate) as { value?: unknown } | undefined;
    return row?.value === 1;
  }

  listDeliveries(ownerId: string, marketDate: string): DecisionBriefDelivery[] {
    const rows = this.db.prepare(`
      SELECT * FROM decision_brief_deliveries
      WHERE owner_id = ? AND market_date = ?
      ORDER BY rowid ASC
    `).all(ownerId, marketDate) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      briefId: String(row.brief_id),
      ownerId: String(row.owner_id),
      marketDate: String(row.market_date),
      status: String(row.status) as DecisionBriefDeliveryStatus,
      ...(row.message_id === null || row.message_id === undefined ? {} : { messageId: String(row.message_id) }),
      ...(row.reason === null || row.reason === undefined ? {} : { reason: String(row.reason) }),
      createdAt: String(row.created_at)
    }));
  }
}
