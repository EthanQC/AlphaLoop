/**
 * Report library routes (Task 4): the list page (`GET /reports`) and the
 * per-type reading pages (`GET /daily/<date>`, `/weekly/<date>`,
 * `/stock-analysis/<date>`, `/official-paper/<date>`).
 *
 * Every route here is identity-gated (plan Task 4 note: "pages from this
 * task onward ARE identity-gated") - resolveIdentity runs first on every
 * request this module handles, and a null result renders the shared 401
 * page. There is no per-owner filtering needed for reports themselves
 * (report content isn't member-scoped data), but the login gate still
 * applies like every other page past Task 3.
 *
 * Phase 8 Task 4 (2026-07-16 plan) addition: `?type=研判` is no longer a
 * disabled placeholder chip - it now lists the VIEWER's own done/degraded
 * `research_tasks` rows (owner-scoped: `ResearchTaskRepository.listForOwner
 * (member.id)`, never another member's), each card linking to `/research/
 * <id>`. This is a DB-backed list living alongside (not merged into) the
 * on-disk `scanReports` entries - `研判` was never a `ReportType` the
 * scanner produces, so it gets its own sentinel query value
 * (`RESEARCH_TYPE_PARAM = "研判"`) and its own branch through
 * `renderReportsListBody`, rather than trying to force research tasks into
 * `ReportIndexEntry`'s on-disk shape.
 *
 * Phase 9 Task 4 (2026-07-16 plan) addition: `?type=复盘` is the SAME kind of
 * real, DB-backed, owner-scoped chip - `loadOwnerReviews` (data/
 * monthly-review.ts) over `MonthlyReviewRepository.listForOwner`, never
 * scanned from disk, never another member's rows. Unlike 研判 (which has a
 * private/public split - a promoted task is visible to the whole circle),
 * 复盘 has NO public visibility at all: every review is unconditionally
 * private to its own owner (Global Constraint: "复盘...仅本人可见"), so this
 * chip's list is ALWAYS the viewer's own reviews, full stop - there is no
 * "circle" variant to ever add here. This was the plan's last disabled/"P9
 * 上线" placeholder chip - after this task, `renderReportsListBody` renders
 * NO disabled chips at all.
 *
 * 模拟盘快照 IS OWNER-SCOPED, NOT CIRCLE-VISIBLE (defect B1, 2026-07-28)
 * ---------------------------------------------------------------------
 * The module header above used to claim "there is no per-owner filtering
 * needed for reports themselves (report content isn't member-scoped data)".
 * That was false for ONE type: `reports/official-paper/<date>-post-open.md` is
 * renderPnlReport's output - the 净资产 / 现金 / 持仓估值 / 持仓明细 of the paper
 * account it was fetched from - and until this fix, being any `status='active'`
 * member was enough to read it by URL, with the /reports list linking it.
 * Requirements §3.1 keeps personal account content off shared surfaces and §5
 * makes account content owner-scoped, so:
 *
 *   - reports/scanner.ts's `scanReports` no longer returns official-paper
 *     entries at all; only `scanOwnerScopedReports` does.
 *   - THE ARTIFACT ON DISK CARRIES NO OWNER ATTRIBUTION, so ownership is not
 *     read from the file and never inferred from "who is asking" or "who is
 *     the only member". It comes from the `official_paper_snapshots` row that
 *     official-paper-monitor.mjs's `sendPnlReport` persisted in the SAME run
 *     that wrote the file: the filename's date is literally
 *     `snapshot.fetchedAt.slice(0, 10)`, so `substr(fetched_at, 1, 10)` +
 *     `reason = 'post_open_pnl'` identifies that row exactly, and its
 *     `owner_id` is the answer (see resolveOfficialPaperAttributions).
 *   - An artifact whose owner CANNOT be established that way - no such row, a
 *     legacy NULL `owner_id`, the `'__shared__'` sentinel (which means the
 *     writer itself could not attribute it), or two members' rows on one date
 *     - is readable by NOBODY. Guessing an owner would be fabrication, and
 *     "probably the operator" is not a permission.
 *   - Withheld entries are DISCLOSED with a count and a reason on the list
 *     page rather than silently dropped.
 */
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";

import { ResearchTaskRepository, methodNotAllowed, type Member, type ResearchTask } from "@packages/shared-types";

import { loadOwnerReviews, type TypedMonthlyReview } from "../data/monthly-review.js";
import { loadOwnTheses } from "../data/strategy.js";
import { renderUnauthorizedPage, resolveIdentity } from "../identity.js";
import { CONFIDENCE_LABELS, parseConclusionBox, parseReportConclusionBox } from "../reports/conclusion-box.js";
import { renderMarkdown, type MarkdownRenderResult } from "../reports/markdown.js";
import {
  compareThesesWithReport,
  listAnalysedSymbols,
  type ThesisComparison
} from "../reports/strategy-comparison.js";
import {
  OWNER_SCOPED_REPORT_TYPES,
  scanOwnerScopedReports,
  scanReports,
  type ReportIndexEntry,
  type ReportType
} from "../reports/scanner.js";
import { renderEmptyState } from "../render/empty-state.js";
import { beijingDayAge, describeDataDay } from "../render/format.js";
import { html, joinHtml, trustedHtml, type Html } from "../render/html.js";
import { renderPage, type Freshness } from "../render/layout.js";
import { renderReportToc } from "../render/toc.js";

export interface ReportsRouteDeps {
  db: DatabaseSync;
  repoRoot: string;
  /** Injectable clock for deterministic tests; defaults to wall clock. */
  now?: () => Date;
}

// Chinese labels for the four scannable report types. `official-paper`'s
// disk name doesn't match its user-facing label - the files under
// reports/official-paper/ are the official paper-trading account snapshot
// reports ("OpenClaw 模拟盘收支变化"), which the plan's chip list calls
// "模拟盘快照".
const TYPE_LABELS: Record<ReportType, string> = {
  daily: "日报",
  weekly: "周报",
  "stock-analysis": "个股分析",
  "official-paper": "模拟盘快照"
};

const TYPE_ORDER: readonly ReportType[] = ["daily", "weekly", "stock-analysis", "official-paper"];

// Sentinel `?type=` value for the (now real, DB-backed) 研判 chip - see
// module header. Not a `ReportType`: nothing under reports/scanner.ts's
// on-disk types is ever "研判".
const RESEARCH_TYPE_PARAM = "研判";

// Sentinel `?type=` value for the (now also real, DB-backed) 复盘 chip - see
// module header. Not a `ReportType` either, for the same reason
// RESEARCH_TYPE_PARAM isn't: monthly_reviews was never something
// reports/scanner.ts's on-disk scanner produces. This was the plan's last
// remaining disabled/"P9 上线" placeholder chip - there are no disabled chips
// left after this task.
const REVIEW_TYPE_PARAM = "复盘";

const DATE_PARAM_RE = /^\d{4}-\d{2}-\d{2}$/u;

