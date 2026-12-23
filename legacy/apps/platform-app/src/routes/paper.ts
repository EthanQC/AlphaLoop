/**
 * Paper-trading page (Task 6): `GET /paper`. Identity-gated like every route
 * past Task 3.
 *
 * Default view = the viewer's own paper account. `?member=<id>` switches
 * whose account is shown, restricted to the member-switcher chips
 * (`MemberRepository.listActive()`, with `__legacy_system__` explicitly
 * excluded even if its status were ever forced active - same defense-in-
 * depth guard as identity.ts's LEGACY_SYSTEM_MEMBER_ID check).
 *
 * PRIVACY (plan Task 6, req §1.6 - server-enforced, not a UI hint):
 *   Viewing another member whose `show_performance = 0` replaces their
 *   KPI/curve/holdings/bar/donut blocks with a single 「对方未公开战绩」 card,
 *   and - critically - their snapshot rows are NEVER QUERIED to produce that
 *   card. The gate runs BEFORE `loadLatestSnapshotForOwner`/
 *   `loadSnapshotSeriesForOwner` are called, not after (see
 *   `loadPaperViewData` below) - a caller inspecting every SQL bound
 *   parameter this route executes will never find the hidden member's id,
 *   not just "never find it in the rendered HTML".
 *
 *   The 提案与成交历史 block is not rendered AT ALL on another member's page
 *   (2026-07-30, req §1.6) - see `renderProposalsHistoryCard`'s own note for
 *   why hiding it beats showing the viewer's own proposals there.
 *
 * `?compare=1` overlays a second member's net-worth curve onto the viewer's
 * own curve in the SAME chart (final.html's mockup has a "对比 mashu →" link
 * for exactly this - comparing against another member, not a benchmark).
 * Reachable from the UI since 2026-07-30: every OTHER member's chip carries a
 * 「对比 →」 entry (`renderCompareEntry`), greyed and non-clickable for a
 * member with `show_performance = 0` so the entry can never invite a
 * comparison this page would then refuse to draw.
 * The rest of the page (KPI/holdings/bar/donut) always stays pinned to the
 * viewer's OWN data in compare mode - compare is "my dashboard with an
 * overlay added", not a second full page swap. The overlaid member is
 * chosen via the same `?member=<id>` parameter; if that member hides
 * performance, only the viewer's own curve is drawn, plus the 「对方未公开
 * 战绩」 note - same never-query gate as the non-compare path.
 *
 * Chart colors (net-worth compare overlay + position donut) follow the
 * `dataviz` skill's validated categorical palette (references/palette.md),
 * run through `scripts/validate_palette.js` for both this app's light
 * (#FFFFFF) and dark (#101627) card surfaces before use - see
 * PAPER_PAGE_STYLE below for the concrete hex steps. Interactive hover/
 * tooltip (the skill's step 5) is deliberately NOT implemented: the plan's
 * architecture is server-rendered HTML with exactly one inline `<script>`
 * (the theme toggle, render/layout.ts) and no SPA/client framework: a static
 * chart with a direct-labeled legend and value labels in the KPI/holdings
 * cards is the readable fallback within that constraint.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";

import { MemberRepository, methodNotAllowed, type Member } from "@packages/shared-types";

import { loadProposalHistory, type ProposalHistoryRow } from "../data/overview.js";

import {
  computeMaxDrawdownSegment,
  computePaperKpis,
  loadLatestSnapshotForOwner,
  loadQqqBenchmarkSeries,
  loadSnapshotSeriesForOwner,
  resolveReturnSeries,
  type BenchmarkSeries,
  type DrawdownSegment,
  type OwnerSnapshot,
  type PaperKpis,
  type PerformanceBasisGap,
  type ReturnSeriesGap,
  type SnapshotPosition,
  type SnapshotSeriesPoint
} from "../data/snapshots.js";
import { loadPositionDailyMoves, type PositionDailyMove } from "../data/stock-facts.js";
import { renderUnauthorizedPage, resolveIdentity } from "../identity.js";
import { createCsrfToken } from "../csrf.js";
import { renderEmptyState } from "../render/empty-state.js";
import {
  accountCurrencyLabel,
  describeDataDay,
  describeDataInstant,
  formatAccountAmount,
  formatBeijingShortTime,
  formatPercentUnits
} from "../render/format.js";
import { html, joinHtml, trustedHtml, type Html } from "../render/html.js";
import { freshnessPillClass, renderPage, unknownDataTime, type Freshness } from "../render/layout.js";

export interface PaperRouteDeps {
  db: DatabaseSync;
  /** Injectable clock for deterministic tests; defaults to wall clock. */
  now?: () => Date;
}

// v7 migration placeholder (packages/shared-types database.ts) - not a real
// person, must never appear as a switchable member. Mirrors identity.ts's
// LEGACY_SYSTEM_MEMBER_ID guard (re-declared, not imported, per that file's
// own documented "re-declare the literal, comment cross-references the
// source of truth" convention already used across this codebase).
const LEGACY_SYSTEM_MEMBER_ID = "__legacy_system__";

/** How many of the owner's most recent snapshots to pull for the KPI/curve
 * math. Generous on purpose: `computePaperKpis`'s 今日/累计/最大回撤 all need
 * enough history in the SAME series to find "yesterday" or "the start" -
 * too small a limit silently starves them into 数据不足 even when older rows
 * exist in the database. Cheap: it's one bounded SQL LIMIT. */
const SERIES_LIMIT = 500;

/** Same 90-minute freshness threshold as routes/home.ts's own
 * SNAPSHOT_FRESH_WINDOW_MS - each page owns its freshness rule (see that
 * file's comment); this is a separate constant, not a shared import, but is
 * intentionally the same value for a consistent "is this stale" feel. */
const SNAPSHOT_FRESH_WINDOW_MS = 90 * 60 * 1000;

const PRICE_SOURCE_LABELS: Record<string, string> = {
  cost: "按成本估值",
  zero: "按0估值"
};

// Categorical palette validated via the dataviz skill's
// scripts/validate_palette.js against this app's own card surfaces
// (light #FFFFFF, dark #101627) - ALL CHECKS PASS for both. Used for: (a)
// the compare-mode net-worth overlay (series-1 = self, series-5 = the other
// member - two arbitrary-but-fixed, maximally-separated slots from the
// validated set) and (b) the position-distribution donut (series-1..5, top
// 5 holdings by value). A 6th+ donut slice folds into "其他" using the
// palette's documented Muted role (#898781, identical in both themes) -
// never a synthesized 6th hue (skill: "a 9th series is never a generated
// hue - it folds into Other").
const SERIES_COLORS_LIGHT = ["#2a78d6", "#1baf7a", "#eda100", "#008300", "#4a3aa7"];
const SERIES_COLORS_DARK = ["#3987e5", "#199e70", "#c98500", "#008300", "#9085e9"];
const OTHER_SLICE_COLOR = "#898781";

