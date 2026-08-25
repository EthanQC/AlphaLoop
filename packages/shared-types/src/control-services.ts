import type { DatabaseSync } from "node:sqlite";

import { normalizeSymbol, ProposalRepository, type NewProposal } from "./database.js";
import { createId, type Proposal } from "./domain.js";

type Clock = () => string;

function systemNow(): string {
  return new Date().toISOString();
}

function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec("BEGIN IMMEDIATE;");
  try {
    const value = work();
    db.exec("COMMIT;");
    return value;
  } catch (error) {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // Preserve the mutation failure.
    }
    throw error;
  }
}

function audit(db: DatabaseSync, actorId: string, action: string, payload: Record<string, unknown>, at: string): void {
  const strategyMemory = action.startsWith("strategy.") || /^(thesis|card|rule) /u.test(action);
  db.prepare(`INSERT INTO audit_log (id,category,action,payload,created_at) VALUES (?, ?, ?, ?, ?)`)
    .run(
      createId("audit"),
      strategyMemory ? "strategy_memory" : "control",
      action,
      JSON.stringify(strategyMemory ? { ...payload, ownerId: actorId } : { actorId, ...payload }),
      Date.parse(at)
    );
}

function requiredText(value: unknown, label: string, max = 500): string {
  const text = String(value ?? "").trim();
  if (!text) {
    throw new Error(`${label}不能为空。`);
  }
  if (text.length > max) {
    throw new Error(`${label}不能超过 ${max} 个字符。`);
  }
  return text;
}

function controlSymbol(value: unknown): string {
  const symbol = normalizeSymbol(value);
  if (!symbol || !/^(?:\.[A-Z0-9.-]+|[A-Z0-9][A-Z0-9.-]*\.[A-Z]{2,4})$/u.test(symbol)) {
    throw new Error(`标的格式不正确：${String(value ?? "")}`);
  }
  return symbol;
}

export interface WatchlistTarget {
  symbol: string;
  ownerId: string;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

function mapTarget(row: Record<string, unknown>): WatchlistTarget {
  return {
    symbol: String(row.symbol),
    ownerId: String(row.owner_id),
    active: Number(row.active) === 1,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  };
}

export class WatchlistService {
  constructor(private readonly db: DatabaseSync, private readonly now: Clock = systemNow) {}

  list(actorId: string): WatchlistTarget[] {
    return (this.db.prepare(`SELECT * FROM stock_analysis_targets WHERE owner_id=? ORDER BY active DESC, updated_at DESC, symbol`)
      .all(actorId) as Array<Record<string, unknown>>).map(mapTarget);
  }

  add(actorId: string, rawSymbol: string): WatchlistTarget {
    const symbol = controlSymbol(rawSymbol);
    const at = this.now();
    return transaction(this.db, () => {
      const existing = this.db.prepare(`SELECT * FROM stock_analysis_targets WHERE owner_id=? AND symbol=?`).get(actorId, symbol) as Record<string, unknown> | undefined;
      if (!existing || Number(existing.active) !== 1) {
        const count = Number((this.db.prepare(`SELECT COUNT(*) AS count FROM stock_analysis_targets WHERE owner_id=? AND active=1`).get(actorId) as { count: number }).count);
        if (count >= 20) {
          throw new Error("每位成员最多保留 20 个启用中的关注标的。");
        }
      }
      this.db.prepare(`INSERT INTO stock_analysis_targets (symbol,owner_id,active,created_at,updated_at)
        VALUES (?,?,1,?,?) ON CONFLICT(symbol,owner_id) DO UPDATE SET active=1,updated_at=excluded.updated_at`)
        .run(symbol, actorId, at, at);
      audit(this.db, actorId, "watchlist.add", { symbol }, at);
      return mapTarget(this.db.prepare(`SELECT * FROM stock_analysis_targets WHERE owner_id=? AND symbol=?`).get(actorId, symbol) as Record<string, unknown>);
    });
  }

  pause(actorId: string, rawSymbol: string): WatchlistTarget {
    return this.setActive(actorId, rawSymbol, false, "watchlist.pause");
  }

  resume(actorId: string, rawSymbol: string): WatchlistTarget {
    return this.setActive(actorId, rawSymbol, true, "watchlist.resume");
  }

  remove(actorId: string, rawSymbol: string): void {
    const symbol = controlSymbol(rawSymbol);
    const at = this.now();
    transaction(this.db, () => {
      const result = this.db.prepare(`DELETE FROM stock_analysis_targets WHERE owner_id=? AND symbol=?`).run(actorId, symbol);
      if (Number(result.changes) !== 1) {
        throw new Error(`未找到属于当前成员的关注标的 ${symbol}。`);
      }
      audit(this.db, actorId, "watchlist.remove", { symbol }, at);
    });
  }