const READING_PATH_SEGMENTS: Record<string, ReportType> = {
  daily: "daily",
  weekly: "weekly",
  "stock-analysis": "stock-analysis",
  "official-paper": "official-paper"
};

// ---------------------------------------------------------------------------
// Ownership of official-paper artifacts (defect B1 - see the module header)
// ---------------------------------------------------------------------------

/** The `official_paper_snapshots.reason` written by the run that also writes
 * `reports/official-paper/<date>-post-open.md` (official-paper-monitor.mjs
 * sendPnlReport: `saveSnapshot(db, snapshot, "post_open_pnl")` immediately
 * before `writeFileSync(markdownPath, ...)`). Snapshots from any other run
 * kind (hourly_poll, hourly_poll_per_member, manual) did not produce this
 * file and therefore say nothing about who it belongs to. */
const OFFICIAL_PAPER_REPORT_REASON = "post_open_pnl";
const MEMBER_OFFICIAL_PAPER_REPORT_REASON = "post_open_pnl_per_member";

/** `owner_id` values that are NOT a member: `'__shared__'` is the writer's own
 * "could not attribute this to exactly one member" sentinel (official-paper-
 * monitor.mjs SHARED_OWNER_SENTINEL, mirrored in data/snapshots.ts), and
 * `'__legacy_system__'` is the v7 migration placeholder identity.ts refuses to
 * resolve. Neither may ever be treated as an owner who can be matched. */
const NON_MEMBER_OWNER_IDS: ReadonlySet<string> = new Set(["__shared__", "__legacy_system__"]);

/** Who an on-disk official-paper artifact belongs to. `unattributable` carries
 * the REASON, which is shown to the member instead of an invented owner. */
type OfficialPaperAttribution =
  | { kind: "owner"; ownerId: string }
  | { kind: "unattributable"; reason: string };

const NO_SNAPSHOT_ROW: OfficialPaperAttribution = {
  kind: "unattributable",
  reason: "没有找到与这份快照同一次生成的账户记录（official_paper_snapshots 里没有当天的 post_open_pnl 行）"
};

/**
 * Builds `report date -> attribution` for every official-paper artifact, in
 * one query. The date key is `substr(fetched_at, 1, 10)`, which is exactly how
 * the writer derived the filename (`snapshot.fetchedAt.slice(0, 10)`) - a
 * string match on the same value, not a timezone conversion that could drift.
 *
 * A date is attributed ONLY when every `post_open_pnl` row on it names ONE
 * real member. Zero rows, a NULL `owner_id`, a non-member sentinel, or two
 * members on one date are all `unattributable` WITH A REASON - never resolved
 * to a best guess, and (see the callers) never readable by anyone.
 *
 * 2026-07-28 (spec drift R4/F9): this DATE-level rule is what decides the 403,
 * so it is also what the card writer must ask before it names a recipient.
 * official-paper-monitor.mjs mirrors it in `resolveOfficialPaperDateAttribution`
 * (same reason filter, same `substr(fetched_at, 1, 10)` key, same
 * multiple-owners / NULL / non-member-sentinel verdicts). The mirror is a second
 * implementation, not a shared one - `reports.test.ts` "the card's scope and the
 * page's attribution agree" runs BOTH against the same database, including the
 * two-same-date-owners case that used to DM a card for a page that 403s
 * everyone, so a change to either rule alone fails that test rather than
 * silently splitting the two surfaces again.
 */
function resolveOfficialPaperAttributions(db: DatabaseSync): Map<string, OfficialPaperAttribution> {
  const rows = db
    .prepare(
      `SELECT substr(fetched_at, 1, 10) AS report_date, owner_id
       FROM official_paper_snapshots
       WHERE reason = ?
       GROUP BY report_date, owner_id`
    )
    .all(OFFICIAL_PAPER_REPORT_REASON) as Array<{ report_date?: unknown; owner_id?: unknown }>;

  const ownersByDate = new Map<string, Set<string | null>>();
  for (const row of rows) {
    const date = typeof row.report_date === "string" ? row.report_date : null;
    if (!date) {
      continue;
    }
    const ownerId = typeof row.owner_id === "string" && row.owner_id.length > 0 ? row.owner_id : null;
    const owners = ownersByDate.get(date) ?? new Set<string | null>();
    owners.add(ownerId);
    ownersByDate.set(date, owners);
  }

  const attributions = new Map<string, OfficialPaperAttribution>();
  for (const [date, owners] of ownersByDate) {
    attributions.set(date, attributeOwners(owners));
  }
  return attributions;
}

function attributeOwners(owners: ReadonlySet<string | null>): OfficialPaperAttribution {
  if (owners.size > 1) {
    return {
      kind: "unattributable",
      reason: "同一天存在多份归属不同的账户记录，无法判断这份文件写的是谁的账户"
    };
  }
  const [ownerId] = [...owners];
  if (ownerId === null || ownerId === undefined) {
    return {
      kind: "unattributable",
      reason: "当天的账户记录没有归属标注（owner_id 为空，属于 schema v4 之前写入的历史行）"
    };
  }
  if (NON_MEMBER_OWNER_IDS.has(ownerId)) {
    return {
      kind: "unattributable",
      reason: `当天的账户记录归属为占位值 ${ownerId}，写入时就没能确定属于哪一位成员`
    };
  }
  return { kind: "owner", ownerId };
}

function attributionFor(
  attributions: Map<string, OfficialPaperAttribution>,
  date: string
): OfficialPaperAttribution {
  return attributions.get(date) ?? NO_SNAPSHOT_ROW;
}

function hasPerMemberPaperSnapshot(db: DatabaseSync, date: string, ownerId: string): boolean {
  return Boolean(db.prepare(`
    SELECT 1 FROM official_paper_snapshots
    WHERE reason = ? AND substr(fetched_at, 1, 10) = ? AND owner_id = ?
    LIMIT 1
  `).get(MEMBER_OFFICIAL_PAPER_REPORT_REASON, date, ownerId));
}

function attributionForPaperEntry(
  db: DatabaseSync,
  legacyAttributions: Map<string, OfficialPaperAttribution>,
  entry: ReportIndexEntry
): OfficialPaperAttribution {
  if (!entry.ownerId) {
    return attributionFor(legacyAttributions, entry.date);
  }
  if (NON_MEMBER_OWNER_IDS.has(entry.ownerId)) {
    return { kind: "unattributable", reason: `文件归属 ${entry.ownerId} 不是成员身份` };
  }
  if (!hasPerMemberPaperSnapshot(db, entry.date, entry.ownerId)) {
    return {
      kind: "unattributable",
      reason: `没有找到与成员文件 ${entry.ownerId}/${entry.date} 同次生成的账户记录`
    };
  }
  return { kind: "owner", ownerId: entry.ownerId };
}

function isOwnerScopedType(type: ReportType): boolean {
  return OWNER_SCOPED_REPORT_TYPES.includes(type);
}

