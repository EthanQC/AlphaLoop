/**
 * Strategy page (Task 7, upgraded Phase 7 Task 5 2026-07-15 plan):
 * `GET /strategy`, plus (2026-07-30) the four owner-only tier-change writes
 * `POST /strategy/{theses,cards}/<id>/{promote,demote}` that make §1.7's
 * 「档位随时可调」 reachable from a browser at all - see `renderTierControl` and
 * `handleTierChange` below for why they live here rather than on the
 * bearer-only /api surface. Identity-gated like every route past Task 3.
 *
 * Three sections, in this fixed order (plan Task 7 req §1.7, unchanged by
 * Task 5's rendering upgrade - not to be reshuffled):
 *   ① 我的纪律       - ALL of the viewer's own discipline_rules (enabled AND
 *                      disabled, enabled first) - each with its enforcement
 *                      badge AND a REAL 近30天遵守 statistic
 *                      (computeComplianceStats, data/strategy.ts) - no more
 *                      「统计 P7 上线」placeholder. Empty -> an honest empty state (render/empty-state.ts).
 *   ② 我的策略卡与论点 - the viewer's OWN strategy_cards (every visibility) with
 *                      a status badge (活跃/暂停/退役) and a visibility pill,
 *                      THEN the viewer's OWN theses (every visibility) - the
 *                      one place a member sees their own 'system'-only
 *                      theses/cards rendered back to them - each thesis with
 *                      its bull_points/bear_points evidence double-column,
 *                      target range, invalidation, visibility pill, and its
 *                      append-only thesis_history timeline annotated with
 *                      computeThesisOutcome's deterministic post-hoc verdict.
 *                      Each card and thesis also carries its own one-click tier
 *                      control (设为公开 / 降回系统可用), which is the only
 *                      browser-reachable 档位 control for strategy memory.
 *                      Empty card list / empty thesis list -> honest empty states
 *                      naming what the block would hold and how to fill it
 *                      (2026-07-30; these replaced bare 暂无X strings, which
 *                      themselves had replaced a stale 「策略记忆 P7 上线」).
 *   ③ 圈子公开区     - OTHER active members' `visibility = 'public'` theses
 *                      AND strategy cards ONLY, grouped by member (display
 *                      name links to `/member/<id>`). Empty -> an honest empty state
 *                      (a DIFFERENT empty state than ①/② - "the feature
 *                      exists and works, nobody else has published anything
 *                      yet", not "this hasn't shipped").
 *
 * VISIBILITY ENFORCEMENT (Global Constraints: "服务端强制隔离"): every reader
 * this page calls (data/strategy.ts) filters `visibility = 'public' AND
 * owner_id != ?` at the SQL level - a member's 'system'-tier thesis/card is
 * never fetched for anyone but its owner, so there is no JS-side filter step
 * that could be forgotten.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";

import {
  StrategyService,
  STRATEGY_DEMOTION_NOTICE,
  methodNotAllowed,
  sendJson,
  type Member
} from "@packages/shared-types";

import {
  computeComplianceStats,
  computeThesisOutcome,
  groupThesesByOwner,
  loadCirclePublicTheses,
  loadLatestPriceForSymbol,
  loadOwnTheses,
  loadPublicStrategyCards,
  loadStrategyCardsForOwner,
  loadThesisHistory,
  type ComplianceStats,
  type StrategyCardRow,
  type ThesisEvidenceRow,
  type ThesisHistoryRow,
  type ThesisOutcomeJudgmentResult
} from "../data/strategy.js";
import { loadAllDisciplineRulesForOwner, type DisciplineRuleRow } from "../data/overview.js";
import { createCsrfToken, verifyCsrfToken } from "../csrf.js";
import { renderUnauthorizedPage, resolveIdentity } from "../identity.js";
import { renderComplianceLine } from "../render/compliance.js";
import { renderEmptyState, renderInlineEmptyState } from "../render/empty-state.js";
import { formatBeijingShortTime } from "../render/format.js";
import { html, joinHtml, trustedHtml, type Html } from "../render/html.js";
import { renderPage } from "../render/layout.js";

export interface StrategyRouteDeps {
  db: DatabaseSync;
  /** Injectable clock for deterministic tests; defaults to wall clock. */
  now?: () => Date;
}