  private setActive(actorId: string, rawSymbol: string, active: boolean, action: string): WatchlistTarget {
    const symbol = controlSymbol(rawSymbol);
    const at = this.now();
    return transaction(this.db, () => {
      if (active) {
        const current = this.db.prepare(`SELECT active FROM stock_analysis_targets WHERE owner_id=? AND symbol=?`).get(actorId, symbol) as { active?: unknown } | undefined;
        if (!current) {
          throw new Error(`未找到属于当前成员的关注标的 ${symbol}。`);
        }
        if (Number(current.active) !== 1) {
          const count = Number((this.db.prepare(`SELECT COUNT(*) AS count FROM stock_analysis_targets WHERE owner_id=? AND active=1`).get(actorId) as { count: number }).count);
          if (count >= 20) {
            throw new Error("每位成员最多保留 20 个启用中的关注标的。");
          }
        }
      }
      const result = this.db.prepare(`UPDATE stock_analysis_targets SET active=?,updated_at=? WHERE owner_id=? AND symbol=?`)
        .run(active ? 1 : 0, at, actorId, symbol);
      if (Number(result.changes) !== 1) {
        throw new Error(`未找到属于当前成员的关注标的 ${symbol}。`);
      }
      audit(this.db, actorId, action, { symbol }, at);
      return mapTarget(this.db.prepare(`SELECT * FROM stock_analysis_targets WHERE owner_id=? AND symbol=?`).get(actorId, symbol) as Record<string, unknown>);
    });
  }
}

export type AlertRuleType = "daily_move" | "unrealized_pnl" | "spike_5m" | "exposure";
export type AlertDirection = "both" | "up" | "down";
export type AlertFrequency = "once_daily" | "continuous";

export interface AlertRuleRecord {
  id: string;
  ownerId: string;
  symbol: string;
  ruleType: AlertRuleType;
  threshold: number;
  direction: AlertDirection;
  frequency: AlertFrequency;
  hysteresis: number;
  enabled: boolean;
  createdAt: string;
  removedAt: string | null;
}

const ALERT_HYSTERESIS: Record<AlertRuleType, number> = {
  daily_move: 0.5,
  unrealized_pnl: 0.5,
  spike_5m: 0.3,
  exposure: 0.01
};

function mapAlert(row: Record<string, unknown>): AlertRuleRecord {
  return {
    id: String(row.id),
    ownerId: String(row.owner_id),
    symbol: String(row.symbol),
    ruleType: String(row.rule_type) as AlertRuleType,
    threshold: Number(row.threshold),
    direction: String(row.direction) as AlertDirection,
    frequency: String(row.frequency) as AlertFrequency,
    hysteresis: Number(row.hysteresis),
    enabled: Number(row.enabled) === 1,
    createdAt: String(row.created_at),
    removedAt: row.removed_at === null || row.removed_at === undefined ? null : String(row.removed_at)
  };
}

export class AlertRuleService {
  constructor(private readonly db: DatabaseSync, private readonly now: Clock = systemNow) {}

  list(actorId: string): AlertRuleRecord[] {
    return (this.db.prepare(`SELECT * FROM alert_rules WHERE owner_id=? ORDER BY removed_at IS NOT NULL, created_at DESC`).all(actorId) as Array<Record<string, unknown>>).map(mapAlert);
  }