/** Sets no cache header of its own. `cache-control: private, no-store` + the
 * identity `vary` are part of the server-wide baseline (security.ts's
 * applySecurityHeaders, defect N1), which covers every response this module
 * sends - the owner-scoped 模拟盘快照 page and its refusals, and equally the
 * circle-wide report pages, whose bodies still carry the viewer's own name and
 * their owner-scoped 研判/复盘 entries. B2's per-route opt-in is deliberately
 * gone: B1 made this module viewer-dependent and shipped without opting in,
 * because an opt-in only protects the routes whose author remembered it. */
function sendHtml(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(body)
  });
  res.end(body);
}

/** `YYYY-MM-DD` for a given instant, in Asia/Shanghai (Beijing has no DST,
 * so a fixed IANA zone is exact year-round). Built from formatToParts (not
 * a locale's default separator/order) so the output shape doesn't depend on
 * ICU version/locale quirks. Exported for routes/personal.ts, which applies
 * the identical date-based freshness rule to the personal page it hangs off
 * these reading pages - one implementation, so the two surfaces can never
 * disagree about whether the same date is 最新 or 延迟. */
export function formatBeijingDate(date: Date): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(date);
  const byType = new Map(parts.map((part) => [part.type, part.value]));
  return `${byType.get("year")}-${byType.get("month")}-${byType.get("day")}`;
}

/**
 * Routes `/reports` and the four reading-page paths. Returns `true` if the
 * request was handled (including 401/404/405 responses), `false` if the
 * path doesn't belong to this module so the caller can keep trying other
 * routes / fall through to a generic 404.
 */
export function handleReportsRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: ReportsRouteDeps,
  nonce: string
): boolean {
  if (url.pathname === "/reports") {
    if (req.method !== "GET") {
      methodNotAllowed(res);
      return true;
    }
    const member = requireIdentity(req, res, deps.db, nonce);
    if (!member) {
      return true;
    }
    renderReportsListPage(res, deps, url, member, nonce);
    return true;
  }

  const segments = url.pathname.split("/").filter((segment) => segment.length > 0);
  if (segments.length === 2) {
    const type = READING_PATH_SEGMENTS[segments[0] as string];
    if (type) {
      if (req.method !== "GET") {
        methodNotAllowed(res);
        return true;
      }
      const member = requireIdentity(req, res, deps.db, nonce);
      if (!member) {
        return true;
      }
      renderReadingPage(res, deps, type, segments[1] as string, member, nonce);
      return true;
    }
  }

  return false;
}

function requireIdentity(
  req: IncomingMessage,
  res: ServerResponse,
  db: DatabaseSync,
  nonce: string
): Member | null {
  const member = resolveIdentity(req, db);
  if (!member) {
    sendHtml(res, 401, renderUnauthorizedPage(nonce));
    return null;
  }
  return member;
}

function currentNow(deps: ReportsRouteDeps): Date {
  return deps.now ? deps.now() : new Date();
}

// ---------------------------------------------------------------------------
// List page: GET /reports[?type=daily|weekly|stock-analysis|official-paper]
// ---------------------------------------------------------------------------

function renderReportsListPage(
  res: ServerResponse,
  deps: ReportsRouteDeps,
  url: URL,
  member: Member,
  nonce: string
): void {
  const now = currentNow(deps);
  const typeParam = url.searchParams.get("type");
  const isResearchView = typeParam === RESEARCH_TYPE_PARAM;
  const isReviewView = typeParam === REVIEW_TYPE_PARAM;

  // 研判/复盘 are both DB-backed, owner-scoped lists (never scanned from
  // disk) - see module header. Every other `?type=` value (or none) keeps
  // the original on-disk `scanReports` behavior unchanged - except that
  // scanReports no longer contains ANY owner-scoped artifact (defect B1), so
  // the viewer's own 模拟盘快照 entries are added back explicitly below.
  const circleEntries = isResearchView || isReviewView ? [] : scanReports(deps.repoRoot);
  const owned =
    isResearchView || isReviewView
      ? { entries: [], withheld: { otherOwner: 0, unattributable: 0 } }
      : loadViewerOwnedPaperReports(deps.db, deps.repoRoot, member.id);
  const entries = [...circleEntries, ...owned.entries].sort(
    (a, b) => b.date.localeCompare(a.date) || a.type.localeCompare(b.type)
  );
  const filtered =
    !isResearchView && !isReviewView && typeParam ? entries.filter((entry) => entry.type === typeParam) : entries;
  const researchTasks = isResearchView ? loadOwnerResearchArchive(deps.db, member.id) : [];
  // 复盘 has no public/done-vs-degraded filter of its own - EVERY review this
  // owner has (draft or confirmed) belongs on their own list, full stop.
  const reviews = isReviewView ? loadOwnerReviews(deps.db, member.id) : [];
  // U2: the list's own data time = the newest thing currently listed. For the
  // 研判/复盘 views that is the newest finished task / review period; for the
  // report views it is the newest entry date (already DESC-sorted above).
  const newestListedDate: string | null = isResearchView
    ? (researchTasks.find((task) => task.finishedAt)?.finishedAt?.slice(0, 10) ?? null)
    : isReviewView
      ? (reviews[0]?.period ? `${reviews[0].period}-01` : null)
      : (filtered[0]?.date ?? null);

  const page = renderPage({
    title: "报告库",
    nav: "reports",
    member: { displayName: member.displayName },
    // U2: 最新 was hard-coded on a list whose newest entry can be days old.
    freshness: newestListedDate === null ? "部分缺失" : newestListedDate === formatBeijingDate(now) ? "最新" : "延迟",
    dataAsOf: newestListedDate === null ? null : describeDataDay(newestListedDate, now),
    degraded: [],
    bodyHtml: renderReportsListBody(filtered, typeParam, researchTasks, reviews, owned.withheld, now),
    nonce,
    now
  });
  sendHtml(res, 200, page);
}

/** Counts of official-paper artifacts left OFF this viewer's list, split by
 * why - disclosed on the page (never silently dropped). */
interface WithheldPaperReports {
  /** Attributed to a different member. */
  otherOwner: number;
  /** No owner could be established at all, so nobody may read them. */
  unattributable: number;
}

/**
 * The viewer's OWN official-paper artifacts, plus the counts of the ones that
 * were withheld. `scanOwnerScopedReports` is the only way to obtain these
 * entries (reports/scanner.ts) and this is its only call site, so no listing
 * can include one without passing through this ownership decision.
 */