const ENFORCEMENT_LABELS: Record<string, string> = {
  hard: "代码强制",
  proposal_check: "提案检查",
  self: "自我约束"
};

const DIRECTION_LABELS: Record<string, string> = { bull: "看多", bear: "看空", neutral: "中性" };
const DIRECTION_CLASS: Record<string, string> = { bull: "u", bear: "d", neutral: "" };
const VISIBILITY_LABELS: Record<string, string> = { system: "系统可用", public: "公开" };
const CARD_STATUS_LABELS: Record<string, string> = { active: "活跃", paused: "暂停", retired: "退役" };
const CSRF_TTL_MS = 2 * 60 * 60_000;
const FORM_LIMIT_BYTES = 64 * 1024;

function csrf(memberId: string, action: string, now: Date): string {
  return createCsrfToken(memberId, action, now.getTime() + CSRF_TTL_MS) ?? "";
}

function csrfInput(memberId: string, action: string, now: Date): Html {
  return html`<input type="hidden" name="csrf" value="${csrf(memberId, action, now)}">`;
}

const VERDICT_LABELS: Record<string, string> = {
  toward_target: "走势偏向目标",
  toward_invalidation: "走势偏向失效",
  neutral: "区间震荡",
  insufficient: "证据不足（缺目标价/失效价）",
  no_price: "暂无最新价"
};

function sendHtml(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(body)
  });
  res.end(body);
}