  create(actorId: string, input: { symbol: string; ruleType: AlertRuleType; threshold: number; direction: AlertDirection; frequency: AlertFrequency; hysteresis?: number }): AlertRuleRecord {
    const symbol = controlSymbol(input.symbol);
    if (!(["daily_move", "unrealized_pnl", "spike_5m", "exposure"] as string[]).includes(input.ruleType)) {
      throw new Error("提醒类型不受支持。");
    }
    if (!(["both", "up", "down"] as string[]).includes(input.direction)) {
      throw new Error("提醒方向不受支持。");
    }
    if (!(["once_daily", "continuous"] as string[]).includes(input.frequency)) {
      throw new Error("提醒频率不受支持。");
    }
    const threshold = Number(input.threshold);
    const hysteresis = Number(input.hysteresis ?? ALERT_HYSTERESIS[input.ruleType]);
    if (!(threshold > 0)) {
      throw new Error("提醒阈值必须为正数。");
    }
    if (hysteresis < 0 || threshold <= hysteresis) {
      throw new Error(`提醒阈值必须大于滞回值 ${hysteresis}。`);
    }
    const at = this.now();
    return transaction(this.db, () => {
      const watched = this.db.prepare(`SELECT 1 FROM stock_analysis_targets WHERE owner_id=? AND symbol=? AND active=1`).get(actorId, symbol);
      if (!watched) {
        throw new Error(`请先把 ${symbol} 加入当前成员的关注列表。`);
      }
      const count = Number((this.db.prepare(`SELECT COUNT(*) AS count FROM alert_rules WHERE owner_id=? AND symbol=? AND rule_type=? AND removed_at IS NULL`).get(actorId, symbol, input.ruleType) as { count: number }).count);
      if (count >= 10) {
        throw new Error(`同一标的同一类型最多保留 10 条提醒。`);
      }
      const id = createId("alert_rule");
      this.db.prepare(`INSERT INTO alert_rules
        (id,owner_id,symbol,rule_type,threshold,direction,frequency,hysteresis,enabled,created_at,removed_at)
        VALUES (?,?,?,?,?,?,?,?,1,?,NULL)`)
        .run(id, actorId, symbol, input.ruleType, threshold, input.direction, input.frequency, hysteresis, at);
      audit(this.db, actorId, "alert.create", { ruleId: id, symbol, ruleType: input.ruleType }, at);
      return this.requireOwned(actorId, id);
    });
  }

  pause(actorId: string, ruleId: string): AlertRuleRecord {
    return this.setEnabled(actorId, ruleId, false);
  }

  resume(actorId: string, ruleId: string): AlertRuleRecord {
    const current = this.requireOwned(actorId, ruleId);
    if (current.removedAt) {
      throw new Error("已移除的提醒不能恢复，请新建一条。");
    }
    return this.setEnabled(actorId, ruleId, true);
  }

  remove(actorId: string, ruleId: string): AlertRuleRecord {
    const at = this.now();
    return transaction(this.db, () => {
      this.requireOwned(actorId, ruleId);
      this.db.prepare(`UPDATE alert_rules SET enabled=0,removed_at=COALESCE(removed_at,?) WHERE id=? AND owner_id=?`).run(at, ruleId, actorId);
      audit(this.db, actorId, "alert.remove", { ruleId }, at);
      return this.requireOwned(actorId, ruleId);
    });
  }

  private setEnabled(actorId: string, ruleId: string, enabled: boolean): AlertRuleRecord {
    const at = this.now();
    return transaction(this.db, () => {
      this.requireOwned(actorId, ruleId);
      this.db.prepare(`UPDATE alert_rules SET enabled=? WHERE id=? AND owner_id=?`).run(enabled ? 1 : 0, ruleId, actorId);
      audit(this.db, actorId, enabled ? "alert.resume" : "alert.pause", { ruleId }, at);
      return this.requireOwned(actorId, ruleId);
    });
  }

  private requireOwned(actorId: string, ruleId: string): AlertRuleRecord {
    const row = this.db.prepare(`SELECT * FROM alert_rules WHERE id=?`).get(ruleId) as Record<string, unknown> | undefined;
    if (!row) {
      throw new Error(`未找到提醒 ${ruleId}。`);
    }
    if (String(row.owner_id) !== actorId) {
      throw new Error(`无权操作其他成员的提醒 ${ruleId}。`);
    }
    return mapAlert(row);
  }
}

export type StrategyVisibility = "system" | "public";
export type DisciplineEnforcement = "hard" | "proposal_check" | "self";

function rowToCamel(row: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [key.replace(/_([a-z])/gu, (_match, letter: string) => letter.toUpperCase()), value]));
}

export class StrategyService {
  constructor(private readonly db: DatabaseSync, private readonly now: Clock = systemNow) {}

  createRule(actorId: string, input: { ruleText: string; enforcement: DisciplineEnforcement; linkedStrategy?: string }): Record<string, unknown> {
    const ruleText = requiredText(input.ruleText, "规则");
    if (!(["hard", "proposal_check", "self"] as string[]).includes(input.enforcement)) {
      throw new Error("规则强度不受支持。");
    }
    const at = this.now();
    return transaction(this.db, () => {
      const id = createId("discipline_rule");
      this.db.prepare(`INSERT INTO discipline_rules (id,owner_id,rule_text,enforcement,linked_strategy,enabled,created_at,disabled_at)
        VALUES (?,?,?,?,?,1,?,NULL)`).run(id, actorId, ruleText, input.enforcement, input.linkedStrategy ?? null, at);
      audit(this.db, actorId, "strategy.rule.create", { ruleId: id }, at);
      return rowToCamel(this.db.prepare(`SELECT * FROM discipline_rules WHERE id=?`).get(id) as Record<string, unknown>);
    });
  }

