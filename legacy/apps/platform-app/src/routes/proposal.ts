/**
 * Proposal detail page (Task 7): `GET /proposal/<id>`. Identity-gated like
 * every route past Task 3, PLUS a second, independent ownership check on top
 * of identity (plan Task 7, req §1.9: "仅本人可见自己的提案详情").
 *
 * ACCESS ORDER IS LOAD-BEARING (plan Task 7 explicit requirement - "先查行、
 * 比 owner、再渲染"):
 *   1. Resolve the row FIRST, by id alone, no owner filter in the query.
 *   2. No row at all -> 404.
 *   3. Row exists AND `owner_id !== viewer.id` -> 403 (render/forbidden.ts's
 *      shared page) - a DIFFERENT status code from 404 on purpose (req §7:
 *      "被拒" must be distinguishable from "not found", so a non-owner
 *      probing ids can't use the status code to learn whether an id exists
 *      at all... except that here it CAN, by design: the plan explicitly
 *      calls for 403, not a privacy-preserving 404-for-everything. See the
 *      plan's own worked example: "A 本人 → 404【空库】仍非 403" - the two
 *      codes are meant to disagree, not to be indistinguishable.).
 *   4. Row exists AND `owner_id === viewer.id` -> render the full page.
 *
 * `proposals` is still empty on the deployed mini (measured 2026-07-30:
 * `SELECT COUNT(*) FROM proposals` = 0), so every real id 404s there today.
 * That is NOT because the write path is unshipped - proposals.mjs's `create`
 * has shipped and the Feishu control agent can call it - it is because nothing
 * generates proposals on a schedule yet, so no one has created one. The 403
 * code path must exist and be exercised with seeded rows in tests regardless
 * (plan: "空表 ...仍必须真实存在并测试").
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";

import {
  methodNotAllowed,
  OfficialPaperOrderLifecycleRepository,
  type Member,
  type OfficialPaperOrderLifecycle
} from "@packages/shared-types";

import { renderUnauthorizedPage, resolveIdentity } from "../identity.js";
import { renderEmptyState } from "../render/empty-state.js";
import { describeDataInstant, formatBeijingDateTime } from "../render/format.js";
import { html, joinHtml, trustedHtml, type Html } from "../render/html.js";
import { renderForbiddenPage } from "../render/forbidden.js";
import { renderPage } from "../render/layout.js";

export interface ProposalRouteDeps {
  db: DatabaseSync;
  /** Injectable clock for deterministic tests; defaults to wall clock. */
  now?: () => Date;
}

// Chinese labels for the proposals.status CHECK constraint's full value set
// (packages/shared-types database.ts) - covers all 7 values the schema
// actually allows; the archived req doc's "五态" (待审批/已批准·已成交/已拒绝/
// 已过期/熔断暂停) describes the user-facing GROUPING, not a literal 5-value
// enum. `executed` is execution-service completion, not broker fill proof.
const STATUS_LABELS: Record<string, { label: string; pillClass: string; style?: string }> = {
  pending: { label: "待审批", pillClass: "pill warn" },
  approved: { label: "已批准", pillClass: "pill ok" },
  approved_half: { label: "部分批准", pillClass: "pill ok" },
  executed: { label: "已提交券商 / 已执行", pillClass: "pill ok" },
  rejected: { label: "已拒绝", pillClass: "pill", style: "background:var(--card2);color:var(--sub)" },
  expired: { label: "已过期", pillClass: "pill", style: "background:var(--card2);color:var(--sub)" },
  failed: { label: "熔断暂停", pillClass: "pill", style: "background:var(--down);color:#fff" }
};

function sendHtml(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(body)
  });
  res.end(body);
}

function currentNow(deps: ProposalRouteDeps): Date {
  return deps.now ? deps.now() : new Date();
}

function requireIdentity(req: IncomingMessage, res: ServerResponse, db: DatabaseSync, nonce: string): Member | null {
  const member = resolveIdentity(req, db);
  if (!member) {
    sendHtml(res, 401, renderUnauthorizedPage(nonce));
    return null;
  }
  return member;
}

// ---------------------------------------------------------------------------
// Data loading
// ---------------------------------------------------------------------------

interface ProposalDetailRow {
  id: string;
  ownerId: string;
  symbol: string;
  side: string;
  quantity: number;
  orderType: string;
  limitPrice: number | null;
  reason: string;
  evidence: unknown;
  strategyRef: string | null;
  disciplineReport: unknown;
  invalidation: string | null;
  stopLoss: number | null;
  budgetImpact: number | null;
  confidence: string | null;
  status: string;
  decidedAt: string | null;
  decidedBy: string | null;
  consumedAt: string | null;
  outcome: string | null;
  createdAt: string;
  expiresAt: string;
}