function loadViewerOwnedPaperReports(
  db: DatabaseSync,
  repoRoot: string,
  viewerId: string
): { entries: ReportIndexEntry[]; withheld: WithheldPaperReports } {
  const candidates = scanOwnerScopedReports(repoRoot);
  if (candidates.length === 0) {
    return { entries: [], withheld: { otherOwner: 0, unattributable: 0 } };
  }

  const attributions = resolveOfficialPaperAttributions(db);
  const entries: ReportIndexEntry[] = [];
  const withheld: WithheldPaperReports = { otherOwner: 0, unattributable: 0 };
  for (const entry of candidates) {
    const attribution = attributionForPaperEntry(db, attributions, entry);
    if (attribution.kind === "unattributable") {
      withheld.unattributable += 1;
    } else if (attribution.ownerId === viewerId) {
      entries.push(entry);
    } else {
      withheld.otherOwner += 1;
    }
  }
  return { entries, withheld };
}

// Owner's own done/degraded research tasks (plan Task 4: "「研判」筛选片从
// research_tasks（owner 的 done/degraded）列表") - `ownerId` is always the
// resolved VIEWER's own id (never a query/body value), so member B can never
// see member A's research archive through this list. `listForOwner` takes a
// single optional status filter, not a set, so "done OR degraded" is applied
// client-side over the (per-owner, inherently small) full list rather than
// issuing two separate queries.
function loadOwnerResearchArchive(db: DatabaseSync, ownerId: string): ResearchTask[] {
  return new ResearchTaskRepository(db)
    .listForOwner(ownerId)
    .filter((task) => task.status === "done" || task.status === "degraded");
}

function renderTypeChip(type: ReportType, label: string, activeType: string | null): Html {
  const active = activeType === type;
  const extraStyle = active
    ? "background:var(--accent-soft);color:var(--accent);border-color:var(--accent-border);font-weight:600"
    : "background:var(--card);color:var(--ink);border-color:var(--line)";
  const href = active ? "/reports" : `/reports?type=${type}`;
  return html`<a href="${href}" style="display:inline-flex;align-items:center;border:1px solid var(--line);border-radius:999px;padding:6px 14px;font-size:13px;margin:0 8px 8px 0;${extraStyle}">${label}</a>`;
}

// Real, clickable chip for the (now shipped) 研判 archive - same visual
// treatment as renderTypeChip's active/inactive states, just keyed off the
// RESEARCH_TYPE_PARAM sentinel instead of a ReportType.
function renderResearchChip(activeType: string | null): Html {
  const active = activeType === RESEARCH_TYPE_PARAM;
  const extraStyle = active
    ? "background:var(--accent-soft);color:var(--accent);border-color:var(--accent-border);font-weight:600"
    : "background:var(--card);color:var(--ink);border-color:var(--line)";
  const href = active ? "/reports" : `/reports?type=${encodeURIComponent(RESEARCH_TYPE_PARAM)}`;
  return html`<a href="${href}" style="display:inline-flex;align-items:center;border:1px solid var(--line);border-radius:999px;padding:6px 14px;font-size:13px;margin:0 8px 8px 0;${extraStyle}">研判</a>`;
}

// Real, clickable chip for the (now shipped) 复盘 archive - same visual
// treatment as renderTypeChip/renderResearchChip's active/inactive states,
// just keyed off the REVIEW_TYPE_PARAM sentinel instead of a ReportType.
// This was the plan's last remaining disabled/"P9 上线" chip - there is no
// `renderDisabledChip` left in this module at all after this task.
function renderReviewChip(activeType: string | null): Html {
  const active = activeType === REVIEW_TYPE_PARAM;
  const extraStyle = active
    ? "background:var(--accent-soft);color:var(--accent);border-color:var(--accent-border);font-weight:600"
    : "background:var(--card);color:var(--ink);border-color:var(--line)";
  const href = active ? "/reports" : `/reports?type=${encodeURIComponent(REVIEW_TYPE_PARAM)}`;
  return html`<a href="${href}" style="display:inline-flex;align-items:center;border:1px solid var(--line);border-radius:999px;padding:6px 14px;font-size:13px;margin:0 8px 8px 0;${extraStyle}">复盘</a>`;
}

function renderReportCard(entry: ReportIndexEntry, now: Date): Html {
  const legacyPill = entry.legacy
    ? html`<span class="pill warn" style="margin-left:6px">历史存档</span>`
    : trustedHtml("");
  // U2: a bare date makes the reader do the arithmetic. Say the age.
  const age = beijingDayAge(entry.date, now);
  return html`<a class="card" href="/${entry.type}/${entry.date}" style="display:block">
      <div style="display:flex;align-items:center;gap:8px;font-size:11px;color:var(--sub)">
        <span class="pill" style="background:var(--accent-soft);color:var(--accent)">${TYPE_LABELS[entry.type]}</span>
        <span class="mono">${entry.date}</span>
        ${age ? html`<span>${age.ago}</span>` : trustedHtml("")}
        ${legacyPill}
      </div>
      <div style="margin-top:8px;font-size:14.5px;font-weight:650;color:var(--ink)">${entry.title}</div>
    </a>`;
}

// Research archive card (plan Task 4: "列表卡 = title||question + 置信度 +
// 日期 + /research/<id> 链接").
function renderResearchArchiveCard(task: ResearchTask): Html {
  const label = task.title ?? task.question;
  const confidenceBadge = task.confidence
    ? html`<span class="pill ${task.confidence === "high" ? "ok" : task.confidence === "medium" ? "warn" : ""}">${CONFIDENCE_LABELS[task.confidence]}</span>`
    : trustedHtml("");
  const finishedDate = task.finishedAt ? formatBeijingDate(new Date(task.finishedAt)) : "—";
  return html`<a class="card" href="/research/${task.id}" style="display:block">
      <div style="display:flex;align-items:center;gap:8px;font-size:11px;color:var(--sub)">
        <span class="pill" style="background:var(--accent-soft);color:var(--accent)">研判</span>
        <span class="mono">${finishedDate}</span>
        ${confidenceBadge}
      </div>
      <div style="margin-top:8px;font-size:14.5px;font-weight:650;color:var(--ink)">${label}</div>
    </a>`;
}

// Review archive card (plan Task 4: "列表卡 = period + 状态（草稿/已确认）+
// /review/<id> 链接").
const REVIEW_STATUS_LABELS: Record<string, string> = { draft: "草稿", confirmed: "已确认" };

function renderReviewArchiveCard(review: TypedMonthlyReview): Html {
  const statusLabel = REVIEW_STATUS_LABELS[review.status] ?? review.status;
  const statusClass = review.status === "confirmed" ? "ok" : "warn";
  return html`<a class="card" href="/review/${review.id}" style="display:block">
      <div style="display:flex;align-items:center;gap:8px;font-size:11px;color:var(--sub)">
        <span class="pill" style="background:var(--accent-soft);color:var(--accent)">复盘</span>
        <span class="mono">${review.period}</span>
        <span class="pill ${statusClass}">${statusLabel}</span>
      </div>
      <div style="margin-top:8px;font-size:14.5px;font-weight:650;color:var(--ink)">${review.period} 月度复盘</div>
    </a>`;
}