const PAPER_PAGE_STYLE = trustedHtml(`<style>
:root, :root[data-theme="light"]{ --series-1:${SERIES_COLORS_LIGHT[0]}; --series-2:${SERIES_COLORS_LIGHT[1]}; --series-3:${SERIES_COLORS_LIGHT[2]}; --series-4:${SERIES_COLORS_LIGHT[3]}; --series-5:${SERIES_COLORS_LIGHT[4]}; }
:root[data-theme="dark"]{ --series-1:${SERIES_COLORS_DARK[0]}; --series-2:${SERIES_COLORS_DARK[1]}; --series-3:${SERIES_COLORS_DARK[2]}; --series-4:${SERIES_COLORS_DARK[3]}; --series-5:${SERIES_COLORS_DARK[4]}; }
.member-chip{display:inline-flex;align-items:center;border:1px solid var(--line);border-radius:999px;padding:6px 14px;font-size:13px;margin:0 8px 8px 0}
.member-chip.on{background:var(--accent-soft);color:var(--accent);border-color:var(--accent-border);font-weight:600}
.member-slot{display:inline-flex;align-items:center;margin-right:10px}
.compare-entry{font-size:12px;color:var(--accent);margin:0 4px 8px -4px;white-space:nowrap}
.compare-entry.off{color:var(--sub);opacity:.55;cursor:not-allowed}
.sr-note{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.legend-row{display:flex;align-items:center;gap:6px;font-size:12px;color:var(--ink)}
.swatch{display:inline-block;width:9px;height:9px;border-radius:50%;flex:none}
.positions-table th,.positions-table td{white-space:nowrap;padding:6px 8px;text-align:left}
.positions-table th{border-bottom:1px solid var(--line);color:var(--sub);font-weight:600}
.positions-table td{border-bottom:1px dashed var(--line)}
.positions-table td.num,.positions-table th.num{text-align:right}
tr.degraded td{background:var(--amber-bg)}
.move-list{display:flex;flex-direction:column;gap:6px}
.move-row{display:flex;align-items:center;gap:8px;font-size:12.5px}
.move-sym{flex:none;width:82px;color:var(--ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.move-track{position:relative;flex:1 1 auto;min-width:0;height:14px;background:var(--card2);border-radius:3px}
.move-axis{position:absolute;left:50%;top:0;bottom:0;width:1px;background:var(--line)}
.move-bar{position:absolute;top:2px;bottom:2px;border-radius:2px;min-width:1px}
.move-val{flex:none;width:66px;text-align:right}
.move-note{flex:1 1 auto;color:var(--sub)}
</style>`);

function sendHtml(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(body)
  });
  res.end(body);
}

function currentNow(deps: PaperRouteDeps): Date {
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

function listSwitchableMembers(db: DatabaseSync): Member[] {
  return new MemberRepository(db).listActive().filter((m) => m.id !== LEGACY_SYSTEM_MEMBER_ID);
}

// The ACCOUNT total, whose currency the broker states per snapshot - see
// data/snapshots.ts's OwnerSnapshot.reportingCurrency for why it must not be
// hardcoded. Position prices are a different question and are handled by the
// holdings table's own 币种 column (`renderPositionRow`).
function formatMoney(value: number, currency: string | null): string {
  return formatAccountAmount(value, currency);
}

function formatOptionalNumber(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value)
    ? value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : "—";
}

function formatSignedPercent(pct: number): string {
  const sign = pct >= 0 ? "+" : "";
  return `${sign}${pct.toFixed(2)}%`;
}

// ---------------------------------------------------------------------------
// Data loading (privacy gate lives HERE, before any snapshot query runs)
// ---------------------------------------------------------------------------

interface PaperViewData {
  visible: boolean;
  snapshot: OwnerSnapshot | null;
  series: SnapshotSeriesPoint[];
  kpis: PaperKpis;
  drawdown: DrawdownSegment | null;
  /** 持仓当日涨跌 for the bar chart, one entry per held symbol, ordered
   * largest-position-first (the same ordering the donut uses). Empty whenever
   * `snapshot` is null or `canSeePerformance` is false - the bar chart is part
   * of the SAME 战绩 surface the holdings table is, so it must never be
   * reachable when that surface is withheld. */
  dailyMoves: PositionDailyMove[];
  /** The QQQ benchmark aligned to `series` (F2). Empty in every shape when the
   * performance surface is withheld - `daily_facts` is not owner-scoped, but a
   * benchmark aligned to a hidden member's SESSIONS would leak which days that
   * member has snapshots for, so it stays behind the same gate. */
  benchmark: BenchmarkSeries;
}

/** Held symbols, largest market value first - the same price/quantity fallback
 * ladder computePositionShares uses (live price, else cost price, else 0), so
 * the bar chart and the donut can never disagree about what is held. */
function positionSymbolsByValue(positions: readonly SnapshotPosition[]): string[] {
  return positions
    .map((p) => {
      const price =
        typeof p.price === "number" && Number.isFinite(p.price)
          ? p.price
          : typeof p.costPrice === "number" && Number.isFinite(p.costPrice)
            ? p.costPrice
            : 0;
      const qty = typeof p.quantity === "number" && Number.isFinite(p.quantity) ? p.quantity : 0;
      return { symbol: p.symbol, value: Math.max(0, price * qty) };
    })
    .sort((a, b) => b.value - a.value)
    .map((p) => p.symbol);
}

/**
 * Loads the KPI/curve/holdings data for `target`, gated by
 * `canSeePerformance` - a caller who has ALREADY decided the viewer isn't
 * allowed to see `target`'s performance must pass `canSeePerformance: false`
 * and this function will not touch `official_paper_snapshots` for
 * `target.id` at all (returns the all-empty/all-null shape instead). This is
 * the one and only place either snapshot query for a NON-viewer target
 * happens, so the gate can never be accidentally bypassed by a second call
 * site forgetting to check first.
 */
function loadPaperViewData(db: DatabaseSync, target: Member, canSeePerformance: boolean): PaperViewData {
  const emptyBenchmark: BenchmarkSeries = { symbolLabel: "QQQ", points: [], unalignedSessions: [], rejected: [] };
  if (!canSeePerformance) {
    return {
      visible: false,
      snapshot: null,
      series: [],
      kpis: computePaperKpis([]),
      drawdown: null,
      dailyMoves: [],
      benchmark: emptyBenchmark
    };
  }
  const snapshot = loadLatestSnapshotForOwner(db, target.id);
  const series = loadSnapshotSeriesForOwner(db, target.id, SERIES_LIMIT);
  return {
    visible: true,
    snapshot,
    series,
    kpis: computePaperKpis(series),
    drawdown: computeMaxDrawdownSegment(series),
    dailyMoves: snapshot ? loadPositionDailyMoves(db, positionSymbolsByValue(snapshot.positions)) : [],
    benchmark: loadQqqBenchmarkSeries(db, series)
  };
}

// ---------------------------------------------------------------------------
// Member switcher
// ---------------------------------------------------------------------------

/**
 * 对比入口 (req §1.6: 「＋对比视图（两人净值曲线同图…良性竞赛）」) - the switcher
 * used to be chips only, with no way to reach `?compare=1` from the UI at all;
 * compare mode existed but was URL-only.
 *
 * Three shapes, decided by the SAME `show_performance` flag the compare
 * renderer itself honors, so the entry can never invite a comparison the page
 * would then refuse to draw:
 *   - the viewer's own chip -> no entry (comparing yourself with yourself is
 *     not a thing);
 *   - another member showing performance -> a real link;
 *   - another member hiding it -> greyed, `aria-disabled`, NOT a link, and it
 *     says why. Following it would land on a page that draws only the
 *     viewer's own curve plus 「对方未公开战绩」 (renderCurveCard), so an
 *     enabled link here would be an invitation to a dead end.
 */
function renderCompareEntry(member: Member, isViewer: boolean): Html {
  if (isViewer) {
    return trustedHtml("");
  }
  if (!member.showPerformance) {
    return html`<span
      class="compare-entry off"
      aria-disabled="true"
      title="${member.displayName}未公开战绩，无法对比"
      >对比 →<span class="sr-note">（对方未公开战绩）</span></span
    >`;
  }
  // `&amp;` (not a bare `&`) - this literal is the STATIC part of the template
  // and so is emitted verbatim, and a bare `&` in an attribute is invalid HTML.
  return html`<a class="compare-entry" href="/paper?member=${encodeURIComponent(member.id)}&amp;compare=1">对比 →</a>`;
}

function renderMemberChip(member: Member, active: boolean, isViewer: boolean): Html {
  const cls = active ? "member-chip on" : "member-chip";
  const href = `/paper?member=${encodeURIComponent(member.id)}`;
  return html`<span class="member-slot">
    <a class="${cls}" href="${href}">${member.displayName}</a>${renderCompareEntry(member, isViewer)}
  </span>`;
}

function renderMemberSwitcherCard(members: Member[], viewedId: string, viewerId: string, expanded = false): Html {
  const chips = joinHtml(members.map((m) => renderMemberChip(m, m.id === viewedId, m.id === viewerId)));
  return html`<section class="card w2 dt-w4">
    <details${expanded ? " open" : ""}>
      <summary style="cursor:pointer;font-size:12px;font-weight:600;color:var(--sub)">成员对比（可选）</summary>
      <p style="font-size:11.5px;color:var(--sub);margin:8px 0">默认只看自己的账户；这里是次要的自愿公开对比入口。</p>
      <div>${chips}</div>
    </details>
  </section>`;
}