/** Best-effort JSON parse for the evidence/discipline_report TEXT columns
 * (both `NOT NULL DEFAULT '[]'` per the schema, but still parsed
 * defensively) - malformed JSON renders as an empty array rather than
 * throwing and 500ing the whole page. */
function parseJsonColumn(raw: unknown): unknown {
  try {
    return JSON.parse(String(raw));
  } catch {
    return [];
  }
}

function loadProposalById(db: DatabaseSync, id: string): ProposalDetailRow | null {
  const row = db.prepare(`SELECT * FROM proposals WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
  if (!row) {
    return null;
  }
  return {
    id: String(row.id),
    ownerId: String(row.owner_id),
    symbol: String(row.symbol),
    side: String(row.side),
    quantity: Number(row.quantity),
    orderType: String(row.order_type),
    limitPrice: row.limit_price === null || row.limit_price === undefined ? null : Number(row.limit_price),
    reason: String(row.reason),
    evidence: parseJsonColumn(row.evidence),
    strategyRef: row.strategy_ref === null || row.strategy_ref === undefined ? null : String(row.strategy_ref),
    disciplineReport: parseJsonColumn(row.discipline_report),
    invalidation: row.invalidation === null || row.invalidation === undefined ? null : String(row.invalidation),
    stopLoss: row.stop_loss === null || row.stop_loss === undefined ? null : Number(row.stop_loss),
    budgetImpact: row.budget_impact === null || row.budget_impact === undefined ? null : Number(row.budget_impact),
    confidence: row.confidence === null || row.confidence === undefined ? null : String(row.confidence),
    status: String(row.status),
    decidedAt: row.decided_at === null || row.decided_at === undefined ? null : String(row.decided_at),
    decidedBy: row.decided_by === null || row.decided_by === undefined ? null : String(row.decided_by),
    consumedAt: row.consumed_at === null || row.consumed_at === undefined ? null : String(row.consumed_at),
    outcome: row.outcome === null || row.outcome === undefined ? null : String(row.outcome),
    createdAt: String(row.created_at),
    expiresAt: String(row.expires_at)
  };
}

// ---------------------------------------------------------------------------
// 404 page
// ---------------------------------------------------------------------------

function renderNotFoundPage(member: Member, nonce: string, now: Date): string {
  const body = html`<div class="bento">
    <section class="card w2 dt-w4">
      <h2>未找到</h2>
      <p style="font-size:13px;color:var(--sub)">该提案不存在。</p>
    </section>
  </div>`;
  return renderPage({
    title: "未找到",
    nav: "paper",
    member: { displayName: member.displayName },
    freshness: "最新",
    dataAsOf: null,
    degraded: [],
    bodyHtml: body,
    nonce,
    now
  });
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function resolveDisplayStatus(status: string, lifecycle: OfficialPaperOrderLifecycle | null): { label: string; pillClass: string; style?: string } {
  if (!lifecycle) return STATUS_LABELS[status] ?? { label: status, pillClass: "pill warn" };
  const broker = lifecycle.brokerStatus.toLowerCase();
  const stage = lifecycle.lifecycleStage.toLowerCase();
  if (stage === "filled" || broker === "filled") return { label: "已成交", pillClass: "pill ok" };
  if (broker.includes("partial")) return { label: "部分成交", pillClass: "pill warn" };
  if (stage === "cancelled" || broker === "cancelled" || broker === "canceled") return { label: "已撤销", pillClass: "pill" };
  if (stage === "expired" || broker === "expired") return { label: "已过期", pillClass: "pill" };
  if (stage === "rejected" || broker === "rejected") return { label: "已拒绝", pillClass: "pill" };
  if (stage === "failed") return { label: "执行失败", pillClass: "pill warn" };
  return STATUS_LABELS[status] ?? { label: status, pillClass: "pill warn" };
}

function renderStatusBar(status: string, lifecycle: OfficialPaperOrderLifecycle | null): Html {
  const entry = resolveDisplayStatus(status, lifecycle);
  return html`<section class="card w2 dt-w4">
    <h2>状态</h2>
    <span class="${entry.pillClass}" style="${entry.style ?? ""}">${entry.label}</span>
  </section>`;
}

function renderOriginalTextCard(proposal: ProposalDetailRow): Html {
  const limitPrice = proposal.limitPrice !== null ? html`限价 <span class="mono">${proposal.limitPrice}</span>` : html`市价`;
  const invalidation = proposal.invalidation
    ? html`<div style="margin-top:6px;font-size:13px">失效条件：${proposal.invalidation}</div>`
    : trustedHtml("");
  const stopLoss =
    proposal.stopLoss !== null
      ? html`<div style="margin-top:4px;font-size:13px">止损位：<span class="mono">${proposal.stopLoss}</span></div>`
      : trustedHtml("");
  const confidence = proposal.confidence
    ? html`<div style="margin-top:4px;font-size:13px">置信度：${proposal.confidence}</div>`
    : trustedHtml("");
  const budget = proposal.budgetImpact === null
    ? "预算影响：币种或快照证据不足，无法核算"
    : `预算影响：${proposal.budgetImpact.toFixed(1)}%`;
  return html`<section class="card w2 dt-w4">
    <h2>提案原文</h2>
    <div class="disc"><b class="mono">${proposal.symbol}</b> ${proposal.side} <span class="mono">${proposal.quantity}</span> 股 · ${proposal.orderType} · ${limitPrice}</div>
    <div style="margin-top:6px;font-size:13px">${proposal.reason}</div>
    ${invalidation}
    ${stopLoss}
    ${confidence}
    <div style="margin-top:4px;font-size:13px">${budget}</div>
  </section>`;
}

function renderJsonBlock(value: unknown): Html {
  return html`<pre class="mono" style="white-space:pre-wrap;font-size:12px;background:var(--card2);border:1px solid var(--line);border-radius:8px;padding:10px 12px;overflow-x:auto">${JSON.stringify(
    value,
    null,
    2
  )}</pre>`;
}

function renderDisciplineReportCard(proposal: ProposalDetailRow): Html {
  return html`<section class="card w2 dt-w2">
    <h2>纪律检查</h2>
    ${renderJsonBlock(proposal.disciplineReport)}
  </section>`;
}

function renderEvidenceCard(proposal: ProposalDetailRow): Html {
  return html`<section class="card w2 dt-w2">
    <h2>引用证据</h2>
    ${renderJsonBlock(proposal.evidence)}
  </section>`;
}

// Phase 6 Task 6 (2026-07-15 plan): the approved_half quantity is NEVER
// stored on the proposal row itself - the proposals table DDL is frozen
// (plan Global Constraint), and ProposalRepository.consumeApproval only ever
// writes `status`/`consumed_at`/`decided_at`/`decided_by` (packages/shared-
// types/src/database.ts). The half-quantity is therefore recomputed at
// display time from the ORIGINAL requested quantity, using the exact same
// rounding rule proposals.mjs's approve-half CLI command applies when it
// actually places the reduced order (plan Global Constraint: "减半量 =
// Math.max(1, Math.floor(quantity/2))（qty=1 减半=1，文档化）") - so this page
// always shows the same number the order that actually got sent used.
function computeHalfApprovedQuantity(originalQuantity: number): number {
  return Math.max(1, Math.floor(originalQuantity / 2));
}

function renderApprovalTimelineCard(proposal: ProposalDetailRow, lifecycle: OfficialPaperOrderLifecycle | null): Html {
  const entries: Html[] = [
    // U1: these four timeline rows all rendered the raw ISO column value.
    html`<div class="alert"><time class="mono" title="${proposal.createdAt}">${formatBeijingDateTime(proposal.createdAt)}</time><span>提案创建</span></div>`
  ];
  if (proposal.decidedAt) {
    const decidedByNote = proposal.decidedBy ? ` · 决策人 ${proposal.decidedBy}` : "";
    const halfNote =
      proposal.status === "approved_half"
        ? ` · 数量减半至 ${computeHalfApprovedQuantity(proposal.quantity)} 股（原申请 ${proposal.quantity} 股）`
        : "";
    entries.push(
      html`<div class="alert"><time class="mono" title="${proposal.decidedAt}">${formatBeijingDateTime(proposal.decidedAt)}</time><span>审批决定${decidedByNote}${halfNote}</span></div>`
    );
  }
  // Lifecycle events (record-before-execute rows keyed by
  // `ticket_prop_<proposalId>` - apps/broker-executor/src/server.ts's
  // deriveTicketId): submission time and, when the broker's reply has since
  // moved the row past that first insert, the latest observed broker state.
  // A proposal that never reached the executor (rejected/expired/still
  // pending) has no such row - `lifecycle` is null and neither event renders.
  if (lifecycle) {
    const display = resolveDisplayStatus(proposal.status, lifecycle).label;
    entries.push(
      html`<div class="alert"><time class="mono" title="${lifecycle.submittedAt}">${formatBeijingDateTime(lifecycle.submittedAt)}</time><span>已提交至券商</span></div>`
    );
    if (lifecycle.lastObservedAt !== lifecycle.submittedAt) {
      entries.push(
        html`<div class="alert"><time class="mono" title="${lifecycle.lastObservedAt}">${formatBeijingDateTime(lifecycle.lastObservedAt)}</time><span>最新状态：${display} · 券商 ${lifecycle.brokerStatus}（${lifecycle.lifecycleStage}）</span></div>`
      );
    }
  }
  if (proposal.consumedAt) {
    entries.push(html`<div class="alert"><time class="mono" title="${proposal.consumedAt}">${formatBeijingDateTime(proposal.consumedAt)}</time><span>审批指令已消费</span></div>`);
  }
  return html`<section class="card w2 dt-w4">
    <h2>审批与执行时间线</h2>
    ${joinHtml(entries)}
  </section>`;
}

// Mirrors apps/broker-executor/src/server.ts's `deriveTicketId` EXACTLY - a
// pure, deterministic string format (no DB read) both sides must agree on.
// Duplicated rather than imported: platform-app has no dependency on the
// broker-executor app (only on @packages/shared-types, see package.json),
// and this is a plain string convention, not executor business logic.
function deriveLifecycleTicketId(proposalId: string): string {
  return `ticket_prop_${proposalId}`;
}

function renderOutcomeCard(proposal: ProposalDetailRow): Html {
  const body = proposal.outcome
    ? html`<p style="font-size:13px">${proposal.outcome}</p>`
    : renderEmptyState(
        "这条提案还没有事后表现记录。",
        "事后表现在月度复盘里由代码回算（提案收益 vs 拿住不动），只有已成交的提案才会有；被拒绝、超时作废或尚未成交的提案这里会一直是空的。"
      );
  return html`<section class="card w2 dt-w4">
    <h2>事后表现</h2>
    ${body}
  </section>`;
}

function renderProposalPage(
  res: ServerResponse,
  deps: ProposalRouteDeps,
  member: Member,
  proposal: ProposalDetailRow,
  nonce: string
): void {
  const now = currentNow(deps);
  const lifecycle = new OfficialPaperOrderLifecycleRepository(deps.db).getByTicketId(
    deriveLifecycleTicketId(proposal.id)
  );

  const bodyHtml = html`<div class="bento">${renderStatusBar(proposal.status, lifecycle)}</div>
    <div class="bento" style="margin-top:10px">${renderOriginalTextCard(proposal)}</div>
    <div class="bento" style="margin-top:10px">${renderDisciplineReportCard(proposal)}${renderEvidenceCard(proposal)}</div>
    <div class="bento" style="margin-top:10px">${renderApprovalTimelineCard(proposal, lifecycle)}</div>
    <div class="bento" style="margin-top:10px">${renderOutcomeCard(proposal)}</div>`;

  const page = renderPage({
    title: `提案 ${proposal.symbol}`,
    nav: "paper",
    member: { displayName: member.displayName },
    freshness: "最新",
    // U2: a proposal detail page is a record of one past decision - its data
    // time is the last thing that happened to it, not the moment it was read.
    dataAsOf: describeDataInstant(proposal.consumedAt ?? proposal.decidedAt ?? proposal.createdAt, now),
    degraded: [],
    bodyHtml,
    nonce,
    now
  });
  sendHtml(res, 200, page);
}

/**
 * Routes `GET /proposal/<id>`. Returns `true` if the request was handled
 * (including 401/403/404/405 responses), `false` if the path doesn't belong
 * to this module so the caller can keep trying other routes.
 */
export function handleProposalRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: ProposalRouteDeps,
  nonce: string
): boolean {
  const segments = url.pathname.split("/").filter((segment) => segment.length > 0);
  if (segments.length !== 2 || segments[0] !== "proposal") {
    return false;
  }

  if (req.method !== "GET") {
    methodNotAllowed(res);
    return true;
  }

  const member = requireIdentity(req, res, deps.db, nonce);
  if (!member) {
    return true;
  }

  const now = currentNow(deps);
  const id = segments[1] as string;

  // Resolve the row FIRST, before any ownership comparison - see module doc.
  const proposal = loadProposalById(deps.db, id);
  if (!proposal) {
    sendHtml(res, 404, renderNotFoundPage(member, nonce, now));
    return true;
  }

  if (proposal.ownerId !== member.id) {
    sendHtml(res, 403, renderForbiddenPage(member, "paper", nonce, now));
    return true;
  }

  renderProposalPage(res, deps, member, proposal, nonce);
  return true;
}