/**
 * Honest disclosure for official-paper artifacts kept off this list (defect
 * B1): a member is told HOW MANY were withheld and WHY, so an empty 模拟盘快照
 * filter never reads as "no snapshot was ever produced". Counts only - no
 * date, no title, and none of the account content itself.
 */
function renderWithheldPaperNote(withheld: WithheldPaperReports): Html {
  const clauses: string[] = [];
  if (withheld.otherOwner > 0) {
    clauses.push(`已隐藏 ${withheld.otherOwner} 份属于其他成员的快照`);
  }
  if (withheld.unattributable > 0) {
    clauses.push(`已隐藏 ${withheld.unattributable} 份归属无法确认的快照`);
  }
  if (clauses.length === 0) {
    return trustedHtml("");
  }
  return html`<div class="bento" style="margin-top:10px">
    <section class="card w2 dt-w4">
      <h2>模拟盘快照仅本人可见</h2>
      <p style="margin:0;font-size:13px;color:var(--sub)">
        模拟盘快照写的是某一位成员账户的资金与仓位，只有该账户归属成员本人能看到：${clauses.join("，")}。
      </p>
    </section>
  </div>`;
}

function renderReportsListBody(
  entries: ReportIndexEntry[],
  activeType: string | null,
  researchTasks: ResearchTask[],
  reviews: TypedMonthlyReview[],
  withheldPaper: WithheldPaperReports,
  now: Date
): Html {
  const chips = joinHtml([
    ...TYPE_ORDER.map((type) => renderTypeChip(type, TYPE_LABELS[type], activeType)),
    renderResearchChip(activeType),
    renderReviewChip(activeType)
  ]);

  const isResearchView = activeType === RESEARCH_TYPE_PARAM;
  const isReviewView = activeType === REVIEW_TYPE_PARAM;
  const cards = isResearchView
    ? researchTasks.length > 0
      ? joinHtml(researchTasks.map(renderResearchArchiveCard))
      : renderEmptyState(
          "你还没有任何研判。",
          "在首页顶部的提问框里问一句（如「NVDA 财报前要减仓吗」），系统会边调研边把过程展示给你，完成后研判自动归档到这里。每人每日 10 次。"
        )
    : isReviewView
      ? reviews.length > 0
        ? joinHtml(reviews.map(renderReviewArchiveCard))
        : renderEmptyState(
            "你还没有任何月度复盘。",
            "复盘在每月第一个周末自动生成草稿并发到你的飞书单聊：预测命中率、决策收益对比、纪律遵守率与改进建议；确认后结论才写进个人策略记忆。"
          )
      : entries.length > 0
        ? joinHtml(entries.map((entry) => renderReportCard(entry, now)))
        : renderEmptyState(
            activeType === null ? "报告库里还没有任何报告。" : "这个类型下还没有报告。",
            "日报在每个美股交易日开盘前（北京时间约 20:00）生成，周报每周一份，个股分析每 3 天一批。连续多天空白通常意味着生产流水线没有跑成，可以在飞书群里查系统告警。"
          );

  return html`<div class="bento">
      <section class="card w2 dt-w4">
        <h2>报告类型</h2>
        <div>${chips}</div>
      </section>
    </div>
    ${isResearchView || isReviewView ? trustedHtml("") : renderWithheldPaperNote(withheldPaper)}
    <div class="bento" style="margin-top:10px">${cards}</div>`;
}

// ---------------------------------------------------------------------------
// Reading pages: GET /<type>/<date>
// ---------------------------------------------------------------------------

function renderNotFoundPage(member: Member, nonce: string, now: Date): string {
  const body = html`<div class="bento">
    <section class="card w2 dt-w4">
      <h2>未找到</h2>
      <p style="font-size:13px;color:var(--sub)">该报告不存在，或日期格式不正确。</p>
    </section>
  </div>`;
  return renderPage({
    title: "未找到",
    nav: "reports",
    member: { displayName: member.displayName },
    freshness: "最新",
    dataAsOf: null,
    degraded: [],
    bodyHtml: body,
    nonce,
    now
  });
}

/**
 * What being "legacy" ACTUALLY means, per report family (Task 12). The single
 * sentence this replaced - 「历史存档：旧版格式，含当时共享模拟盘账户内容」 -
 * was written for daily/weekly and then shown on every kind, so a 2026-06
 * stock analysis (which never carried an account) and an official-paper
 * statement (which is nothing BUT an account, in every era) both told the
 * reader something untrue about themselves.
 */
const LEGACY_REASON_BY_TYPE: Record<ReportType, string> = {
  daily: "历史存档：旧版格式（没有事件聚类新闻段与置信度），且当时的日报正文里带有共享模拟盘账户内容。",
  weekly: "历史存档：旧版格式（没有事件聚类新闻段与置信度），且当时的周报正文里带有共享模拟盘账户内容。",
  "stock-analysis": "历史存档：旧版格式，没有结论框，也没有置信度与合理价值区间。",
  "official-paper": "历史存档：旧版收支变化表格式——那时表格第 2-4 列填的是当前快照而不是该行自己的快照，读法与现在不同。"
};

function renderLegacyBanner(type: ReportType): Html {
  return html`<div class="bento" style="padding-bottom:0">
    <section class="card w2 dt-w4 amber" role="alert" aria-label="历史存档提示">
      <h2 style="color:var(--amber)">历史存档</h2>
      <p style="margin:0;font-size:13px;color:var(--ink)">${LEGACY_REASON_BY_TYPE[type]}</p>
    </section>
  </div>`;
}

// ---------------------------------------------------------------------------
// 摘要卡的结论行 (Task 12)
// ---------------------------------------------------------------------------

/** conclusion-box.ts's own BOX_HEADING - counted here to tell "this report has
 * no box" apart from "this report has several, one per symbol", which
 * `parseConclusionBox` (first box only) cannot distinguish on its own. */
const CONCLUSION_BOX_HEADING = "### 结论框";

function countConclusionBoxes(md: string): number {
  let count = 0;
  for (const line of md.replace(/\r\n/gu, "\n").split("\n")) {
    if (line.trim() === CONCLUSION_BOX_HEADING) {
      count += 1;
    }
  }
  return count;
}

/**
 * The summary card's lead (req §1.4: 摘要卡先行，核心结论 + 置信度).
 *
 * Four honest outcomes, never a fifth that guesses:
 *   1. exactly one parseable box -> the box's own 核心结论 + 置信度 tier.
 *   2. several boxes (a multi-symbol analysis batch) -> say how many and send
 *      the reader to the per-symbol sections. Showing the FIRST symbol's
 *      verdict as if it were the batch's would be a fabricated summary.
 *   3. no box -> say so, and say WHY in the file's own terms: a legacy-format
 *      report never had one; a current-format report simply did not carry
 *      one this time (daily/weekly's own box is Task 13, still unshipped -
 *      until it lands this is the branch every fresh daily takes, and it is
 *      accurate).
 *   4. box present but unparseable (a required bullet missing) -> say THAT,
 *      rather than reporting it as absent.
 */