// ---------------------------------------------------------------------------
// Hidden-performance placeholder (viewing another member, show_performance=0)
// ---------------------------------------------------------------------------

function renderHiddenPerformanceCard(target: Member): Html {
  return html`<section class="card w2 dt-w4">
    <h2>${target.displayName} 的模拟盘</h2>
    <p style="font-size:13px;color:var(--sub)">对方未公开战绩</p>
  </section>`;
}

// ---------------------------------------------------------------------------
// KPI row
// ---------------------------------------------------------------------------

/** Chinese wording for every `PerformanceBasisGap`, so a page never prints a
 * bare 数据不足 where the data layer knows the actual reason. Exhaustive by
 * type: adding a gap variant without a phrase here fails typecheck. */
const BASIS_GAP_TEXT: Record<PerformanceBasisGap, string> = {
  "no-account-data": "快照里没有券商返回的账户资金段",
  "no-currency-evidence": "快照里既没有入金的现金账户，也没有可估值的持仓",
  "mixed-currencies": "现金与持仓跨多个币种，没有不经汇率折算就能得到的总额",
  "position-not-valued": "有持仓连产出端自己都没能估出价（priceSource 为 zero 或没有价格）"
};

/**
 * Why 今日/累计/最大回撤 are all missing, in words. F1: the point of naming the
 * reason is that this page used to print a NUMBER here - 累计 -10.19%, 最大回撤
 * -10.20% - for an account that never traded, because it differenced two
 * broker-converted HKD aggregates across a rate-table jump. If the honest
 * figure cannot be computed, the reason is the deliverable.
 */
function describeReturnGap(gap: ReturnSeriesGap): string {
  if (gap.kind === "mixed-basis-currency") {
    return `这段历史里账户的计价币种发生过变化（${gap.currencies.join(" → ")}），跨币种相减得不到收益率，本页不会替你挑一个汇率把它们接起来。`;
  }
  const reasons = gap.gaps.map((item) => BASIS_GAP_TEXT[item]).join("；");
  const base = `可用于计算收益率的快照只有 ${gap.usable} 个（至少要 2 个）。`;
  return reasons.length > 0 ? `${base}其余快照的原因：${reasons}。` : base;
}

/** Rates are quotients of two broker figures; 4 decimals is enough to make a
 * peg break visible (7.8016 vs 7.0082) without implying more precision. */
function formatRate(rate: number): string {
  return rate.toFixed(4);
}

/**
 * The disclosure that has to sit next to 净值 once we know that number is a
 * converted aggregate. It says three things a reader cannot get from the
 * number itself: which currency the money is actually in, that the printed
 * figure went through the broker's rate table, and - when the implied rate
 * moved - exactly when and by how much, so a step in 净值 that no trade caused
 * is attributable instead of mysterious.
 */
function renderFxDisclosure(kpis: PaperKpis): Html {
  const fx = kpis.fxConversion;
  if (!fx) {
    return trustedHtml("");
  }
  const lastChange = fx.rateChanges.at(-1);
  const changeNote = lastChange
    ? `这个折算率在本段历史里变过 ${fx.rateChanges.length} 次，最近一次是 ${formatBeijingShortTime(lastChange.fetchedAt)} 从 ${formatRate(lastChange.fromRate)} 跳到 ${formatRate(lastChange.toRate)}；净值在那一刻的跳动来自折算率，不是盈亏。`
    : "这个折算率在本段历史里没有变过。";
  return html`<p style="font-size:11.5px;color:var(--sub);margin:8px 0 0;line-height:1.7">
    净值是券商按自己的汇率表折出的 ${accountCurrencyLabel(fx.reportingCurrency)} 口径；账户里的钱实际是
    ${accountCurrencyLabel(fx.heldCurrency)}。按券商自己的两个数字反推，折算率区间
    ${formatRate(fx.minRate)}–${formatRate(fx.maxRate)}（最新 ${formatRate(fx.latestRate)}）。${changeNote}
    右侧三个百分比都按 ${accountCurrencyLabel(kpis.basisCurrency ?? fx.heldCurrency)} 口径算，不经过任何汇率。
  </p>`;
}

function renderKpiRowCard(kpis: PaperKpis): Html {
  const netAssetsDisplay =
    kpis.netAssets === null ? "数据不足" : formatMoney(kpis.netAssets, kpis.reportingCurrency);
  const today =
    kpis.todayChangePct === null
      ? { display: "数据不足", cls: "" }
      : { display: formatSignedPercent(kpis.todayChangePct), cls: kpis.todayChangePct >= 0 ? "u" : "d" };
  const cumulative =
    kpis.cumulativeChangePct === null
      ? { display: "数据不足", cls: "" }
      : { display: formatSignedPercent(kpis.cumulativeChangePct), cls: kpis.cumulativeChangePct >= 0 ? "u" : "d" };
  const drawdown =
    kpis.maxDrawdownPct === null
      ? { display: "数据不足", cls: "" }
      : { display: `${kpis.maxDrawdownPct.toFixed(2)}%`, cls: kpis.maxDrawdownPct < 0 ? "d" : "" };
  // Exactly one of these two notes renders: the reason the percentages are
  // missing, or (when they are present) what they were measured in.
  const gapNote = kpis.returnGap
    ? html`<p style="font-size:11.5px;color:var(--sub);margin:8px 0 0;line-height:1.7">
        今日 / 累计 / 最大回撤 都算不出来：${describeReturnGap(kpis.returnGap)}
      </p>`
    : renderFxDisclosure(kpis);

  return html`<section class="card w2 dt-w4">
    <h2>KPI</h2>
    <div class="kpirow">
      <div class="kpi-main"><div class="num mono">${netAssetsDisplay}</div><div class="lbl">净值</div></div>
      <div class="kpi"><div class="num mono ${today.cls}">${today.display}</div><div class="lbl">今日</div></div>
      <div class="kpi"><div class="num mono ${cumulative.cls}">${cumulative.display}</div><div class="lbl">累计</div></div>
      <div class="kpi"><div class="num mono ${drawdown.cls}">${drawdown.display}</div><div class="lbl">最大回撤</div></div>
    </div>
    ${gapNote}
  </section>`;
}

// ---------------------------------------------------------------------------
// Net-worth curve (solo, or self+other overlay in compare mode)
// ---------------------------------------------------------------------------

const CURVE_VIEW_WIDTH = 280;
const CURVE_VIEW_HEIGHT = 64;
const CURVE_Y_PADDING = 6;

interface UsablePoint {
  /** Index into the ORIGINAL series array (not into the usable subset), so a
   * drawdown segment and a benchmark observation can both address a plotted
   * point by the same key. */
  index: number;
  value: number;
}

interface PlottedPoint extends UsablePoint {
  x: number;
  y: number;
}

/**
 * The points this curve may plot: the series' FX-FREE BASIS values, via the
 * same `resolveReturnSeries` gate the KPI numbers go through, so the picture
 * and the figures can never be built from different sets.
 *
 * F1 (2026-07-30): this used to plot `netAssets`, which on the live account is
 * a broker-converted HKD aggregate. The curve therefore showed a ~10% cliff
 * between the 07-22 and 07-23 sessions - and the drawdown annotation pointed
 * right at it - for an account that had not traded once. The cliff was the
 * broker's implied HKD/USD rate stepping 7.8016 -> 7.0082. Fixing only the KPI
 * numbers would have left the same lie in the picture.
 */
function usablePoints(series: ReadonlyArray<SnapshotSeriesPoint>): UsablePoint[] {
  const resolved = resolveReturnSeries(series);
  return resolved.ok ? resolved.points.map((point) => ({ index: point.index, value: point.value })) : [];
}

/** Rebases points to "% change from `baseline`" so two series measured in
 * different units (one member's net worth vs. another's, or net worth vs. an
 * index level) can share one y scale. Returns null for a zero baseline - there
 * is no percentage off zero. */
