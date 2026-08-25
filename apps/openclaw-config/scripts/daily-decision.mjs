#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  DecisionBriefRepository,
  composeDecisionBriefCard,
  loadLocalEnv,
  openTradingDatabase,
  resolveRuntimePaths,
  sendInteractiveCard
} from "../../../packages/shared-types/dist/index.js";
import { buildDecisionBrief, persistDecisionBrief } from "./decision-brief.mjs";
import { currentUsEasternTradingDay, isDecisionBriefSlot } from "./trading-schedule.mjs";

function parseJson(raw, fallback) {
  try {
    return raw === null || raw === undefined ? fallback : JSON.parse(String(raw));
  } catch {
    return fallback;
  }
}

function loadRecentEvaluations(db, ownerId, now) {
  const cutoff = new Date(now.getTime() - 36 * 60 * 60_000).toISOString();
  return db.prepare(`
    SELECT e.*, n.title_zh AS title
    FROM news_decision_evaluations e
    JOIN news_events n ON n.id = e.event_id
    WHERE e.owner_id = ? AND e.evaluated_at >= ?
    ORDER BY e.relevance_score DESC, e.materiality_score DESC, e.evaluated_at DESC, e.event_id ASC
  `).all(ownerId, cutoff).map((row) => ({
    eventId: String(row.event_id),
    ownerId: String(row.owner_id),
    relevanceScore: Number(row.relevance_score),
    materialityScore: Number(row.materiality_score),
    direction: String(row.direction),
    confidence: String(row.confidence),
    affectedSymbols: parseJson(row.affected_symbols, []),
    matchedReasons: parseJson(row.matched_reasons, []),
    whyShown: String(row.why_shown),
    decisionHint: String(row.decision_hint),
    engineVersion: String(row.engine_version),
    evaluatedAt: String(row.evaluated_at),
    title: String(row.title)
  }));
}

function loadOwnerRisks(db, ownerId, now) {
  const row = db.prepare(`
    SELECT paused_until, reason, weekly_loss_pct
    FROM circuit_breaker_state
    WHERE owner_id = ? AND paused_until > ?
  `).get(ownerId, now.toISOString());
  if (!row) {
    return [];
  }
  return [{
    id: `circuit:${ownerId}`,
    title: "模拟盘新增提案已熔断",
    severity: "high",
    whyShown: String(row.reason),
    actionHint: `暂停新增仓位至 ${String(row.paused_until)}`,
    affectedSymbols: []
  }];
}

function loadOwnerTodos(db, ownerId) {
  return db.prepare(`
    SELECT id, symbol, side, quantity, expires_at
    FROM proposals
    WHERE owner_id = ? AND status = 'pending'
    ORDER BY expires_at ASC
    LIMIT 5
  `).all(ownerId).map((row) => ({
    id: String(row.id),
    title: `待处理提案：${String(row.symbol)} ${String(row.side)} ${Number(row.quantity)}`,
    severity: "high",
    required: true,
    whyShown: `提案将在 ${String(row.expires_at)} 过期`,
    actionHint: "由本人批准、减半批准或拒绝",
    affectedSymbols: [String(row.symbol)]
  }));
}

function latestNewsTime(db) {
  const row = db.prepare("SELECT MAX(last_published_at) AS value FROM news_events").get();
  return row?.value ? String(row.value) : undefined;
}

/**
 * @param {{
 * db:import("node:sqlite").DatabaseSync,
 * now?:Date,
 * refreshFacts:()=>Promise<{sourceHealth?:Record<string,unknown>,degradedReasons?:string[]}>,
 * deliverCard?:(input:{ownerId:string,openId:string,brief:Record<string,any>,card:Record<string,any>})=>Promise<{ok:boolean,messageId?:string,error?:string}>
 * }} options
 */