function renderSummaryLead(entry: ReportIndexEntry, rawMd: string): Html {
  const boxCount = countConclusionBoxes(rawMd);
  const reportBox = boxCount === 1 && (entry.type === "daily" || entry.type === "weekly")
    ? parseReportConclusionBox(rawMd)
    : null;
  const box = boxCount === 1 && entry.type === "stock-analysis" ? parseConclusionBox(rawMd) : null;

  if (reportBox) {
    return html`<p style="font-size:16px;line-height:1.75">${reportBox.coreConclusion}</p>
      <p style="margin-top:6px;font-size:15px;color:var(--sub)">置信度 ${CONFIDENCE_LABELS[reportBox.confidence]} · 截至 ${reportBox.asOf}</p>
      <p style="margin-top:4px;font-size:15px;color:var(--sub)">依据：${reportBox.basis}</p>`;
  }

  if (box) {
    return html`<p style="font-size:16px;line-height:1.75">${box.coreConclusion}</p>
      <p style="margin-top:6px;font-size:15px;color:var(--sub)">置信度 ${CONFIDENCE_LABELS[box.confidence]} · 复盘触发：${box.reviewTrigger}</p>`;
  }

  const note =
    boxCount > 1
      ? `本报告含 ${boxCount} 个逐标的结论框，各自的核心结论与置信度见正文对应标的段落。`
      : boxCount === 1
        ? "该报告的结论框缺少必填项，未能解析。"
        : entry.legacy
          ? "旧版格式报告：没有结论框，也没有置信度分档。"
          : "该报告未提供结论框。";

  return html`<p style="font-size:16px;line-height:1.75">${extractFirstParagraph(rawMd)}</p>
    <p style="margin-top:6px;font-size:15px;color:var(--sub)">${note}</p>`;
}

/** Heuristic "first paragraph" extraction for the summary card: the first
 * run of contiguous non-heading/non-list/non-table/non-fence lines. Plain
 * text (not markdown-rendered) - it's escaped like any other interpolated
 * string when spliced into the summary card. */
function extractFirstParagraph(md: string): string {
  const lines = md.replace(/\r\n/gu, "\n").split("\n");
  const collected: string[] = [];
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      if (collected.length > 0) {
        break;
      }
      continue;
    }
    if (/^#{1,6}\s+/u.test(trimmed)) {
      continue;
    }
    if (/^[-*]\s+/u.test(trimmed)) {
      continue;
    }
    if (/^\d+[.)]\s+/u.test(trimmed)) {
      continue;
    }
    if (trimmed.startsWith("|") || trimmed.startsWith("```")) {
      continue;
    }
    collected.push(trimmed);
  }
  return collected.join(" ").trim() || "（无摘要内容）";
}

/** Shared by routes/personal.ts, which renders the same markdown-derived
 * `.report-body` block - exported rather than copied so the two pages'
 * typography stays one definition. */
export const REPORT_BODY_STYLE = trustedHtml(`<style>
.report-body{font-size:15px;line-height:1.75}
.report-body h1{font-size:26px;line-height:1.35;margin:20px 0 12px}
.report-body h2{font-size:20px;line-height:1.4;margin:22px 0 10px;padding-bottom:5px;border-bottom:1px solid var(--line)}
.report-body h3{font-size:17px;line-height:1.5;margin:16px 0 7px}
.report-body h4{font-size:15px;line-height:1.5;margin:14px 0 6px}
.report-body p{margin:10px 0;font-size:15px;line-height:1.75}
.report-body ul,.report-body ol{margin:8px 0 10px 20px}
.report-body li{margin:6px 0;font-size:15px;line-height:1.7}
.report-section{border-top:1px solid var(--line);padding:4px 0}
.report-section summary{cursor:pointer;font-size:20px;font-weight:700;line-height:1.4;padding:12px 0;color:var(--ink)}
.report-section summary::marker{color:var(--accent)}
.report-section-body{padding:0 2px 12px}
.report-body .table-scroll{overflow-x:auto;margin:10px 0 14px;-webkit-overflow-scrolling:touch}
.report-body .table-scroll:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.report-body table{border-collapse:collapse;width:100%;min-width:max-content;margin:0;font-size:12.5px}
.report-body th,.report-body td{border:1px solid var(--line);padding:6px 8px;text-align:left;vertical-align:top}
.report-body th{background:var(--card2)}
.report-body pre{background:var(--card2);border:1px solid var(--line);border-radius:8px;padding:10px 12px;overflow-x:auto;font-size:12px}
.report-body code{font-family:ui-monospace,"SF Mono",Menlo,Consolas,monospace}
.report-body a{color:var(--accent);text-decoration:underline}
</style>`);

/**
 * Entry point to the reader's OWN personal page (Task 6, 2026-07-28), shown
 * only on the two report kinds that generate one (`personal_pages.kind` is
 * CHECK'd to daily/weekly - 个股分析/模拟盘快照 have no personal page at all,
 * so linking to `/stock-analysis/<date>/me` would just be a guaranteed 404).
 * The href carries no owner: routes/personal.ts resolves the owner from the
 * session, and refuses an `?owner=` parameter outright.
 */
function renderPersonalPageEntry(entry: ReportIndexEntry): Html {
  if (entry.type !== "daily" && entry.type !== "weekly") {
    return trustedHtml("");
  }
  return html`<div class="bento" style="margin-top:10px">
    <section class="card w2 dt-w4">
      <h2>我的个人页</h2>
      <p style="font-size:13px;color:var(--sub)">
        持仓、策略对照、提醒回顾与待办都在你自己的个人页里，公共${TYPE_LABELS[entry.type]}不含任何个人内容。
      </p>
      <a class="btn primary" href="/${entry.type}/${entry.date}/me">我的个人页 →</a>
    </section>
  </div>`;
}

// ---------------------------------------------------------------------------
// §9 我的策略对照 (Task 17, req §3.4) - the ONE per-viewer section of an
// otherwise circle-wide artifact.
// ---------------------------------------------------------------------------

// 无对照 gets NO colour class on purpose: ok/warn are verdicts, and "we did
// not compare" is not a verdict about the position.
const COMPARISON_PILL: Record<ThesisComparison["verdict"], { text: string; cls: string }> = {
  aligned: { text: "一致", cls: "pill ok" },
  conflict: { text: "冲突", cls: "pill warn" },
  none: { text: "无对照", cls: "pill" }
};

const THESIS_DIRECTION_LABELS: Record<"bull" | "bear" | "neutral", string> = {
  bull: "看多",
  bear: "看空",
  neutral: "中性"
};

const THESIS_VISIBILITY_LABELS: Record<"system" | "public", string> = {
  system: "系统可用",
  public: "公开"
};