  setRuleEnabled(actorId: string, ruleId: string, enabled: boolean): Record<string, unknown> {
    const at = this.now();
    return transaction(this.db, () => {
      this.requireOwner("discipline_rules", actorId, ruleId, "纪律规则");
      this.db.prepare(`UPDATE discipline_rules SET enabled=?,disabled_at=? WHERE id=? AND owner_id=?`)
        .run(enabled ? 1 : 0, enabled ? null : at, ruleId, actorId);
      audit(this.db, actorId, enabled ? "strategy.rule.enable" : "strategy.rule.disable", { ruleId }, at);
      const result = rowToCamel(this.db.prepare(`SELECT * FROM discipline_rules WHERE id=?`).get(ruleId) as Record<string, unknown>);
      result.enabled = Number(result.enabled) === 1;
      return result;
    });
  }

  createCard(actorId: string, input: { name: string; scene?: string; entryCondition?: string; riskControl?: string; exitRule?: string; visibility?: StrategyVisibility }): Record<string, unknown> {
    const name = requiredText(input.name, "策略卡名称", 120);
    const visibility = input.visibility ?? "system";
    this.assertVisibility(visibility);
    const at = this.now();
    return transaction(this.db, () => {
      const id = createId("strategy_card");
      this.db.prepare(`INSERT INTO strategy_cards
        (id,owner_id,name,scene,entry_condition,risk_control,exit_rule,status,visibility,memory_slug,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,'active',?,NULL,?,?)`)
        .run(id, actorId, name, input.scene ?? null, input.entryCondition ?? null, input.riskControl ?? null, input.exitRule ?? null, visibility, at, at);
      audit(this.db, actorId, "strategy.card.create", { cardId: id }, at);
      return rowToCamel(this.db.prepare(`SELECT * FROM strategy_cards WHERE id=?`).get(id) as Record<string, unknown>);
    });
  }

  setCardVisibility(actorId: string, cardId: string, visibility: StrategyVisibility): Record<string, unknown> {
    this.assertVisibility(visibility);
    return this.updateOwned(
      "strategy_cards",
      "策略卡",
      actorId,
      cardId,
      "visibility",
      visibility,
      `card ${visibility === "public" ? "promote" : "demote"}`,
      { cardId }
    );
  }

  setCardStatus(actorId: string, cardId: string, status: "active" | "paused" | "retired"): Record<string, unknown> {
    if (!(["active", "paused", "retired"] as string[]).includes(status)) {
      throw new Error("策略卡状态不受支持。");
    }
    return this.updateOwned("strategy_cards", "策略卡", actorId, cardId, "status", status, "strategy.card.status", { cardId, status });
  }

  createThesis(actorId: string, input: { symbol: string; direction: "bull" | "bear" | "neutral"; targetLow?: number; targetHigh?: number; invalidationPrice?: number; bullPoints?: string[]; bearPoints?: string[]; visibility?: StrategyVisibility }): Record<string, unknown> {
    const symbol = controlSymbol(input.symbol);
    if (!(["bull", "bear", "neutral"] as string[]).includes(input.direction)) {
      throw new Error("论点方向不受支持。");
    }
    const visibility = input.visibility ?? "system";
    this.assertVisibility(visibility);
    const at = this.now();
    return transaction(this.db, () => {
      const id = createId("thesis");
      this.db.prepare(`INSERT INTO theses
        (id,owner_id,symbol,direction,target_low,target_high,invalidation_price,visibility,status,memory_slug,created_at,updated_at,bull_points,bear_points)
        VALUES (?,?,?,?,?,?,?,?, 'active',NULL,?,?,?,?)`)
        .run(id, actorId, symbol, input.direction, input.targetLow ?? null, input.targetHigh ?? null, input.invalidationPrice ?? null, visibility, at, at, JSON.stringify(input.bullPoints ?? []), JSON.stringify(input.bearPoints ?? []));
      audit(this.db, actorId, "strategy.thesis.create", { thesisId: id, symbol }, at);
      return rowToCamel(this.db.prepare(`SELECT * FROM theses WHERE id=?`).get(id) as Record<string, unknown>);
    });
  }

  setThesisVisibility(actorId: string, thesisId: string, visibility: StrategyVisibility): Record<string, unknown> {
    this.assertVisibility(visibility);
    return this.updateOwned(
      "theses",
      "论点",
      actorId,
      thesisId,
      "visibility",
      visibility,
      `thesis ${visibility === "public" ? "promote" : "demote"}`,
      { thesisId }
    );
  }