function indexToPercent(points: ReadonlyArray<UsablePoint>, baseline: number): UsablePoint[] | null {
  if (baseline === 0 || !Number.isFinite(baseline)) {
    return null;
  }
  return points.map((point) => ({ index: point.index, value: ((point.value - baseline) / baseline) * 100 }));
}

function plotPoints(points: ReadonlyArray<UsablePoint>, range: { min: number; max: number }): PlottedPoint[] {
  const span = range.max - range.min || 1;
  const innerHeight = CURVE_VIEW_HEIGHT - CURVE_Y_PADDING * 2;
  const stepX = points.length > 1 ? CURVE_VIEW_WIDTH / (points.length - 1) : 0;
  return points.map((p, i) => ({
    ...p,
    x: points.length > 1 ? i * stepX : CURVE_VIEW_WIDTH / 2,
    y: CURVE_Y_PADDING + innerHeight - ((p.value - range.min) / span) * innerHeight
  }));
}

function pointsToSvgString(points: ReadonlyArray<PlottedPoint>): string {
  return points.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
}

function renderDrawdownHighlight(points: ReadonlyArray<PlottedPoint>, drawdown: DrawdownSegment | null): Html {
  if (!drawdown || drawdown.peakIndex === drawdown.troughIndex) {
    return trustedHtml("");
  }
  const peak = points.find((p) => p.index === drawdown.peakIndex);
  const trough = points.find((p) => p.index === drawdown.troughIndex);
  if (!peak || !trough) {
    return trustedHtml("");
  }
  return html`<g data-role="drawdown-segment" aria-label="最大回撤区间">
    <line x1="${peak.x.toFixed(1)}" y1="${peak.y.toFixed(1)}" x2="${trough.x.toFixed(1)}" y2="${trough.y.toFixed(1)}" stroke="var(--down)" stroke-width="3" stroke-dasharray="3 2"/>
    <circle cx="${peak.x.toFixed(1)}" cy="${peak.y.toFixed(1)}" r="2.5" fill="var(--down)"/>
    <circle cx="${trough.x.toFixed(1)}" cy="${trough.y.toFixed(1)}" r="2.5" fill="var(--down)"/>
  </g>`;
}

// ---------------------------------------------------------------------------
// F2 (req §1.6): the QQQ benchmark overlay
//
// The alignment rule and the live measurement behind it live in
// data/snapshots.ts's "F2" section header - read that first. What this half
// owns is the DRAWING, and the one rule that matters here: a line between two
// benchmark observations is a claim that nothing else happened in between. So
// observations are joined only across CONSECUTIVE US sessions
// (`BenchmarkPoint.joinsPrevious`, computed from the NYSE calendar); a session
// with no accepted close breaks the line, and an observation with no
// consecutive neighbour is drawn as a lone marker rather than wired into a
// polyline that would interpolate over the hole.
//
// The benchmark is drawn on the SINGLE-MEMBER 净值曲线 only. In compare mode
// each member's curve is rebased to its own first point, and a third line
// rebased to a different session's close would put three series on one axis
// with three different zero points - so compare mode gets the benchmark as a
// stated note instead of a mis-based line.
// ---------------------------------------------------------------------------

/** One drawable run of benchmark observations. Length 1 renders as a marker,
 * length >= 2 as a polyline. */
type BenchmarkRun = PlottedPoint[];

interface BenchmarkOverlay {
  runs: BenchmarkRun[];
  /** Indexed % return of the benchmark over the aligned window. */
  benchmarkReturnPct: number;
  /** Indexed % return of THIS ACCOUNT over the SAME window - the first to the
   * last aligned session, not the full series - so the two numbers next to
   * each other cover one identical span. */
  selfReturnPct: number;
  firstSession: string;
  lastSession: string;
  /** Every plotted self point, rebased onto the benchmark's baseline session. */
  selfPoints: PlottedPoint[];
}

/**
 * Rebases the account curve and the benchmark onto one shared % scale, both
 * zeroed at the FIRST aligned session, and slices the benchmark into
 * consecutive-session runs. Returns null whenever fewer than two sessions
 * aligned (one point is not a curve, and its "return" would be 0% by
 * construction - a fabricated flat line), or when the baseline values cannot
 * carry a percentage.
 */
function buildBenchmarkOverlay(
  selfUsable: ReadonlyArray<UsablePoint>,
  benchmark: BenchmarkSeries
): BenchmarkOverlay | null {
  const aligned = benchmark.points.filter((point) => selfUsable.some((self) => self.index === point.seriesIndex));
  const first = aligned[0];
  const last = aligned[aligned.length - 1];
  if (!first || !last || aligned.length < 2) {
    return null;
  }

  const selfByIndex = new Map(selfUsable.map((point) => [point.index, point.value]));
  const selfBaseline = selfByIndex.get(first.seriesIndex);
  if (selfBaseline === undefined) {
    return null;
  }
  const selfIndexed = indexToPercent(selfUsable, selfBaseline);
  const benchIndexed = indexToPercent(
    aligned.map((point) => ({ index: point.seriesIndex, value: point.price })),
    first.price
  );
  if (!selfIndexed || !benchIndexed) {
    return null;
  }

  const range = {
    min: Math.min(...selfIndexed.map((p) => p.value), ...benchIndexed.map((p) => p.value)),
    max: Math.max(...selfIndexed.map((p) => p.value), ...benchIndexed.map((p) => p.value))
  };
  const selfPoints = plotPoints(selfIndexed, range);
  // The benchmark shares the self curve's x axis: each observation sits at the
  // x of the snapshot it was aligned to (that session's last snapshot), looked
  // up rather than recomputed so the two series cannot drift apart.
  const xByIndex = new Map(selfPoints.map((point) => [point.index, point.x]));

  const runs: BenchmarkRun[] = [];
  benchIndexed.forEach((point, i) => {
    const x = xByIndex.get(point.index);
    const source = aligned[i] as (typeof aligned)[number];
    if (x === undefined) {
      return;
    }
    const plotted: PlottedPoint = {
      index: point.index,
      value: point.value,
      x,
      y: CURVE_Y_PADDING + (CURVE_VIEW_HEIGHT - CURVE_Y_PADDING * 2)
        - ((point.value - range.min) / (range.max - range.min || 1)) * (CURVE_VIEW_HEIGHT - CURVE_Y_PADDING * 2)
    };
    const currentRun = runs[runs.length - 1];
    if (source.joinsPrevious && currentRun) {
      currentRun.push(plotted);
      return;
    }
    runs.push([plotted]);
  });

  const selfEnd = selfByIndex.get(last.seriesIndex);
  if (selfEnd === undefined || selfBaseline === 0) {
    return null;
  }
  return {
    runs,
    benchmarkReturnPct: ((last.price - first.price) / first.price) * 100,
    selfReturnPct: ((selfEnd - selfBaseline) / selfBaseline) * 100,
    firstSession: first.sessionDate,
    lastSession: last.sessionDate,
    selfPoints
  };
}

function renderBenchmarkRuns(overlay: BenchmarkOverlay): Html {
  const drawn = overlay.runs.map((run) => {
    const marker = joinHtml(
      run.map(
        (point) =>
          html`<circle cx="${point.x.toFixed(1)}" cy="${point.y.toFixed(1)}" r="2" fill="var(--series-3)"/>`
      )
    );
    if (run.length < 2) {
      return marker;
    }
    return html`<polyline points="${pointsToSvgString(run)}" fill="none" stroke="var(--series-3)" stroke-width="1.6" stroke-dasharray="5 3"/>${marker}`;
  });
  return html`<g data-role="benchmark-qqq" aria-label="QQQ 基准（每日收盘）">${joinHtml(drawn)}</g>`;
}

/** Which sessions could not be aligned, and why the rows behind them were not
 * usable - the disclosure that replaces the drawn line for those sessions. */