interface ComparisonRowThesis {
  direction: "bull" | "bear" | "neutral";
  targetLow: number | null;
  targetHigh: number | null;
  invalidationPrice: number | null;
  visibility: "system" | "public";
}

/** One row: the viewer's own thesis, this run's verdict for the same symbol,
 * and - always - the sentence saying which of the two facts the reader is
 * looking at. A 无对照 row states its reason; it never renders as a blank. */
function renderComparisonRow(comparison: ThesisComparison, thesis: ComparisonRowThesis): Html {
  const pill = COMPARISON_PILL[comparison.verdict];
  const range =
    thesis.targetLow !== null && thesis.targetHigh !== null
      ? html` · 目标区间 <span class="mono">${thesis.targetLow} - ${thesis.targetHigh}</span>`
      : trustedHtml("");
  const invalidation =
    thesis.invalidationPrice !== null
      ? html` · 失效价 <span class="mono">${thesis.invalidationPrice}</span>`
      : trustedHtml("");
  const conclusionLine = comparison.box
    ? html`<p style="margin:4px 0 0;font-size:12.5px;color:var(--sub)">本次结论：${comparison.box.coreConclusion}（置信度 ${CONFIDENCE_LABELS[comparison.box.confidence]}）</p>`
    : trustedHtml("");
  const rangeLine = comparison.rangeNote
    ? html`<p style="margin:4px 0 0;font-size:12.5px;color:var(--sub)">${comparison.rangeNote}</p>`
    : trustedHtml("");

  return html`<div class="disc" style="margin-bottom:10px;padding-bottom:8px;border-bottom:1px dashed var(--line)">
    <b class="mono">${comparison.symbol}</b>
    <span class="${pill.cls}" style="margin-left:6px">${pill.text}</span>
    <span class="pill" style="margin-left:6px;background:var(--card2);color:var(--sub)">${THESIS_VISIBILITY_LABELS[thesis.visibility]}</span>
    <p style="margin:6px 0 0;font-size:13px">我的论点：${THESIS_DIRECTION_LABELS[thesis.direction]}${range}${invalidation}</p>
    ${conclusionLine}
    <p style="margin:4px 0 0;font-size:12.5px">${comparison.reason}</p>
    ${rangeLine}
  </div>`;
}

/**
 * Renders §9 for ONE viewer, or nothing at all on a report kind that has no
 * §9 (only 个股分析 carries the eight public sections this ninth belongs to).
 *
 * PRIVACY: the theses come from `loadOwnTheses(db, viewerId)`, whose
 * `owner_id = ?` is in the WHERE clause, so another member's rows - public
 * ones included - cannot reach this section. Two members opening the same
 * URL get the same eight public sections and two different ninth sections;
 * neither can see the other's. `status = 'active'` filtering happens here
 * because a withdrawn or superseded thesis is not a position the reader
 * still holds, and comparing it would put a verdict on a judgement they
 * already retired.
 */
function renderStrategyComparisonSection(
  deps: ReportsRouteDeps,
  entry: ReportIndexEntry,
  rawMd: string,
  viewerId: string
): Html {
  if (entry.type !== "stock-analysis") {
    return trustedHtml("");
  }

  const analysedSymbols = listAnalysedSymbols(rawMd);
  const theses = loadOwnTheses(deps.db, viewerId).filter((row) => row.status === "active");
  const scopeNote = html`<p style="margin:0 0 10px;font-size:12.5px;color:var(--sub)">
    这一段按登录者动态生成：只读<b>你自己</b>的论点（系统可用 + 公开两档）。其他成员的论点不会出现在这里，你的论点也不会出现在他们打开的同一份报告里。前 8 段是公共内容，对所有成员一致。
  </p>`;

  if (theses.length === 0) {
    // The worked example names a symbol THIS batch actually analysed, so
    // following it produces a comparison on the very next run rather than one
    // more 无对照 row for a symbol nobody is covering.
    const exampleSymbol = analysedSymbols[0] ?? "TSM.US";
    return html`<div class="bento" style="margin-top:10px">
      <section class="card w2 dt-w4">
        <h2>我的策略对照 <span class="pill">仅你可见</span></h2>
        ${scopeNote}
        ${renderEmptyState(
          `你还没有记过任何论点，所以这一段没有可对照的内容（本次分析覆盖了 ${analysedSymbols.length} 只标的）。`,
          `论点卡记的是「看多/看空 + 目标区间 + 失效价 + 依据」。在飞书单聊里说一句「记一条 ${exampleSymbol} 的看多论点，目标 400 到 480，跌破 380 失效」就能创建；默认「系统可用」档（只有你看得见），之后每一轮个股分析都会在这一段告诉你它和本轮结论是一致还是冲突。`
        )}
      </section>
    </div>`;
  }

  const thesisById = new Map(theses.map((row) => [row.id, row]));
  const comparisons = compareThesesWithReport(
    theses.map((row) => ({
      id: row.id,
      symbol: row.symbol,
      direction: row.direction,
      targetLow: row.targetLow,
      targetHigh: row.targetHigh,
      invalidationPrice: row.invalidationPrice,
      visibility: row.visibility
    })),
    rawMd
  );

  const counts = {
    aligned: comparisons.filter((row) => row.verdict === "aligned").length,
    conflict: comparisons.filter((row) => row.verdict === "conflict").length,
    none: comparisons.filter((row) => row.verdict === "none").length
  };

  const rows = joinHtml(
    comparisons.map((comparison) => {
      const thesis = thesisById.get(comparison.thesisId);
      return thesis ? renderComparisonRow(comparison, thesis) : trustedHtml("");
    })
  );

  return html`<div class="bento" style="margin-top:10px">
    <section class="card w2 dt-w4">
      <h2>我的策略对照 <span class="pill">仅你可见</span></h2>
      ${scopeNote}
      <p style="margin:0 0 10px;font-size:12.5px;color:var(--sub)">
        本次分析覆盖 ${analysedSymbols.length} 只标的；你的 ${comparisons.length} 条在册论点里，一致 ${counts.aligned} 条、冲突 ${counts.conflict} 条、无对照 ${counts.none} 条。
      </p>
      ${rows}
    </section>
  </div>`;
}