  appendThesisJudgment(actorId: string, thesisId: string, input: { note: string; source: string }): Record<string, unknown> {
    const note = requiredText(input.note, "判断", 1000);
    const source = requiredText(input.source, "来源", 120);
    const at = this.now();
    return transaction(this.db, () => {
      this.requireOwner("theses", actorId, thesisId, "论点");
      const id = createId("thesis_hist");
      this.db.prepare(`INSERT INTO thesis_history (id,thesis_id,note,source,created_at) VALUES (?,?,?,?,?)`).run(id, thesisId, note, source, at);
      audit(this.db, actorId, "strategy.thesis.judgment", { thesisId, judgmentId: id }, at);
      return { id, thesisId, note, source, createdAt: at };
    });
  }

  private updateOwned(table: "strategy_cards" | "theses", label: string, actorId: string, id: string, column: "visibility" | "status", value: string, action: string, auditPayload: Record<string, unknown>): Record<string, unknown> {
    const at = this.now();
    return transaction(this.db, () => {
      this.requireOwner(table, actorId, id, label);
      this.db.prepare(`UPDATE ${table} SET ${column}=?,updated_at=? WHERE id=? AND owner_id=?`).run(value, at, id, actorId);
      audit(this.db, actorId, action, auditPayload, at);
      return rowToCamel(this.db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id) as Record<string, unknown>);
    });
  }

  private requireOwner(table: "discipline_rules" | "strategy_cards" | "theses", actorId: string, id: string, label: string): void {
    const row = this.db.prepare(`SELECT owner_id FROM ${table} WHERE id=?`).get(id) as { owner_id?: unknown } | undefined;
    if (!row) {
      throw new Error(`未找到${label} ${id}。`);
    }
    if (String(row.owner_id) !== actorId) {
      throw new Error(`无权操作其他成员的${label} ${id}。`);
    }
  }

  private assertVisibility(visibility: string): void {
    if (visibility !== "system" && visibility !== "public") {
      throw new Error("可见范围只能是 system 或 public。");
    }
  }
}

export interface ProposalDraftInput {
  symbol: string;
  side: NewProposal["side"];
  quantity: number;
  orderType: string;
  limitPrice?: number;
  reason: string;
  invalidation?: string;
  stopLoss?: number;
  budgetImpact?: number;
  strategyRef?: string;
}

export class ProposalDraftService {
  constructor(private readonly db: DatabaseSync, private readonly now: () => Date = () => new Date()) {}

  create(actorId: string, input: ProposalDraftInput): Proposal {
    const symbol = controlSymbol(input.symbol);
    if (input.side !== "buy" && input.side !== "sell") {
      throw new Error("提案方向只能是 buy 或 sell。");
    }
    const quantity = Number(input.quantity);
    if (!(quantity > 0) || !Number.isFinite(quantity)) {
      throw new Error("提案数量必须为正数。");
    }
    const orderType = String(input.orderType).trim().toLowerCase();
    if (orderType !== "market" && orderType !== "limit") {
      throw new Error("提案订单类型只能是 market 或 limit。");
    }
    if (orderType === "limit" && !(Number(input.limitPrice) > 0)) {
      throw new Error("限价提案必须提供正数限价。");
    }
    const reason = requiredText(input.reason, "提案理由", 1000);
    const now = this.now();
    const at = now.toISOString();
    return transaction(this.db, () => {
      const breaker = this.db.prepare(`SELECT paused_until,reason FROM circuit_breaker_state WHERE owner_id=? AND paused_until>?`).get(actorId, at) as Record<string, unknown> | undefined;
      if (breaker) {
        throw new Error(`模拟盘提案已熔断至 ${String(breaker.paused_until)}：${String(breaker.reason)}`);
      }
      const expiresAt = new Date(now.getTime() + 24 * 60 * 60_000).toISOString();
      const proposal = new ProposalRepository(this.db).create({
        ownerId: actorId,
        symbol,
        side: input.side,
        quantity,
        orderType,
        ...(input.limitPrice === undefined ? {} : { limitPrice: Number(input.limitPrice) }),
        reason,
        evidence: [],
        ...(input.strategyRef ? { strategyRef: input.strategyRef } : {}),
        disciplineReport: [],
        ...(input.invalidation ? { invalidation: input.invalidation } : {}),
        ...(input.stopLoss === undefined ? {} : { stopLoss: Number(input.stopLoss) }),
        ...(input.budgetImpact === undefined ? {} : { budgetImpact: Number(input.budgetImpact) }),
        confidence: "medium",
        expiresAt
      });
      audit(this.db, actorId, "proposal.draft.create", {
        proposalId: proposal.id,
        symbol,
        side: input.side,
        quantity,
        orderType
      }, at);
      return proposal;
    });
  }
}