function renderBenchmarkGapNote(benchmark: BenchmarkSeries): Html {
  const parts: string[] = [];
  if (benchmark.unalignedSessions.length > 0) {
    parts.push(`曲线覆盖的 ${benchmark.unalignedSessions.length} 个美股交易日没有可用收盘价（${benchmark.unalignedSessions.join("、")}），这些点整段跳过，不做插值`);
  }
  if (benchmark.rejected.length > 0) {
    const reasons = benchmark.rejected.map((item) => `${item.filedUnder}：${item.reason}`).join("；");
    parts.push(`daily_facts 里被排除的行——${reasons}`);
  }
  if (parts.length === 0) {
    return trustedHtml("");
  }
  return html`<p style="font-size:11px;color:var(--sub);margin:4px 0 0;line-height:1.7">${parts.join("。")}。</p>`;
}

/**
 * The benchmark status line. Three shapes, and none of them claims more than
 * the table holds: a drawn comparison with both same-window returns; a stated
 * "not enough aligned sessions" with the reasons; or, in compare mode, a
 * pointer to the single-member view.
 */
function renderBenchmarkNote(benchmark: BenchmarkSeries, overlay: BenchmarkOverlay | null, compareMode: boolean): Html {
  if (compareMode) {
    return html`<div class="vs">基准对比（vs QQQ）：<span style="color:var(--sub)">基准线画在单人视图的净值曲线上——对比视图里两人曲线各以自己的首个数据点为基期，再叠一条以某个收盘日为基期的线会让三条线的零点互不相同。</span></div>`;
  }
  if (!overlay) {
    return html`<div class="vs">基准对比（vs QQQ）：<span style="color:var(--sub)">对不上足够的交易日，这条线不画。</span>
      ${renderBenchmarkGapNote(benchmark)}
    </div>`;
  }
  const selfCls = overlay.selfReturnPct >= 0 ? "u" : "d";
  const benchCls = overlay.benchmarkReturnPct >= 0 ? "u" : "d";
  return html`<div class="vs">
    <div class="legend-row" style="margin-bottom:3px">
      <span class="swatch" style="background:var(--accent)"></span>本账户
      <span class="swatch" style="background:var(--series-3);margin-left:10px"></span>QQQ（每日收盘）
    </div>
    同期（${overlay.firstSession} → ${overlay.lastSession} 两个美股收盘）：本账户
    <span class="mono ${selfCls}">${formatSignedPercent(overlay.selfReturnPct)}</span>，QQQ
    <span class="mono ${benchCls}">${formatSignedPercent(overlay.benchmarkReturnPct)}</span>。
    本账户取每个交易日最后一张快照（收盘前最后一次抓取）与当日 QQQ 收盘价对齐；只有相邻交易日之间才连线。
    ${renderBenchmarkGapNote(benchmark)}
  </div>`;
}

function renderCurveCard(
  series: SnapshotSeriesPoint[],
  drawdown: DrawdownSegment | null,
  benchmark: BenchmarkSeries,
  compare?: { otherSeries: SnapshotSeriesPoint[] | null; otherDisplayName: string; otherHidden: boolean }
): Html {
  if (series.length === 0) {
    return html`<section class="card w2 dt-w2">
      <h2>净值曲线</h2>
      ${renderEmptyState(
        "还没有任何模拟盘快照，画不出净值曲线。",
        "快照由 mini 上的长桥模拟盘监控每交易日抓取；开好模拟盘账户并把凭据交给平台托管后，下一个交易日起才会有点。"
      )}
    </section>`;
  }

  const selfUsable = usablePoints(series);
  if (selfUsable.length < 2) {
    // Same gate as the KPI row, so the two can never disagree about whether
    // this account has a plottable series - and the reason is the KPI row's
    // reason, restated for a reader looking at the empty chart.
    const gap = resolveReturnSeries(series);
    return html`<section class="card w2 dt-w2">
      <h2>净值曲线</h2>
      ${renderEmptyState(
        "画不出净值曲线：没有两个可比的净值点。",
        gap.ok
          ? "曲线至少要两个可用净值点；这里不会用单点插值出一条假曲线。"
          : `${describeReturnGap(gap.gap)}曲线只画不经汇率折算的同币种净值，不会拿券商折出的汇总口径充数。`
      )}
    </section>`;
  }

  if (!compare) {
    const overlay = buildBenchmarkOverlay(selfUsable, benchmark);
    // With a benchmark, both series are rebased to % off the first aligned
    // session (see buildBenchmarkOverlay). Rebasing is an affine transform, so
    // the account curve's SHAPE - and therefore the drawdown annotation - is
    // identical either way; only the shared y scale changes.
    const points = overlay
      ? overlay.selfPoints
      : plotPoints(selfUsable, {
          min: Math.min(...selfUsable.map((p) => p.value)),
          max: Math.max(...selfUsable.map((p) => p.value))
        });
    return html`<section class="card w2 dt-w2">
      <h2>净值曲线</h2>
      <svg width="100%" height="${CURVE_VIEW_HEIGHT}" viewBox="0 0 ${CURVE_VIEW_WIDTH} ${CURVE_VIEW_HEIGHT}" preserveAspectRatio="none" aria-label="净值曲线" role="img">
        <polyline points="${pointsToSvgString(points)}" fill="none" stroke="var(--accent)" stroke-width="2"/>
        ${overlay ? renderBenchmarkRuns(overlay) : trustedHtml("")}
        ${renderDrawdownHighlight(points, drawdown)}
      </svg>
      ${renderBenchmarkNote(benchmark, overlay, false)}
    </section>`;
  }

  // Compare mode: rebase both members' curves to % off their own first usable
  // point so two accounts at wildly different sizes share one scale.
  const selfFirst = selfUsable[0] as UsablePoint;
  const selfIndexedUsable = indexToPercent(selfUsable, selfFirst.value) ?? [];

  if (compare.otherHidden || !compare.otherSeries) {
    const range = {
      min: Math.min(...selfIndexedUsable.map((p) => p.value)),
      max: Math.max(...selfIndexedUsable.map((p) => p.value))
    };
    const points = plotPoints(selfIndexedUsable, range);
    const hiddenNote = compare.otherHidden
      ? html`<div class="vs">对方未公开战绩</div>`
      : compare.otherDisplayName === ""
        ? html`<div class="vs">选择上方成员以对比净值曲线</div>`
        : trustedHtml("");
    return html`<section class="card w2 dt-w2">
      <h2>净值曲线对比</h2>
      <svg width="100%" height="${CURVE_VIEW_HEIGHT}" viewBox="0 0 ${CURVE_VIEW_WIDTH} ${CURVE_VIEW_HEIGHT}" preserveAspectRatio="none" aria-label="净值曲线（仅本人）" role="img">
        <polyline points="${pointsToSvgString(points)}" fill="none" stroke="var(--series-1)" stroke-width="2"/>
      </svg>
      ${hiddenNote}
      ${renderBenchmarkNote(benchmark, null, true)}
    </section>`;
  }

  const otherUsable = usablePoints(compare.otherSeries);
  const otherFirst = otherUsable[0];
  const otherIndexedUsable = otherFirst ? indexToPercent(otherUsable, otherFirst.value) ?? [] : [];
  const allValues = [...selfIndexedUsable.map((p) => p.value), ...otherIndexedUsable.map((p) => p.value)];
  const range = { min: Math.min(...allValues), max: Math.max(...allValues) };
  const selfPoints = plotPoints(selfIndexedUsable, range);
  const otherPoints = plotPoints(otherIndexedUsable, range);

  return html`<section class="card w2 dt-w2">
    <h2>净值曲线对比</h2>
    <svg width="100%" height="${CURVE_VIEW_HEIGHT}" viewBox="0 0 ${CURVE_VIEW_WIDTH} ${CURVE_VIEW_HEIGHT}" preserveAspectRatio="none" aria-label="净值曲线对比（指数化收益率）" role="img">
      <polyline points="${pointsToSvgString(selfPoints)}" fill="none" stroke="var(--series-1)" stroke-width="2"/>
      <polyline points="${pointsToSvgString(otherPoints)}" fill="none" stroke="var(--series-5)" stroke-width="2" stroke-dasharray="4 3"/>
    </svg>
    <div class="legend-row"><span class="swatch" style="background:var(--series-1)"></span>我<span class="swatch" style="background:var(--series-5);margin-left:10px"></span>${compare.otherDisplayName}</div>
    ${renderBenchmarkNote(benchmark, null, true)}
  </section>`;
}