function renderReadingBody(
  deps: ReportsRouteDeps,
  member: Member,
  entry: ReportIndexEntry,
  rawMd: string,
  rendered: MarkdownRenderResult,
  now: Date,
  nonce: string
): Html {
  // U2: a reader who lands on a deep link has no idea how old the report is
  // until they read the date and subtract. The summary card says it outright,
  // and an old report says so in amber before its first sentence.
  const age = beijingDayAge(entry.date, now);
  const staleNote =
    age?.stale === true
      ? html`<p class="a" style="font-size:12px;margin:0 0 8px;line-height:1.65">⚠ 这是 ${entry.date}（${age.ago}）的报告，其中的行情、价位与结论都停在那一天。</p>`
      : trustedHtml("");

  const summarySection = html`<section class="card w2 dt-w4">
    <h2>摘要 <span class="mono" style="font-size:11px;color:var(--sub)">${entry.date}</span>${
      age ? html` <span class="pill ${age.stale ? "warn" : "ok"}">${age.ago}</span>` : trustedHtml("")
    }</h2>
    ${staleNote}
    ${renderSummaryLead(entry, rawMd)}
  </section>`;

  // Task 23 (2026-07-30): moved to render/toc.ts, which adds scroll
  // highlighting under this page's nonce CSP - see that module's header.
  const tocSection = renderReportToc(rendered.toc, nonce);

  const sourcesSection =
    rendered.sources.length > 0
      ? html`<section class="card w2 dt-w4" style="margin-top:10px">
          <h2>来源清单</h2>
          <ul style="margin:0;padding-left:18px;font-size:13px">
            ${joinHtml(
              rendered.sources.map(
                (source) =>
                  html`<li style="margin:4px 0"><a href="${source.url}" rel="noreferrer" target="_blank" style="color:var(--accent)">${source.text}</a></li>`
              )
            )}
          </ul>
        </section>`
      : trustedHtml("");

  return html`${entry.legacy ? renderLegacyBanner(entry.type) : trustedHtml("")}
    <div class="bento">${summarySection}</div>
    ${renderPersonalPageEntry(entry)}
    <div class="bento" style="margin-top:10px">
      <section class="card w2 dt-w4">
        ${tocSection}
        <div class="report-body" style="margin-top:10px">${rendered.html}</div>
      </section>
    </div>
    ${renderStrategyComparisonSection(deps, entry, rawMd, member.id)}
    <div class="bento" style="margin-top:10px">${sourcesSection}</div>
    ${REPORT_BODY_STYLE}`;
}

/**
 * 403 for an official-paper artifact this member may not read (defect B1).
 * States the actual reason - "belongs to another member" vs the concrete
 * reason ownership could not be established - because a 404 would claim the
 * report does not exist, and an empty page would read like "your account is
 * empty". Neither is true.
 */
function renderPaperForbiddenPage(member: Member, nonce: string, now: Date, detail: Html): string {
  const body = html`<div class="bento">
    <section class="card w2 dt-w4">
      <h2>403 无权访问</h2>
      ${detail}
    </section>
  </div>`;
  return renderPage({
    title: "403 无权访问",
    nav: "reports",
    member: { displayName: member.displayName },
    freshness: "最新",
    dataAsOf: null,
    degraded: [],
    bodyHtml: body,
    nonce,
    now
  });
}

/**
 * The ownership gate for owner-scoped artifacts. Returns `true` when the
 * request has been answered with a 403 and the caller must stop.
 *
 * Runs BEFORE the entry is looked up and before the file is read, so (a) no
 * account bytes are loaded for a member who may not have them, and (b) a
 * non-owner gets the SAME 403 whether or not that date has a file - the
 * response never reveals which dates exist. The viewer's own id is the only
 * thing compared against the attribution; nothing in the request can name an
 * owner.
 */
function refusedOwnerScopedReport(
  res: ServerResponse,
  deps: ReportsRouteDeps,
  dateParam: string,
  member: Member,
  nonce: string,
  now: Date
): boolean {
  if (hasPerMemberPaperSnapshot(deps.db, dateParam, member.id)) {
    return false;
  }
  const attribution = attributionFor(resolveOfficialPaperAttributions(deps.db), dateParam);
  if (attribution.kind === "owner" && attribution.ownerId === member.id) {
    return false;
  }

  const detail =
    attribution.kind === "owner"
      ? html`<p style="font-size:13px;color:var(--sub)">
          模拟盘快照写的是某一位成员账户的资金与仓位，只有该账户归属成员本人能打开。这一份不属于你。
        </p>`
      : html`<p style="font-size:13px;color:var(--sub)">
          这份模拟盘快照在磁盘上没有归属标注，系统也无法确认它写的是谁的账户（${attribution.reason}）。为避免把别人的账户内容给错人，它对任何成员都不开放；你自己的账户数据在
          <a href="/paper" style="color:var(--accent)">模拟盘</a> 页面。
        </p>`;
  sendHtml(res, 403, renderPaperForbiddenPage(member, nonce, now, detail));
  return true;
}

function renderReadingPage(
  res: ServerResponse,
  deps: ReportsRouteDeps,
  type: ReportType,
  dateParam: string,
  member: Member,
  nonce: string
): void {
  const now = currentNow(deps);
  // Owner-scoped types (模拟盘快照) answer only their owner, so EVERY response
  // on that path - 404 shells included - is owner-private for caching purposes
  // (defect B2).
  const ownerScoped = isOwnerScopedType(type);
  const send = (status: number, body: string): void => sendHtml(res, status, body);

  // Validate BEFORE touching the filesystem at all (path traversal guard -
  // e.g. `/daily/../../etc/passwd` never reaches scanReports/readFileSync
  // because dateParam fails this check first).
  if (!DATE_PARAM_RE.test(dateParam)) {
    send(404, renderNotFoundPage(member, nonce, now));
    return;
  }

  // Ownership is resolved before anything is scanned or read - see
  // refusedOwnerScopedReport.
  if (ownerScoped && refusedOwnerScopedReport(res, deps, dateParam, member, nonce, now)) {
    return;
  }

  const entries = ownerScoped ? scanOwnerScopedReports(deps.repoRoot) : scanReports(deps.repoRoot);
  // A per-member snapshot means this date belongs to the new one-file-per-
  // account format. In that mode the viewer may read only their exact owner-
  // suffixed artifact; a missing file is a 404, never permission to fall back
  // to a same-date legacy/shared artifact. Legacy selection remains available
  // only when the date was authorized by the legacy attribution rule above.
  const perMemberMode = ownerScoped
    && hasPerMemberPaperSnapshot(deps.db, dateParam, member.id);
  const entry = entries.find((candidate) => (
    candidate.type === type
    && candidate.date === dateParam
    && (
      !ownerScoped
      || (perMemberMode ? candidate.ownerId === member.id : candidate.ownerId === undefined)
    )
  ));
  if (!entry) {
    send(404, renderNotFoundPage(member, nonce, now));
    return;
  }

  const rawMd = readFileSync(entry.mdPath, "utf8");
  const rendered = renderMarkdown(rawMd, { sectionDetails: true });
  const freshness: Freshness = entry.date === formatBeijingDate(now) ? "最新" : "延迟";

  const page = renderPage({
    title: entry.title,
    nav: "reports",
    member: { displayName: member.displayName },
    freshness,
    // U2: a report reading page IS its date - stamping the topbar with the
    // request clock told a reader a 3-day-old report was "生成于" just now.
    dataAsOf: describeDataDay(entry.date, now),
    degraded: [],
    bodyHtml: renderReadingBody(deps, member, entry, rawMd, rendered, now, nonce),
    nonce,
    now
  });
  send(200, page);
}