function currentNow(deps: StrategyRouteDeps): Date {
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
// ① 我的纪律
// ---------------------------------------------------------------------------

function renderDisciplineRow(rule: DisciplineRuleRow, stats: ComplianceStats, memberId: string, now: Date): Html {
  const label = ENFORCEMENT_LABELS[rule.enforcement] ?? rule.enforcement;
  const statusPill = rule.enabled
    ? html`<span class="pill ok">启用</span>`
    : html`<span class="pill warn">已停用</span>`;
  return html`<div class="disc">
    ${rule.ruleText}
    <div style="margin-top:4px;display:flex;gap:6px;align-items:center">
      <span class="pill" style="background:var(--accent-soft);color:var(--accent)">${label}</span>
      ${statusPill}
      <form method="post" action="/strategy/rules/${rule.id}/${rule.enabled ? "disable" : "enable"}" style="display:inline">
        ${csrfInput(memberId, `strategy.rule.${rule.enabled ? "disable" : "enable"}`, now)}
        <button class="btn" type="submit" style="font-size:13px;padding:6px 10px">${rule.enabled ? "停用" : "启用"}</button>
      </form>
    </div>
    ${renderComplianceLine(stats)}
  </div>`;
}

function renderDisciplineSection(rules: DisciplineRuleRow[], statsByRuleId: Map<string, ComplianceStats>, memberId: string, now: Date): Html {
  const body =
    rules.length > 0
      ? joinHtml(rules.map((rule) => renderDisciplineRow(rule, statsByRuleId.get(rule.id) ?? { sample: "none" }, memberId, now)))
      : renderEmptyState(
          "你还没有登记任何纪律规则。",
          "纪律是系统能替你硬拦的东西（如「财报周不加仓」「单票不超过 20%」）。在飞书单聊里说一句「记一条纪律：…」即可登记；登记后每条提案都会按它做检查，执行方式会标成 代码强制 / 提案检查 / 自我约束。"
        );
  return html`<section class="card w2 dt-w4">
    <h2>我的纪律</h2>
    <form method="post" action="/strategy/rules/create" style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px">
      ${csrfInput(memberId, "strategy.rule.create", now)}
      <label class="field" style="flex:1;min-width:240px"><span>纪律规则</span><input name="ruleText" required placeholder="例如：单票不超过总资产 5%"></label>
      <label class="field"><span>执行方式</span><select name="enforcement"><option value="hard">代码强制</option><option value="proposal_check">提案检查</option><option value="self">自我约束</option></select></label>
      <button class="btn primary" type="submit" style="flex:none">新增纪律</button>
    </form>
    ${body}
  </section>`;
}

// ---------------------------------------------------------------------------
// ② 我的策略卡与论点
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 档位控件 (req §1.7「档位随时可调」/ §2.1「一键升档…降档时已生成的历史内容不回收」)
//
// The data layer and the bearer API have had both directions since Task 15, but
// nothing a BROWSER can reach did: /api/theses|cards/:id/{promote,demote} are
// bearer-only by design (api-strategy.ts, and the skill manifest says so out
// loud), and a logged-in member holds a session cookie, not a token. So these
// two-line forms - posting to this module's own /strategy/... write paths - are
// the tier control a member actually has. Rendered ONLY inside the viewer's own
// ② 我的策略卡与论点 section, whose readers are owner-scoped at the SQL level,
// so a form for somebody else's row cannot be rendered in the first place; the
// handler re-checks ownership anyway (resolve row, compare owner, 403).
// ---------------------------------------------------------------------------

function renderTierControl(kind: "theses" | "cards", id: string, visibility: string, memberId: string, now: Date): Html {
  const promoting = visibility !== "public";
  const action = promoting ? "promote" : "demote";
  const label = promoting ? "设为公开" : "降回系统可用";
  return html`<form method="post" action="/strategy/${kind}/${id}/${action}" style="display:inline">
    ${csrfInput(memberId, `strategy.${kind === "theses" ? "thesis" : "card"}.visibility`, now)}
    <button class="btn" type="submit" style="font-size:13px;padding:6px 10px">${label}</button>
  </form>`;
}

function renderStrategyCardRow(card: StrategyCardRow, memberId: string, now: Date): Html {
  const statusLabel = CARD_STATUS_LABELS[card.status] ?? card.status;
  const visibilityLabel = VISIBILITY_LABELS[card.visibility] ?? card.visibility;
  const scene = card.scene ? html` <span style="color:var(--sub)">· ${card.scene}</span>` : trustedHtml("");
  return html`<div class="disc">
    <b>${card.name}</b>${scene}
    <div style="margin-top:4px;display:flex;gap:6px;align-items:center">
      <span class="pill" style="background:var(--accent-soft);color:var(--accent)">${statusLabel}</span>
      <span class="pill">${visibilityLabel}</span>
      ${renderTierControl("cards", card.id, card.visibility, memberId, now)}
      <form method="post" action="/strategy/cards/${card.id}/status" style="display:inline-flex;gap:4px">
        ${csrfInput(memberId, "strategy.card.status", now)}
        <select name="status"><option value="active">活跃</option><option value="paused">暂停</option><option value="retired">退役</option></select>
        <button class="btn" type="submit" style="font-size:13px;padding:6px 10px">更新状态</button>
      </form>
    </div>
  </div>`;
}

function renderStrategyCardsSubsection(cards: StrategyCardRow[], memberId: string, now: Date): Html {
  const body =
    cards.length > 0
      ? joinHtml(cards.map((card) => renderStrategyCardRow(card, memberId, now)))
      : renderEmptyState(
          "你还没有策略卡。",
          "策略卡记的是一套打法（场景 / 进场条件 / 风控 / 离场规则）。在飞书单聊里说一句「记一条策略：…」即可创建；默认「系统可用」档只有你看得见，升到「公开」档才会出现在你的名片上。"
        );
  return html`<div style="margin-bottom:14px">
    <h3 style="font-size:15px;color:var(--ink);margin:0 0 8px">策略卡</h3>
    <form class="form-grid form-grid-2" method="post" action="/strategy/cards/create" style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin-bottom:12px">
      ${csrfInput(memberId, "strategy.card.create", now)}
      <label class="field"><span>策略卡名称</span><input name="name" required placeholder="例如：财报后回踩"></label>
      <label class="field"><span>适用场景</span><input name="scene" placeholder="例如：财报后趋势确认"></label>
      <label class="field"><span>进场条件</span><input name="entryCondition" placeholder="什么条件下可以进场"></label>
      <label class="field"><span>风险控制</span><input name="riskControl" placeholder="仓位、止损或其他约束"></label>
      <label class="field"><span>离场规则</span><input name="exitRule" placeholder="什么条件下离场"></label>
      <button class="btn primary form-submit" type="submit">新增策略卡</button>
    </form>
    ${body}
  </div>`;
}

function renderEvidencePoints(points: string[]): Html {
  if (points.length === 0) {
    return renderInlineEmptyState("暂无依据");
  }
  return joinHtml(points.map((point) => html`<li style="font-size:14px">${point}</li>`));
}

function renderJudgmentRow(entry: ThesisHistoryRow, outcome: ThesisOutcomeJudgmentResult | undefined): Html {
  const verdictLabel = outcome ? VERDICT_LABELS[outcome.verdict] ?? outcome.verdict : "";
  const verdictHtml = outcome
    ? html` <span style="color:var(--sub)">· ${verdictLabel}${
        outcome.priceAtRender !== null ? html` (最新价 ${outcome.priceAtRender})` : trustedHtml("")
      }</span>`
    : trustedHtml("");
  // U1: raw ISO instant out of the column -> Beijing wall-clock.
  return html`<div class="alert"><time class="mono" title="${entry.createdAt}">${formatBeijingShortTime(entry.createdAt)}</time><span>${entry.note} <span style="color:var(--sub)">· ${entry.source}</span>${verdictHtml}</span></div>`;
}

function renderHitRateLine(hitRate: ReturnType<typeof computeThesisOutcome>["hitRate"]): Html {
  if (hitRate.sample === "insufficient") {
    return html`<p style="font-size:13px;color:var(--sub);margin-top:4px">样本不足（已判断 ${hitRate.n} 次${
      hitRate.reason ? html`，${hitRate.reason}` : trustedHtml("")
    }）</p>`;
  }
  return html`<p style="font-size:13px;color:var(--sub);margin-top:4px">命中率 ${(hitRate.hitFraction * 100).toFixed(0)}%（${hitRate.hits} 命中 / ${hitRate.total} 共判断，样本 ${hitRate.n} 次）</p>`;
}

function renderThesisHistoryTimeline(
  history: ThesisHistoryRow[],
  outcomeByJudgmentId: Map<string, ThesisOutcomeJudgmentResult>
): Html {
  if (history.length === 0) {
    return renderInlineEmptyState("暂无判断历史——每次在飞书里补一句判断都会 append 一行，不可删改");
  }
  const rows = joinHtml(history.map((entry) => renderJudgmentRow(entry, outcomeByJudgmentId.get(entry.id))));
  return html`<div style="margin-top:6px">${rows}</div>`;
}

function renderMyThesisCard(
  thesis: ThesisEvidenceRow,
  history: ThesisHistoryRow[],
  latestPrice: number | null,
  memberId: string,
  now: Date
): Html {
  const directionLabel = DIRECTION_LABELS[thesis.direction] ?? thesis.direction;
  const directionClass = DIRECTION_CLASS[thesis.direction] ?? "";
  const visibilityLabel = VISIBILITY_LABELS[thesis.visibility] ?? thesis.visibility;
  const range =
    thesis.targetLow !== null && thesis.targetHigh !== null
      ? html`目标区间 <span class="mono">${thesis.targetLow} - ${thesis.targetHigh}</span>`
      : html`目标区间未设定`;
  const invalidation =
    thesis.invalidationPrice !== null
      ? html` · 失效价 <span class="mono">${thesis.invalidationPrice}</span>`
      : trustedHtml("");

  const outcome = computeThesisOutcome({
    thesis: { direction: thesis.direction, targetLow: thesis.targetLow, targetHigh: thesis.targetHigh, invalidationPrice: thesis.invalidationPrice },
    judgments: history.map((entry) => ({ id: entry.id })),
    latestPrice
  });
  const outcomeByJudgmentId = new Map(outcome.perJudgment.map((row) => [row.judgmentId, row]));

  return html`<div class="disc" style="margin-bottom:12px;padding-bottom:10px;border-bottom:1px dashed var(--line)">
    <b class="mono">${thesis.symbol}</b>
    <span class="${directionClass}" style="margin-left:6px;font-weight:600">${directionLabel}</span>
    <span class="pill" style="margin-left:6px;background:var(--accent-soft);color:var(--accent)">${visibilityLabel}</span>
    <span style="margin-left:6px">${renderTierControl("theses", thesis.id, thesis.visibility, memberId, now)}</span>
    <div style="margin-top:4px">${range}${invalidation}</div>
    <div style="display:flex;gap:16px;margin-top:8px">
      <div style="flex:1"><div style="font-size:13px;color:var(--sub)">看多依据</div><ul style="margin:4px 0 0;padding-left:16px">${renderEvidencePoints(thesis.bullPoints)}</ul></div>
      <div style="flex:1"><div style="font-size:13px;color:var(--sub)">看空依据</div><ul style="margin:4px 0 0;padding-left:16px">${renderEvidencePoints(thesis.bearPoints)}</ul></div>
    </div>
    ${renderThesisHistoryTimeline(history, outcomeByJudgmentId)}
    ${history.length > 0 ? renderHitRateLine(outcome.hitRate) : trustedHtml("")}
    <form method="post" action="/strategy/theses/${thesis.id}/judgment" style="display:flex;gap:6px;margin-top:8px">
      ${csrfInput(memberId, "strategy.thesis.judgment", now)}
      <input name="note" required placeholder="追加一次判断（历史不可改写）" style="flex:1">
      <input name="source" value="web" style="width:80px">
      <button class="btn" type="submit" style="flex:none">追加判断</button>
    </form>
  </div>`;
}

function renderThesesSubsection(theses: ThesisEvidenceRow[], historyByThesisId: Map<string, ThesisHistoryRow[]>, priceBySymbol: Map<string, number | null>, memberId: string, now: Date): Html {
  const body =
    theses.length > 0
      ? joinHtml(
          theses.map((thesis) =>
            renderMyThesisCard(thesis, historyByThesisId.get(thesis.id) ?? [], priceBySymbol.get(thesis.symbol) ?? null, memberId, now)
          )
        )
      : renderEmptyState(
          "你还没有记过任何个股论点。",
          "论点卡记的是「看多/看空 + 目标区间 + 失效价 + 依据」，系统会拿它做策略对照并按代码回算事后走势与命中率（样本 <10 会标「样本不足」）。在飞书单聊里说一句「记一条 NVDA 的看多论点，目标 x 到 y，跌破 z 失效」即可创建。"
        );
  return html`<div>
    <h3 style="font-size:15px;color:var(--ink);margin:0 0 8px">论点</h3>
    <form class="form-grid form-grid-2" method="post" action="/strategy/theses/create" style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin-bottom:12px">
      ${csrfInput(memberId, "strategy.thesis.create", now)}
      <label class="field"><span>标的</span><input name="symbol" required placeholder="NVDA"></label>
      <label class="field"><span>方向</span><select name="direction"><option value="bull">看多</option><option value="bear">看空</option><option value="neutral">中性</option></select></label>
      <label class="field"><span>目标下限</span><input name="targetLow" type="number" step="0.01" placeholder="可留空"></label>
      <label class="field"><span>目标上限</span><input name="targetHigh" type="number" step="0.01" placeholder="可留空"></label>
      <label class="field"><span>失效价</span><input name="invalidationPrice" type="number" step="0.01" placeholder="可留空"></label>
      <button class="btn primary form-submit" type="submit">新增论点</button>
    </form>
    ${body}
  </div>`;
}

function renderMyStrategySection(
  cards: StrategyCardRow[],
  theses: ThesisEvidenceRow[],
  historyByThesisId: Map<string, ThesisHistoryRow[]>,
  priceBySymbol: Map<string, number | null>,
  memberId: string,
  now: Date
): Html {
  return html`<section class="card w2 dt-w4">
    <h2>我的策略卡与论点</h2>
    ${renderStrategyCardsSubsection(cards, memberId, now)}
    ${renderThesesSubsection(theses, historyByThesisId, priceBySymbol, memberId, now)}
  </section>`;
}

// ---------------------------------------------------------------------------
// ③ 圈子公开区
// ---------------------------------------------------------------------------

function renderCircleThesisRow(thesis: ThesisEvidenceRow): Html {
  const directionLabel = DIRECTION_LABELS[thesis.direction] ?? thesis.direction;
  const directionClass = DIRECTION_CLASS[thesis.direction] ?? "";
  const range =
    thesis.targetLow !== null && thesis.targetHigh !== null
      ? html`目标区间 <span class="mono">${thesis.targetLow} - ${thesis.targetHigh}</span>`
      : html`目标区间未设定`;
  return html`<div class="disc">
    <b class="mono">${thesis.symbol}</b>
    <span class="${directionClass}" style="margin-left:6px;font-weight:600">${directionLabel}</span>
    <span style="margin-left:6px">${range}</span>
  </div>`;
}

function renderCircleCardRow(card: StrategyCardRow): Html {
  const statusLabel = CARD_STATUS_LABELS[card.status] ?? card.status;
  return html`<div class="disc">
    <b>${card.name}</b>
    <span class="pill" style="margin-left:6px;background:var(--accent-soft);color:var(--accent)">${statusLabel}</span>
  </div>`;
}

interface CircleGroup {
  ownerId: string;
  ownerDisplayName: string;
  theses: ThesisEvidenceRow[];
  cards: StrategyCardRow[];
}

function buildCircleGroups(theses: ThesisEvidenceRow[], cards: StrategyCardRow[]): CircleGroup[] {
  const order: string[] = [];
  const byOwner = new Map<string, CircleGroup>();
  const ensure = (ownerId: string, ownerDisplayName: string): CircleGroup => {
    let group = byOwner.get(ownerId);
    if (!group) {
      group = { ownerId, ownerDisplayName, theses: [], cards: [] };
      byOwner.set(ownerId, group);
      order.push(ownerId);
    }
    return group;
  };
  for (const thesis of theses) {
    ensure(thesis.ownerId, thesis.ownerDisplayName).theses.push(thesis);
  }
  for (const card of cards) {
    ensure(card.ownerId, card.ownerDisplayName).cards.push(card);
  }
  return order.map((ownerId) => byOwner.get(ownerId) as CircleGroup);
}

function renderCircleGroup(group: CircleGroup): Html {
  return html`<div style="margin-bottom:10px">
    <a href="/member/${group.ownerId}" style="color:var(--accent);font-size:13px;font-weight:600">${group.ownerDisplayName}</a>
    <div style="margin-top:4px">${joinHtml(group.cards.map(renderCircleCardRow))}${joinHtml(group.theses.map(renderCircleThesisRow))}</div>
  </div>`;
}

function renderCirclePublicSection(groups: CircleGroup[]): Html {
  const body =
    groups.length > 0
      ? joinHtml(groups.map(renderCircleGroup))
      : renderEmptyState(
          "圈内还没有人公开策略或论点。",
          "策略卡与论点只有「系统可用」和「公开」两档。默认仅本人可见，主动改为「公开」后才会出现在这里并进入成员名片。"
        );
  return html`<section class="card w2 dt-w4">
    <h2>圈子公开区</h2>
    ${body}
  </section>`;
}

// ---------------------------------------------------------------------------
// Assembly
// ---------------------------------------------------------------------------

/** The banner a tier change lands on. A DEMOTE carries
 * STRATEGY_DEMOTION_NOTICE - the same sentence the bearer API returns as
 * `notice` and the CLI prints, so the three faces cannot describe the same
 * operation differently. A promote retracts nothing, so it discloses nothing
 * beyond what just happened. */
function renderTierNotice(notice: string): Html | null {
  const text =
    notice === "thesis-demoted" || notice === "card-demoted"
      ? STRATEGY_DEMOTION_NOTICE
      : notice === "thesis-promoted"
        ? "论点已升为「公开」档：圈内成员现在能在你的名片和策略页看到它，并附代码回算的事后走势。"
        : notice === "card-promoted"
          ? "策略卡已升为「公开」档：圈内成员现在能在你的名片和策略页看到它。"
          : notice === "rule-created"
            ? "纪律规则已创建并立即启用。"
            : notice === "rule-enabled"
              ? "纪律规则已启用。"
              : notice === "rule-disabled"
                ? "纪律规则已停用，历史记录保留。"
                : notice === "card-created"
                  ? "策略卡已创建，默认仅系统与本人可见。"
                  : notice === "card-status-updated"
                    ? "策略卡状态已更新。"
                    : notice === "thesis-created"
                      ? "论点已创建，默认仅系统与本人可见。"
                      : notice === "thesis-judgment-added"
                        ? "新判断已追加到历史；原判断未被改写。"
          : null;
  if (!text) {
    return null;
  }
  return html`<section class="card w2 dt-w4" role="status" aria-label="档位变更">
    <p style="font-size:13px;color:var(--ink);margin:0">${text}</p>
  </section>`;
}

function renderStrategyPage(
  res: ServerResponse,
  deps: StrategyRouteDeps,
  member: Member,
  nonce: string,
  notice: string | null
): void {
  const now = currentNow(deps);

  const disciplineRules = loadAllDisciplineRulesForOwner(deps.db, member.id);
  const complianceStatsByRuleId = new Map<string, ComplianceStats>();
  for (const rule of disciplineRules) {
    complianceStatsByRuleId.set(rule.id, computeComplianceStats(deps.db, member.id, rule.id, now));
  }

  const ownCards = loadStrategyCardsForOwner(deps.db, member.id);
  const ownTheses = loadOwnTheses(deps.db, member.id);
  const historyByThesisId = new Map<string, ThesisHistoryRow[]>();
  const priceBySymbol = new Map<string, number | null>();
  for (const thesis of ownTheses) {
    historyByThesisId.set(thesis.id, loadThesisHistory(deps.db, thesis.id));
    if (!priceBySymbol.has(thesis.symbol)) {
      priceBySymbol.set(thesis.symbol, loadLatestPriceForSymbol(deps.db, thesis.symbol));
    }
  }

  const circleTheses = loadCirclePublicTheses(deps.db, member.id);
  const circleCards = loadPublicStrategyCards(deps.db, member.id);
  const circleGroups = buildCircleGroups(circleTheses, circleCards);

  const noticeCard = notice ? renderTierNotice(notice) : null;

  const bodyHtml = html`${noticeCard ? html`<div class="bento" style="margin-bottom:10px">${noticeCard}</div>` : trustedHtml("")}
    <div class="bento">${renderDisciplineSection(disciplineRules, complianceStatsByRuleId, member.id, now)}</div>
    <div class="bento" style="margin-top:10px">${renderMyStrategySection(ownCards, ownTheses, historyByThesisId, priceBySymbol, member.id, now)}</div>
    <div class="bento" style="margin-top:10px">${renderCirclePublicSection(circleGroups)}</div>`;

  const page = renderPage({
    title: "策略",
    nav: "strategy",
    member: { displayName: member.displayName },
    freshness: "最新",
    // U2: the strategy page shows the viewer's OWN stored records - they have
    // no production time of their own beyond the moment each was written, and
    // each row already carries its own timestamp. A page-level 数据时间 would
    // have to invent one, so this page honestly states none.
    dataAsOf: null,
    degraded: [],
    bodyHtml,
    nonce,
    now
  });
  sendHtml(res, 200, page);
}

// ---------------------------------------------------------------------------
// POST /strategy/theses/<id>/{promote,demote} · /strategy/cards/<id>/{promote,demote}
// ---------------------------------------------------------------------------

const FORM_URLENCODED_CONTENT_TYPE = "application/x-www-form-urlencoded";

async function readStrategyForm(req: IncomingMessage): Promise<URLSearchParams> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > FORM_LIMIT_BYTES) {
      throw new Error("策略表单过大。");
    }
    chunks.push(bytes);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