// ---------------------------------------------------------------------------
// Holdings table
// ---------------------------------------------------------------------------

/** The currency a position's 成本价/现价 are quoted in, as the broker's own
 * position row states it (live rows carry `"USD"` for `QQQ.US`). A row that
 * does not say gets an explicit marker, never a plausible-looking blank: two
 * bare numbers in the same column are read as the same unit, and a US and an
 * HK holding side by side are not. */
function positionCurrencyText(position: SnapshotPosition): string {
  return typeof position.currency === "string" && position.currency.trim().length > 0
    ? accountCurrencyLabel(position.currency.trim().toUpperCase())
    : "币种未知";
}

function renderPositionRow(position: SnapshotPosition): Html {
  const degradedLabel = position.priceSource ? PRICE_SOURCE_LABELS[position.priceSource] : undefined;
  const badge = degradedLabel
    ? html`<span class="pill warn">${degradedLabel}</span>`
    : html`<span class="pill ok">按行情估值</span>`;
  return html`<tr class="${degradedLabel ? "degraded" : ""}">
    <td class="mono">${position.symbol}</td>
    <td class="mono num">${formatOptionalNumber(position.quantity)}</td>
    <td class="mono num">${formatOptionalNumber(position.costPrice)}</td>
    <td class="mono num">${formatOptionalNumber(position.price)}</td>
    <td>${positionCurrencyText(position)}</td>
    <td>${badge}</td>
  </tr>`;
}

function renderPositionsTableCard(snapshot: OwnerSnapshot | null): Html {
  if (!snapshot || snapshot.positions.length === 0) {
    return html`<section class="card w2 dt-w4">
      <h2>持仓</h2>
      ${renderEmptyState(
        "最近一次快照里没有持仓。",
        "空仓和「没抓到快照」是两回事：这里显示的是最近一次成功抓取的快照内容，它当时确实是空仓。"
      )}
    </section>`;
  }

  return html`<section class="card w2 dt-w4">
    <h2>持仓</h2>
    <div style="overflow-x:auto">
      <table class="positions-table" style="width:100%;border-collapse:collapse;font-size:12.5px">
        <thead><tr>
          <th>代码</th><th class="num">数量</th><th class="num">成本价</th><th class="num">现价</th><th>币种</th><th>估值来源</th>
        </tr></thead>
        <tbody>${joinHtml(snapshot.positions.map(renderPositionRow))}</tbody>
      </table>
    </div>
  </section>`;
}

// ---------------------------------------------------------------------------
// 持仓当日涨跌条形图 (req §1.6)
//
// Until 2026-07-30 this card printed a fixed "数据不足——当日涨跌需行情接入
// （P6）". Both halves of that sentence were wrong: P6 shipped weeks earlier,
// and the quote data was never missing - report-facts.mjs has been writing a
// signed `quote.pct` fact per (trading_day, symbol) all along (verified on the
// deployed mini: `SELECT DISTINCT fact_key FROM stock_facts` lists
// quote.pct/quote.last/quote.prevClose). The card simply never joined to it.
//
// Bars are divergent around a centre line, 绿涨红跌 per §1.3's colour rule,
// scaled to the largest ABSOLUTE move in the set so the widest bar is always
// full-width and the rest are read against it. A symbol with no usable
// `quote.pct` gets its producer-supplied reason in words instead of a
// zero-width bar (§0.4: a computed 0 is a fabrication).
// ---------------------------------------------------------------------------

/** Half-width of the plot, in percent of the row - a +x% and a -x% move must
 * draw the same length in opposite directions, so each side gets half. */
const MOVE_BAR_HALF_WIDTH_PCT = 50;

function renderDailyMoveRow(move: PositionDailyMove, scale: number): Html {
  if (move.pct === null) {
    return html`<div class="move-row">
      <span class="move-sym">${move.symbol}</span>
      <span class="move-note">${move.reason ?? "当日涨跌不可得"}</span>
    </div>`;
  }
  const up = move.pct >= 0;
  // `scale` is the largest absolute move in the set and is only ever used as a
  // divisor here, where the caller has already guaranteed it is > 0.
  const width = (Math.abs(move.pct) / scale) * MOVE_BAR_HALF_WIDTH_PCT;
  const bar = up
    ? html`<span class="move-bar" style="left:50%;width:${width.toFixed(2)}%;background:var(--up)"></span>`
    : html`<span class="move-bar" style="right:50%;width:${width.toFixed(2)}%;background:var(--down)"></span>`;
  return html`<div class="move-row">
    <span class="move-sym">${move.symbol}</span>
    <span class="move-track"><span class="move-axis"></span>${bar}</span>
    <span class="move-val mono ${up ? "u" : "d"}">${formatPercentUnits(move.pct)}</span>
  </div>`;
}

function renderDailyMoveBarsCard(moves: readonly PositionDailyMove[], now: Date): Html {
  if (moves.length === 0) {
    return html`<section class="card w2 dt-w2">
      <h2>持仓当日涨跌</h2>
      ${renderEmptyState("没有持仓，画不出当日涨跌。", "这张图按最近一次快照里的持仓逐只取当日涨跌幅；空仓时没有可画的条目。")}
    </section>`;
  }
  const scale = Math.max(...moves.map((move) => (move.pct === null ? 0 : Math.abs(move.pct))));
  const plottable = moves.filter((move) => move.pct !== null);
  if (plottable.length === 0 || scale <= 0) {
    // Either nothing has a quote, or every quote says exactly 0.00% - in both
    // cases there is no bar length to scale against. Say which, don't draw.
    return html`<section class="card w2 dt-w2">
      <h2>持仓当日涨跌</h2>
      ${renderEmptyState(
        plottable.length === 0 ? "持仓都取不到当日涨跌。" : "持仓当日涨跌全为 0.00%，没有可画的长度。",
        plottable.length === 0
          ? "逐只原因见下方；这里不会用 0% 代替取不到。"
          : "条形按最大绝对涨跌幅缩放；全为 0 时任何一根都没有长度。"
      )}
      <div class="move-list" style="margin-top:8px">${joinHtml(moves.map((move) => renderDailyMoveRow(move, 1)))}</div>
    </section>`;
  }
  // Every plottable row shares one trading day in practice (one snapshot, one
  // day's facts), but do not assume it: label the newest and let the rest be
  // read from their own rows if they ever diverge.
  const days = [...new Set(plottable.map((move) => move.tradingDay).filter((day): day is string => day !== null))].sort();
  const newest = days.at(-1);
  return html`<section class="card w2 dt-w2">
    <h2>持仓当日涨跌</h2>
    <p style="font-size:11.5px;color:var(--sub);margin:-2px 0 8px">
      ${newest ? `数据日：${describeDataDay(newest, now)}` : "数据日未知"}${days.length > 1 ? `（另含 ${days.length - 1} 个更早的数据日）` : ""}
    </p>
    <div class="move-list">${joinHtml(moves.map((move) => renderDailyMoveRow(move, scale)))}</div>
  </section>`;
}

// ---------------------------------------------------------------------------
// 仓位分布环图
// ---------------------------------------------------------------------------

interface PositionShare {
  symbol: string;
  pct: number;
}

/** Either a real distribution, or the stated reason there isn't one. F1's
 * class, one level down from the KPI row: `pct` here is one position's value
 * over the TOTAL of all of them, so positions quoted in different currencies
 * would produce weights summing to 100% that describe no portfolio at all. */
type PositionDistribution =
  | { ok: true; shares: PositionShare[] }
  | { ok: false; reason: "empty" }
  | { ok: false; reason: "mixed-currencies"; currencies: string[] };

const MAX_DONUT_SLOTS = 5;