export async function runDailyDecision(options) {
  const now = options.now ?? new Date();
  if (!isDecisionBriefSlot(now)) {
    return { ok: true, skipped: "not-decision-slot" };
  }

  const refresh = await options.refreshFacts();
  const marketDate = currentUsEasternTradingDay(now);
  const members = options.db.prepare(`
    SELECT id, feishu_open_id FROM members
    WHERE status = 'active' AND id <> '__legacy_system__'
    ORDER BY id
  `).all();
  const owners = [];
  let deliveryFailed = false;
  const deliveryRepository = new DecisionBriefRepository(options.db);
  const deliverCard = options.deliverCard ?? (async ({ openId, card }) => (
    sendInteractiveCard(card, { openId })
  ));
  for (const member of members) {
    const ownerId = String(member.id);
    const brief = buildDecisionBrief({
      ownerId,
      marketDate,
      generatedAt: now.toISOString(),
      dataAsOf: latestNewsTime(options.db),
      sourceHealth: refresh.sourceHealth ?? { scheduledReport: "ok" },
      degradedReasons: refresh.degradedReasons ?? [],
      evaluations: loadRecentEvaluations(options.db, ownerId, now),
      risks: loadOwnerRisks(options.db, ownerId, now),
      todos: loadOwnerTodos(options.db, ownerId)
    });
    const persisted = persistDecisionBrief(options.db, brief);
    if (!persisted) {
      throw new Error(`决策简报持久化后无法回读：${ownerId}/${marketDate}`);
    }
    deliveryRepository.recordDelivery({
      briefId: persisted.id,
      ownerId,
      marketDate,
      status: "generated",
      createdAt: now.toISOString()
    });

    if (deliveryRepository.wasSent(ownerId, marketDate)) {
      deliveryRepository.recordDelivery({
        briefId: persisted.id,
        ownerId,
        marketDate,
        status: "skipped",
        reason: "already-sent",
        createdAt: new Date(now.getTime() + 1).toISOString()
      });
      owners.push({ ownerId, status: persisted.status, itemCount: persisted.items.length, delivery: "skipped" });
      continue;
    }

    const openId = member.feishu_open_id ? String(member.feishu_open_id).trim() : "";
    if (!openId) {
      const reason = "member has no feishu_open_id";
      deliveryRepository.recordDelivery({
        briefId: persisted.id,
        ownerId,
        marketDate,
        status: "skipped",
        reason,
        createdAt: new Date(now.getTime() + 1).toISOString()
      });
      owners.push({ ownerId, status: persisted.status, itemCount: persisted.items.length, delivery: "skipped", deliveryReason: reason });
      continue;
    }

    const card = composeDecisionBriefCard(persisted, process.env.PLATFORM_PUBLIC_BASE_URL);
    let delivery;
    try {
      delivery = await deliverCard({ ownerId, openId, brief: persisted, card });
    } catch (error) {
      delivery = { ok: false, error: String(error?.message ?? error) };
    }
    if (delivery.ok) {
      deliveryRepository.recordDelivery({
        briefId: persisted.id,
        ownerId,
        marketDate,
        status: "sent",
        messageId: delivery.messageId,
        createdAt: new Date(now.getTime() + 1).toISOString()
      });
      owners.push({ ownerId, status: persisted.status, itemCount: persisted.items.length, delivery: "sent" });
    } else {
      const reason = String(delivery.error ?? "Feishu decision card send failed");
      deliveryRepository.recordDelivery({
        briefId: persisted.id,
        ownerId,
        marketDate,
        status: "failed",
        reason,
        createdAt: new Date(now.getTime() + 1).toISOString()
      });
      deliveryFailed = true;
      owners.push({ ownerId, status: persisted.status, itemCount: persisted.items.length, delivery: "failed", deliveryReason: reason });
    }
  }
  return { ok: !deliveryFailed, marketDate, owners };
}

export function parseScheduledReportRefreshOutput(stdout) {
  const lines = String(stdout ?? "").split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const parsed = JSON.parse(lines[index]);
      if (
        parsed?.prepared === true
        && parsed.sourceHealth
        && typeof parsed.sourceHealth === "object"
        && !Array.isArray(parsed.sourceHealth)
        && Array.isArray(parsed.degradedReasons)
      ) {
        return {
          sourceHealth: parsed.sourceHealth,
          degradedReasons: parsed.degradedReasons.map(String)
        };
      }
    } catch {
      // A report collector may write diagnostics before the final envelope.
    }
  }
  throw new Error("日报事实刷新没有返回源级健康证据，拒绝生成可能伪装成安静日的决策简报。");
}

function refreshFactsWithScheduledReport(repoRoot, marketDate) {
  const script = resolve(repoRoot, "apps/openclaw-config/scripts/scheduled-report.mjs");
  const result = spawnSync(process.execPath, [script, "daily", "prepare", marketDate], {
    cwd: repoRoot,
    env: process.env,
    encoding: "utf8",
    timeout: 45 * 60_000
  });
  if (result.status !== 0) {
    const detail = String(result.stderr || result.stdout || `exit ${result.status}`).trim().slice(-1200);
    throw new Error(`日报事实刷新失败：${detail}`);
  }
  return parseScheduledReportRefreshOutput(result.stdout);
}

const isMainModule = process.argv[1]
  ? resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  : false;

if (isMainModule) {
  const repoRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
  loadLocalEnv(repoRoot);
  const now = new Date();
  const paths = resolveRuntimePaths(repoRoot);
  const db = openTradingDatabase(paths.dbPath);
  try {
    const result = await runDailyDecision({
      db,
      now,
      refreshFacts: async () => refreshFactsWithScheduledReport(repoRoot, currentUsEasternTradingDay(now))
    });
    console.log(JSON.stringify(result));
    if (!result.ok) {
      process.exitCode = 1;
    }
  } finally {
    db.close();
  }
}