function optionalNumber(form: URLSearchParams, field: string): number | undefined {
  const raw = form.get(field)?.trim() ?? "";
  if (!raw) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`${field} 必须是数字。`);
  return value;
}

function strategyWriteAction(segments: string[]): string | null {
  if (segments.length === 3 && segments[2] === "create") {
    if (segments[1] === "rules") return "strategy.rule.create";
    if (segments[1] === "cards") return "strategy.card.create";
    if (segments[1] === "theses") return "strategy.thesis.create";
  }
  if (segments.length !== 4) return null;
  const group = segments[1];
  const operation = segments[3];
  if (group === "rules" && (operation === "enable" || operation === "disable")) return `strategy.rule.${operation}`;
  if (group === "cards" && (operation === "promote" || operation === "demote")) return "strategy.card.visibility";
  if (group === "cards" && operation === "status") return "strategy.card.status";
  if (group === "theses" && (operation === "promote" || operation === "demote")) return "strategy.thesis.visibility";
  if (group === "theses" && operation === "judgment") return "strategy.thesis.judgment";
  return null;
}

async function handleStrategyWrite(req: IncomingMessage, res: ServerResponse, deps: StrategyRouteDeps, segments: string[], boundAction: string): Promise<void> {
  const member = resolveIdentity(req, deps.db);
  if (!member) {
    sendJson(res, 401, { ok: false, error: "未获授权：请先登录" });
    return;
  }
  if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith(FORM_URLENCODED_CONTENT_TYPE)) {
    sendJson(res, 415, { ok: false, error: "策略网页写入只接受表单提交。" });
    return;
  }
  try {
    const form = await readStrategyForm(req);
    if (!verifyCsrfToken(form.get("csrf") ?? "", member.id, boundAction, currentNow(deps).getTime())) {
      sendJson(res, 403, { ok: false, error: "表单已过期或校验失败，请刷新策略页后重试。" });
      return;
    }
    const service = new StrategyService(deps.db);
    const group = String(segments[1]);
    const id = String(segments[2]);
    const action = segments.length === 3 ? "create" : String(segments[3]);
    let notice = "saved";
    if (group === "rules") {
      if (action === "create") {
        service.createRule(member.id, {
          ruleText: form.get("ruleText") ?? "",
          enforcement: (form.get("enforcement") ?? "") as "hard" | "proposal_check" | "self",
          ...(form.get("linkedStrategy") ? { linkedStrategy: form.get("linkedStrategy") as string } : {})
        });
        notice = "rule-created";
      } else {
        service.setRuleEnabled(member.id, id, action === "enable");
        notice = `rule-${action}d`;
      }
    } else if (group === "cards") {
      if (action === "create") {
        service.createCard(member.id, {
          name: form.get("name") ?? "",
          ...(form.get("scene") ? { scene: form.get("scene") as string } : {}),
          ...(form.get("entryCondition") ? { entryCondition: form.get("entryCondition") as string } : {}),
          ...(form.get("riskControl") ? { riskControl: form.get("riskControl") as string } : {}),
          ...(form.get("exitRule") ? { exitRule: form.get("exitRule") as string } : {})
        });
        notice = "card-created";
      } else if (action === "promote" || action === "demote") {
        service.setCardVisibility(member.id, id, action === "promote" ? "public" : "system");
        notice = `card-${action === "promote" ? "promoted" : "demoted"}`;
      } else {
        service.setCardStatus(member.id, id, (form.get("status") ?? "") as "active" | "paused" | "retired");
        notice = "card-status-updated";
      }
    } else if (group === "theses") {
      if (action === "create") {
        const targetLow = optionalNumber(form, "targetLow");
        const targetHigh = optionalNumber(form, "targetHigh");
        const invalidationPrice = optionalNumber(form, "invalidationPrice");
        service.createThesis(member.id, {
          symbol: form.get("symbol") ?? "",
          direction: (form.get("direction") ?? "") as "bull" | "bear" | "neutral",
          ...(targetLow === undefined ? {} : { targetLow }),
          ...(targetHigh === undefined ? {} : { targetHigh }),
          ...(invalidationPrice === undefined ? {} : { invalidationPrice })
        });
        notice = "thesis-created";
      } else if (action === "promote" || action === "demote") {
        service.setThesisVisibility(member.id, id, action === "promote" ? "public" : "system");
        notice = `thesis-${action === "promote" ? "promoted" : "demoted"}`;
      } else {
        service.appendThesisJudgment(member.id, id, {
          note: form.get("note") ?? "",
          source: form.get("source") ?? "web"
        });
        notice = "thesis-judgment-added";
      }
    }
    res.writeHead(303, { location: `/strategy?notice=${notice}` });
    res.end();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    sendJson(res, /无权/u.test(message) ? 403 : /未找到/u.test(message) ? 404 : 400, { ok: false, error: message });
  }
}

/**
 * Routes `GET /strategy` and the four tier-change write paths under it. Returns
 * `true` if the request was handled (including the 401/403/404/405 cases),
 * `false` if the path isn't this module's so the caller can keep trying other
 * routes.
 */
export function handleStrategyRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: StrategyRouteDeps,
  nonce: string
): boolean {
  const segments = url.pathname.split("/").filter((segment) => segment.length > 0);
  if (segments[0] !== "strategy") {
    return false;
  }

  const writeAction = strategyWriteAction(segments);
  if (writeAction) {
    if (req.method !== "POST") {
      methodNotAllowed(res);
      return true;
    }
    void handleStrategyWrite(req, res, deps, segments, writeAction);
    return true;
  }

  if (url.pathname !== "/strategy") {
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

  renderStrategyPage(res, deps, member, nonce, url.searchParams.get("notice"));
  return true;
}