function computePositionShares(positions: readonly SnapshotPosition[]): PositionDistribution {
  const withValue = positions.map((p) => {
    const price =
      typeof p.price === "number" && Number.isFinite(p.price)
        ? p.price
        : typeof p.costPrice === "number" && Number.isFinite(p.costPrice)
          ? p.costPrice
          : 0;
    const qty = typeof p.quantity === "number" && Number.isFinite(p.quantity) ? p.quantity : 0;
    const currency =
      typeof p.currency === "string" && p.currency.trim().length > 0 ? p.currency.trim().toUpperCase() : null;
    return { symbol: p.symbol, value: Math.max(0, price * qty), currency };
  });

  const held = withValue.filter((p) => p.value > 0);
  const total = held.reduce((sum, p) => sum + p.value, 0);
  if (total <= 0) {
    return { ok: false, reason: "empty" };
  }

  // Only the positions that actually contribute to the total matter here - a
  // zero-value row cannot skew a weight, so its currency does not either.
  const currencies = [...new Set(held.map((p) => p.currency ?? "未知"))];
  if (currencies.length > 1) {
    return { ok: false, reason: "mixed-currencies", currencies };
  }

  const shares = held
    .sort((a, b) => b.value - a.value)
    .map((p) => ({ symbol: p.symbol, pct: (p.value / total) * 100 }));

  if (shares.length <= MAX_DONUT_SLOTS) {
    return { ok: true, shares };
  }
  const top = shares.slice(0, MAX_DONUT_SLOTS);
  const restPct = shares.slice(MAX_DONUT_SLOTS).reduce((sum, p) => sum + p.pct, 0);
  return { ok: true, shares: [...top, { symbol: "其他", pct: restPct }] };
}

function renderDonutSvg(shares: readonly PositionShare[]): Html {
  const r = 26;
  const circumference = 2 * Math.PI * r;
  const gap = 1.5; // small stroke-unit spacer between slices (dataviz skill: visible gap between adjacent fills)

  let offsetAccum = 0;
  const segments = shares.map((share, i) => {
    const color = share.symbol === "其他" ? OTHER_SLICE_COLOR : `var(--series-${i + 1})`;
    const rawDash = (share.pct / 100) * circumference;
    const dash = Math.max(0, rawDash - gap);
    const dashoffset = -offsetAccum;
    offsetAccum += rawDash;
    return html`<circle cx="32" cy="32" r="${r}" fill="none" stroke="${color}" stroke-width="12" stroke-dasharray="${dash.toFixed(2)} ${(circumference - dash).toFixed(2)}" stroke-dashoffset="${dashoffset.toFixed(2)}" transform="rotate(-90 32 32)"/>`;
  });

  return html`<svg width="72" height="72" viewBox="0 0 64 64" aria-label="仓位分布环图" role="img">${joinHtml(segments)}</svg>`;
}

function renderDonutLegend(shares: readonly PositionShare[]): Html {
  const rows = shares.map((share, i) => {
    const color = share.symbol === "其他" ? OTHER_SLICE_COLOR : `var(--series-${i + 1})`;
    return html`<div class="legend-row"><span class="swatch" style="background:${color}"></span>${share.symbol} <span class="mono">${share.pct.toFixed(1)}%</span></div>`;
  });
  return html`<div style="display:flex;flex-direction:column;gap:4px">${joinHtml(rows)}</div>`;
}

function renderPositionDonutCard(snapshot: OwnerSnapshot | null): Html {
  const distribution: PositionDistribution = snapshot
    ? computePositionShares(snapshot.positions)
    : { ok: false, reason: "empty" };
  if (!distribution.ok) {
    return html`<section class="card w2 dt-w2">
      <h2>仓位分布</h2>
      ${distribution.reason === "empty"
        ? renderEmptyState("没有可分布的仓位。", "环图按最近一次快照里的持仓市值切分；空仓时没有可画的份额。")
        : renderEmptyState(
            `持仓跨 ${distribution.currencies.join(" / ")} 多个币种，画不出仓位占比。`,
            "占比是「单只市值 ÷ 全部持仓市值」；把不同币种的市值直接相加得出的百分比不描述任何真实组合，所以这里不画。要拿到占比，得先有一份可信的汇率来源。"
          )}
    </section>`;
  }
  return html`<section class="card w2 dt-w2">
    <h2>仓位分布</h2>
    <div style="display:flex;align-items:center;gap:16px">
      ${renderDonutSvg(distribution.shares)}
      ${renderDonutLegend(distribution.shares)}
    </div>
  </section>`;
}

// ---------------------------------------------------------------------------
// 提案与成交历史 (req §1.6: 五态徽章 + 点击进提案详情页). Until 2026-07-30 this
// card rendered a hard-coded "提案与成交历史 P6 上线" placeholder - a claim
// that outlived P6 by weeks and told a reader with real proposals in the
// database that the feature did not exist.
//
// PRIVACY: proposals are owner-private (routes/proposal.ts 403s on someone
// else's). This card is therefore only ever built from the VIEWER's own rows -
// it is never re-pointed at the member being viewed, so no switch of the
// member selector can reach another member's proposals.
//
// AND IT IS NOT RENDERED AT ALL ON SOMEONE ELSE'S PAGE (req §1.6, 2026-07-30):
// every other block on that page describes the member being viewed, so the
// viewer's own proposal history sitting among them reads as that member's.
// Compare mode is the exception and not an inconsistency - there the KPI row,
// holdings and donut are all pinned to the VIEWER's own account (see the
// module header), so this card is describing the same account they are.
// ---------------------------------------------------------------------------

const PROPOSAL_HISTORY_LIMIT = 20;

/** Proposal workflow states. `executed` means the execution service accepted
 * and submitted the ticket; only broker lifecycle evidence may say 成交. */
const PROPOSAL_STATUS_LABELS: Record<string, string> = {
  pending: "待审批",
  approved: "已批准",
  approved_half: "减半批准",
  rejected: "已拒绝",
  expired: "已作废",
  executed: "已提交券商 / 已执行",
  failed: "执行失败"
};

const PROPOSAL_STATUS_PILL: Record<string, string> = {
  pending: "warn",
  approved: "ok",
  approved_half: "ok",
  rejected: "",
  expired: "",
  executed: "ok",
  failed: "warn"
};

const PROPOSAL_SIDE_LABELS: Record<string, string> = { buy: "买入", sell: "卖出" };

function proposalHistoryStatus(row: ProposalHistoryRow): string {
  const broker = (row.brokerStatus ?? "").toLowerCase();
  const stage = (row.lifecycleStage ?? "").toLowerCase();
  if (stage === "filled" || broker === "filled") return "已成交";
  if (broker.includes("partial")) return "部分成交";
  if (stage === "cancelled" || broker === "cancelled" || broker === "canceled") return "已撤销";
  if (stage === "expired" || broker === "expired") return "已过期";
  if (stage === "rejected" || broker === "rejected") return "已拒绝";
  if (stage === "failed") return "执行失败";
  return PROPOSAL_STATUS_LABELS[row.status] ?? row.status;
}

function renderProposalHistoryRow(row: ProposalHistoryRow): Html {
  const statusLabel = proposalHistoryStatus(row);
  const pillClass = PROPOSAL_STATUS_PILL[row.status] ?? "";
  const side = PROPOSAL_SIDE_LABELS[row.side] ?? row.side;
  const when = row.decidedAt ?? row.createdAt;
  return html`<div class="alert">
    <time class="mono" title="${when}">${formatBeijingShortTime(when)}</time>
    <span><a href="/proposal/${row.id}" style="color:var(--accent)">${row.symbol} ${side} ${formatOptionalNumber(row.quantity)} 股</a></span>
    <span class="pill ${pillClass}" style="${pillClass === "" ? "background:var(--card2);color:var(--sub)" : ""}">${statusLabel}</span>
  </div>`;
}

function renderProposalsHistoryCard(proposals: ProposalHistoryRow[]): Html {
  const body =
    proposals.length > 0
      ? joinHtml(proposals.map(renderProposalHistoryRow))
      : renderEmptyState(
          "你还没有任何提案记录。",
          "可以直接在本页创建待审批提案，也可以在飞书里提出。创建只会发送审批卡，不会调用券商；24 小时无操作自动作废，没有本人明确批准的下单请求会被服务端拒绝。"
        );
  return html`<section class="card w2 dt-w4">
    <h2>提案与成交历史</h2>
    <p style="font-size:11.5px;color:var(--sub);margin:-2px 0 6px">只显示你自己的提案——提案是各人私有的；看别人的盘时这一区块整块不显示。</p>
    ${body}
  </section>`;
}

function renderProposalDraftCard(viewer: Member, now: Date): Html {
  const token = createCsrfToken(viewer.id, "proposal.create", now.getTime() + 2 * 60 * 60_000) ?? "";
  return html`<section class="card w2 dt-w4">
    <h2>新建模拟盘提案</h2>
    <p style="font-size:12px;color:var(--sub);margin-bottom:10px">这里只生成待审批提案，不会调用券商。预算影响会按最新同币种快照核算；币种或快照不足时明确显示无法核算。</p>
    <form class="form-grid form-grid-4" method="post" action="/proposal/create" style="display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px">
      <input type="hidden" name="csrf" value="${token}">
      <label class="field"><span>标的</span><input name="symbol" required placeholder="例如 NVDA"></label>
      <label class="field"><span>方向</span><select name="side"><option value="buy">买入</option><option value="sell">卖出</option></select></label>
      <label class="field"><span>数量</span><input name="quantity" type="number" min="0.0001" step="0.0001" required placeholder="股数"></label>
      <label class="field"><span>订单类型</span><select name="orderType"><option value="limit">限价</option><option value="market">市价</option></select></label>
      <label class="field"><span>限价</span><input name="limitPrice" type="number" min="0.01" step="0.01" placeholder="限价单必填"></label>
      <label class="field"><span>止损位</span><input name="stopLoss" type="number" min="0.01" step="0.01" placeholder="可留空"></label>
      <label class="field"><span>失效条件</span><input name="invalidation" placeholder="什么情况下放弃"></label>
      <label class="field"><span>提案理由</span><input name="reason" required placeholder="为什么现在要做"></label>
      <button class="btn primary form-submit" type="submit" style="grid-column:span 4">生成待审批提案</button>
    </form>
  </section>`;
}

// ---------------------------------------------------------------------------
// Assembly
// ---------------------------------------------------------------------------

function computeSnapshotFreshness(snapshot: OwnerSnapshot | null, now: Date): Freshness {
  if (!snapshot) {
    return "部分缺失";
  }
  const ageMs = now.getTime() - new Date(snapshot.fetchedAt).getTime();
  return ageMs < SNAPSHOT_FRESH_WINDOW_MS ? "最新" : "延迟";
}

function degradedReasonText(snapshot: OwnerSnapshot): string {
  return snapshot.degradedReason ?? "快照数据降级（原因未知）";
}

function renderPaperPage(
  res: ServerResponse,
  deps: PaperRouteDeps,
  viewer: Member,
  url: URL,
  nonce: string
): void {
  const now = currentNow(deps);
  const members = listSwitchableMembers(deps.db);
  const memberParam = url.searchParams.get("member");
  const compareRequested = url.searchParams.get("compare") === "1";

  const requested = memberParam ? members.find((m) => m.id === memberParam) : undefined;

  let bodyHtml: Html;
  let freshnessSnapshot: OwnerSnapshot | null;

  // Whether this page is describing the viewer's OWN account. Compare mode
  // always is (main content stays pinned to the viewer); otherwise it depends
  // on `?member=`. Decides both whether the proposal block renders and, if it
  // does, whose rows it reads - the two can never disagree because there is
  // only one flag.
  const showsOwnAccount = compareRequested || !requested || requested.id === viewer.id;
  // Always the VIEWER's own proposals - never `requested`'s. See
  // renderProposalsHistoryCard's PRIVACY note. Not loaded at all when the
  // block will not render.
  const proposalsCard = showsOwnAccount
    ? renderProposalsHistoryCard(loadProposalHistory(deps.db, viewer.id, PROPOSAL_HISTORY_LIMIT))
    : trustedHtml("");
  const proposalDraftCard = showsOwnAccount ? renderProposalDraftCard(viewer, now) : trustedHtml("");

  if (compareRequested) {
    // Main content always pinned to the viewer's own account (see module doc).
    const self = loadPaperViewData(deps.db, viewer, true);
    freshnessSnapshot = self.snapshot;

    const other = requested && requested.id !== viewer.id ? requested : undefined;
    const otherVisible = other ? other.showPerformance : false;
    const otherData = other ? loadPaperViewData(deps.db, other, otherVisible) : null;

    const curveCard = renderCurveCard(self.series, self.drawdown, self.benchmark, {
      otherSeries: other && otherVisible ? (otherData?.series ?? null) : null,
      otherDisplayName: other?.displayName ?? "",
      otherHidden: Boolean(other) && !otherVisible
    });

    bodyHtml = html`<div class="bento">${renderMemberSwitcherCard(members, viewer.id, viewer.id, true)}</div>
      <div class="bento" style="margin-top:10px">${proposalDraftCard}</div>
      <div class="bento" style="margin-top:10px">${renderKpiRowCard(self.kpis)}</div>
      <div class="bento" style="margin-top:10px">${curveCard}${renderDailyMoveBarsCard(self.dailyMoves, now)}</div>
      <div class="bento" style="margin-top:10px">${renderPositionsTableCard(self.snapshot)}</div>
      <div class="bento" style="margin-top:10px">${renderPositionDonutCard(self.snapshot)}${proposalsCard}</div>
      ${PAPER_PAGE_STYLE}`;
  } else {
    const viewed = requested ?? viewer;
    const viewingSelf = viewed.id === viewer.id;
    const canSeePerformance = viewingSelf || viewed.showPerformance;
    const data = loadPaperViewData(deps.db, viewed, canSeePerformance);
    freshnessSnapshot = data.snapshot;

    const contentHtml = canSeePerformance
      ? html`<div class="bento" style="margin-top:10px">${renderKpiRowCard(data.kpis)}</div>
        <div class="bento" style="margin-top:10px">${renderCurveCard(data.series, data.drawdown, data.benchmark)}${renderDailyMoveBarsCard(data.dailyMoves, now)}</div>
        <div class="bento" style="margin-top:10px">${renderPositionsTableCard(data.snapshot)}</div>
        <div class="bento" style="margin-top:10px">${renderPositionDonutCard(data.snapshot)}${proposalsCard}</div>`
      : html`<div class="bento" style="margin-top:10px">${renderHiddenPerformanceCard(viewed)}</div>`;

    bodyHtml = html`<div class="bento">${renderMemberSwitcherCard(members, viewed.id, viewer.id, viewed.id !== viewer.id)}</div>
      ${showsOwnAccount ? html`<div class="bento" style="margin-top:10px">${proposalDraftCard}</div>` : trustedHtml("")}
      ${contentHtml}
      ${PAPER_PAGE_STYLE}`;
  }

  const freshness = computeSnapshotFreshness(freshnessSnapshot, now);
  const degraded = freshnessSnapshot?.degraded ? [degradedReasonText(freshnessSnapshot)] : [];

  const page = renderPage({
    title: "模拟盘",
    nav: "paper",
    member: { displayName: viewer.displayName },
    freshness,
    // U2: the snapshot behind the KPI row / curve / positions IS this page's
    // data; the topbar states its fetch time rather than the request's.
    //
    // Task 19: with no snapshot the page still renders - the member switcher
    // and the viewer's own 提案历史 are database-backed content - so it says
    // the data time is unknown and why, rather than silently falling back to
    // the request clock.
    dataAsOf: freshnessSnapshot
      ? describeDataInstant(freshnessSnapshot.fetchedAt, now)
      : unknownDataTime("还没有抓到过这个账户的模拟盘快照"),
    degraded,
    bodyHtml,
    nonce,
    now
  });
  sendHtml(res, 200, page);
}

/**
 * Routes `GET /paper`. Returns `true` if the request was handled (including
 * the 401/405 cases), `false` if the path isn't `/paper` so the caller can
 * keep trying other routes.
 */
export function handlePaperRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: PaperRouteDeps,
  nonce: string
): boolean {
  if (url.pathname !== "/paper") {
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

  renderPaperPage(res, deps, member, url, nonce);
  return true;
}
