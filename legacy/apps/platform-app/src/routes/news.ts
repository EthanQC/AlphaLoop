/**
 * News page (Phase 4 Task 7): `GET /news`. Identity-gated like every route
 * past Task 3 - identity here is a pure LOGIN gate, not an ownership filter:
 * news_events/news_event_sources have no owner_id column at all (schema v8),
 * because news is a public asset shared across the whole circle (see
 * data/news.ts's header comment). This replaces P4's honest placeholder
 * (disabled filter chips + an always-empty card grid) with real content: one
 * card per clustered event, backed by the SAME rows the daily/weekly report
 * pipeline writes (apps/openclaw-config/scripts/scheduled-report.mjs's
 * news-engine.mjs/news-store.mjs chain) - single writer, two render faces.
 *
 * Filter chips (全部/宏观/each tracked symbol) are plain `<a href>` links
 * carrying `?symbol=`/`?topic=`, mirroring routes/reports.ts's
 * renderTypeChip convention - no client-side JS, a real navigation per
 * click, active state driven by the resolved query string alone.
 *
 * Relative/absolute time ("3 小时前", expandable to the exact Beijing-time
 * timestamp) is a `<details>/<summary>` pair - pure HTML/CSS, no new inline
 * script beyond render/layout.ts's existing theme-toggle one.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";

import { methodNotAllowed, type Member } from "@packages/shared-types";

import {
  listFilterSymbols,
  listNewsEvents,
  summarizeNewsEventWindow,
  type ImpactDirection,
  type NewsEventRow,
  type NewsEventSourceRow
} from "../data/news.js";
import { renderUnauthorizedPage, resolveIdentity } from "../identity.js";
import { renderEmptyState } from "../render/empty-state.js";
import { describeDataInstant } from "../render/format.js";
import { html, joinHtml, type Html } from "../render/html.js";
import { formatBeijingGeneratedAt, renderPage, type Freshness } from "../render/layout.js";

// Same pattern as reports/markdown.ts's HTTP_LINK_RE (defense in depth): an
// external source URL (RSS feed / LLM agent-search) rendered directly into
// an href could be a javascript:/data: URL - CSP mitigates execution, but
// only ever rendering an http(s) URL as a clickable link closes the gap
// entirely instead of relying on CSP alone.
const HTTP_LINK_RE = /^https?:\/\//iu;

export interface NewsRouteDeps {
  db: DatabaseSync;
  /** Injectable clock for deterministic tests; defaults to wall clock. */
  now?: () => Date;
}

// Plan Task 7, req: "近 7 天窗" - the same window listEventsInWindow/
// listNewsEvents take a computed sinceIso cutoff for.
const WINDOW_DAYS = 7;
const WINDOW_MS = WINDOW_DAYS * 24 * 60 * 60 * 1000;

// 2026-07-30. §1.5 asks for 「可翻近 7 天」 and this page took that literally in
// the worst way: it rendered the ENTIRE window in one response. Measured against
// a byte-copy of the mini's live trading.sqlite (1307 events in window):
// 1303 event cards, 2,122,507 bytes. The filters do not rescue it either -
// ?topic=宏观 still matches 1208 events / 1,895,519 bytes, because most wire
// items implicate no specific ticker. On a phone that is a multi-second load and
// a DOM the browser has to lay out all at once.
//
// So the window stays 7 days and the reader pages through it. Ordering is
// newest-first, page size 50: at the live corpus's ~1.6 KB per card that is a
// ~100 KB page, and the whole window is still reachable (27 pages), which is
// what 「可翻近 7 天」 asks for. Nothing is truncated away - the page states the
// true total, and the pager preserves whatever symbol/topic filter is active, so
// the filter narrows the set first and the page size only slices what is left.
const PAGE_SIZE = 50;

// Freshness thresholds (plan Task 7, req): <6h since the most recent
// clustered event's last_published_at -> "最新"; <48h -> "延迟"; older, or no
// dated event at all -> "部分缺失".
const FRESH_WINDOW_MS = 6 * 60 * 60 * 1000;
const DELAYED_WINDOW_MS = 48 * 60 * 60 * 1000;

const MS_PER_MINUTE = 60 * 1000;
const MS_PER_HOUR = 60 * MS_PER_MINUTE;
const MS_PER_DAY = 24 * MS_PER_HOUR;

function sendHtml(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(body)
  });
  res.end(body);
}

function currentNow(deps: NewsRouteDeps): Date {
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
// Freshness
// ---------------------------------------------------------------------------

// Takes the window's newest `last_published_at` (an aggregate over every event
// matching the current filters) rather than a page of rows: what a reader needs
// to know is how fresh the FEED is, and that must not change because they walked
// back a page.
function computeFreshness(latestIso: string | null, now: Date): Freshness {
  if (!latestIso) {
    return "部分缺失";
  }
  const ageMs = now.getTime() - new Date(latestIso).getTime();
  if (ageMs < FRESH_WINDOW_MS) {
    return "最新";
  }
  if (ageMs < DELAYED_WINDOW_MS) {
    return "延迟";
  }
  return "部分缺失";
}

// ---------------------------------------------------------------------------
// Filter chips
// ---------------------------------------------------------------------------

function renderFilterChip(label: string, href: string, active: boolean): Html {
  const extraStyle = active
    ? "background:var(--accent-soft);color:var(--accent);border-color:var(--accent-border);font-weight:600"
    : "background:var(--card);color:var(--ink);border-color:var(--line)";
  return html`<a href="${href}" style="display:inline-flex;align-items:center;border:1px solid var(--line);border-radius:999px;padding:6px 14px;font-size:13px;margin:0 8px 8px 0;${extraStyle}">${label}</a>`;
}

function filterHref(params: Record<string, string | null>): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value) {
      query.set(key, value);
    }
  }
  const suffix = query.toString();
  return suffix ? `/news?${suffix}` : "/news";
}

function renderFilterChipsCard(
  symbols: readonly string[],
  activeSymbol: string | null,
  activeTopic: string | null,
  scope: "decision" | "all"
): Html {
  const isAll = !activeSymbol && !activeTopic;
  const chips = [
    renderFilterChip("与我相关", "/news", scope === "decision" && isAll),
    renderFilterChip("全部证据", "/news?scope=all", scope === "all" && isAll),
    renderFilterChip("宏观", filterHref({ topic: "宏观", scope: scope === "all" ? "all" : null }), activeTopic === "宏观"),
    ...symbols.map((symbol) => renderFilterChip(
      symbol,
      filterHref({ symbol, scope: scope === "all" ? "all" : null }),
      activeSymbol === symbol
    ))
  ];
  return html`<section class="card w2 dt-w4">
    <h2>筛选</h2>
    <div>${joinHtml(chips)}</div>
  </section>`;
}

// ---------------------------------------------------------------------------
// Event cards
// ---------------------------------------------------------------------------

const DIRECTION_LABELS: Record<string, string> = {
  bullish: "利好",
  bearish: "利空",
  mixed: "多空混合",
  unclear: "方向不明",
  neutral: "方向不明",
  unknown: "方向不明"
};

// Direction color per plan ("direction color .u/.d/neutral"): bullish->up
// (green, .u), bearish->down (red, .d), neutral/unknown-> amber (.a) - all
// three are STRUCTURAL_CSS text-color classes (tokens.ts), applied to a
// `border:1px solid currentColor` pill so the badge stays theme-aware without
// needing a new background token per direction.
function directionClass(direction: ImpactDirection): "u" | "d" | "a" {
  if (direction === "bullish") {
    return "u";
  }
  if (direction === "bearish") {
    return "d";
  }
  return "a";
}

function renderImpactBadge(event: NewsEventRow): Html {
  const direction = event.decisionDirection ?? event.impactDirection;
  const cls = directionClass(direction === "mixed" || direction === "unclear" ? "unknown" : direction);
  const label = DIRECTION_LABELS[direction ?? "unknown"];
  return html`<span class="${cls}" style="display:inline-flex;align-items:center;border:1px solid currentColor;border-radius:999px;padding:2px 10px;font-size:12px;font-weight:600">${label}</span>`;
}

function renderAffectedChips(affected: readonly string[]): Html {
  if (affected.length === 0) {
    return html`<span style="font-size:12.5px;color:var(--sub)">大盘/宏观</span>`;
  }
  const chips = affected.map(
    (symbol) => html`<span class="mono" style="display:inline-block;border:1px solid var(--line);border-radius:999px;padding:2px 9px;font-size:12.5px;color:var(--ink);margin:0 4px 4px 0">${symbol}</span>`
  );
  return joinHtml(chips);
}

// Relative time bucket ("3 小时前" etc.) - the visible summary of the
// `<details>` disclosure; the exact Beijing time is the disclosure's body,
// revealed on click/tap with no JS involved.
function formatRelativeTime(iso: string, now: Date): string {
  const ageMs = now.getTime() - new Date(iso).getTime();
  if (ageMs < 0) {
    return "刚刚";
  }
  if (ageMs < MS_PER_MINUTE) {
    return "刚刚";
  }
  if (ageMs < MS_PER_HOUR) {
    return `${Math.floor(ageMs / MS_PER_MINUTE)} 分钟前`;
  }
  if (ageMs < MS_PER_DAY) {
    return `${Math.floor(ageMs / MS_PER_HOUR)} 小时前`;
  }
  return `${Math.floor(ageMs / MS_PER_DAY)} 天前`;
}

function renderSourceLine(source: NewsEventSourceRow, now: Date): Html {
  const link = source.url && HTTP_LINK_RE.test(source.url)
    ? html`<a href="${source.url}" rel="noreferrer" target="_blank" style="color:var(--accent)">原文</a>`
    : html`<span style="color:var(--sub)">原文链接未提供</span>`;

  if (!source.publishedAt) {
    return html`<div class="alert"><time>时间未知</time><span><b>${source.publisher}</b> · ${link}</span></div>`;
  }

  const relative = formatRelativeTime(source.publishedAt, now);
  const absolute = formatBeijingGeneratedAt(new Date(source.publishedAt));
  return html`<div class="alert">
    <details style="flex:none">
      <summary style="cursor:pointer;font-size:11px;color:var(--sub);list-style:none">${relative}</summary>
      <div class="mono" style="font-size:10.5px;color:var(--sub);margin-top:2px">${absolute}（北京时间）</div>
    </details>
    <span><b>${source.publisher}</b> · ${link}</span>
  </div>`;
}

/**
 * Collapses the headline this card already shows as its `<h2>` out of the two
 * prose blocks underneath it.
 *
 * Measured 2026-07-30 against the mini's live news_events (1836 rows):
 * `impact_reason` is character-for-character equal to `title_zh` on 1474 of
 * them (80.3%), and `summary_zh` STARTS WITH `title_zh` on 1836 of them
 * (100%) - the wire services this pipeline reads (格隆汇/华尔街见闻 快讯) put
 * the headline on the summary's first line, and the clusterer copies the
 * headline into impact_reason whenever it has no distinct reason to give. So
 * every card printed its headline three times in a row, ~1300 cards deep.
 *
 * Deduplicated HERE rather than at write time on purpose: this heals all 1836
 * rows already in the database, whereas a producer-side change would only fix
 * rows written after it ships. Nothing is hidden - a reason that genuinely
 * differs from the headline, and a summary body beyond the repeated first
 * line, both still render in full.
 */
function dedupeHeadline(titleZh: string, text: string | null): string | null {
  if (text === null) {
    return null;
  }
  const title = titleZh.trim();
  const trimmed = text.trim();
  if (title.length === 0 || trimmed.length === 0) {
    return trimmed.length === 0 ? null : text;
  }
  if (trimmed === title) {
    return null;
  }
  // Only ever strips the headline when it is the summary's own FIRST LINE -
  // never a substring match mid-paragraph, which would mangle a sentence.
  const newline = trimmed.indexOf("\n");
  if (newline !== -1 && trimmed.slice(0, newline).trim() === title) {
    const rest = trimmed.slice(newline + 1).trim();
    return rest.length > 0 ? rest : null;
  }
  return text;
}

function renderEventCard(event: NewsEventRow, now: Date): Html {
  const sources = joinHtml(event.sources.map((source) => renderSourceLine(source, now)));
  const reason = dedupeHeadline(event.titleZh, event.impactReason);
  const summary = dedupeHeadline(event.titleZh, event.summaryZh);
  return html`<section class="card w2 dt-w2">
    <h2>${event.titleZh}${renderImpactBadge(event)}</h2>
    <div style="margin-bottom:8px">${renderAffectedChips(event.impactAffected)}</div>
    ${event.whyShown ? html`<p style="font-size:14px;color:var(--accent);margin-bottom:8px">为什么给你看：${event.whyShown}</p>` : ""}
    ${reason ? html`<p style="font-size:14px;color:var(--sub);margin-bottom:8px">${reason}</p>` : ""}
    ${summary ? html`<p style="font-size:14.5px;color:var(--ink);line-height:1.7;white-space:pre-line;margin-bottom:10px">${summary}</p>` : ""}
    <div>${sources}</div>
  </section>`;
}

function renderEmptyStateCard(filtered: boolean): Html {
  return html`<section class="card w2 dt-w4">
    ${
      filtered
        ? renderEmptyState(
            "当前筛选条件下，近 7 天没有聚类事件。",
            "清掉上方的标的/主题筛选片即可看全部事件；筛选范围只覆盖全体成员标的池的并集，池外标的不会有新闻。"
          )
        : renderEmptyState(
            "近 7 天没有聚类到任何新闻事件。",
            "新闻由日报（每交易日 ≤30 次检索）与周报（≤60 次）的生产流水线抓取后按事件聚类；连续几天空白通常意味着日报没有跑成，可以在飞书群里查系统告警。"
          )
    }
  </section>`;
}

// ---------------------------------------------------------------------------
// Pager
// ---------------------------------------------------------------------------

interface PageState {
  page: number;
  pageCount: number;
  total: number;
  offset: number;
}

/**
 * Resolves `?page=` against the filtered total. An out-of-range, zero, negative
 * or non-numeric page CLAMPS into range rather than rendering a blank grid that
 * looks identical to "no news at all" - the reader would have no way to tell a
 * bad URL from an empty feed.
 */
function resolvePageState(total: number, raw: string | null): PageState {
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const parsed = Number.parseInt(String(raw ?? "1"), 10);
  const page = Number.isFinite(parsed) ? Math.min(Math.max(parsed, 1), pageCount) : 1;
  return { page, pageCount, total, offset: (page - 1) * PAGE_SIZE };
}

/** Keeps the active symbol/topic filter across a page step - a pager that drops
 * the filter would silently widen what the reader is looking at. */
function pageHref(page: number, activeSymbol: string | null, activeTopic: string | null, scope: "decision" | "all"): string {
  const params = new URLSearchParams();
  if (activeSymbol) {
    params.set("symbol", activeSymbol);
  }
  if (activeTopic) {
    params.set("topic", activeTopic);
  }
  if (scope === "all") {
    params.set("scope", "all");
  }
  if (page > 1) {
    params.set("page", String(page));
  }
  const query = params.toString();
  return query.length > 0 ? `/news?${query}` : "/news";
}

function renderPagerLink(label: string, href: string | null): Html {
  if (!href) {
    return html`<span style="display:inline-flex;align-items:center;border:1px solid var(--line);border-radius:999px;padding:6px 14px;font-size:13px;margin:0 8px 8px 0;color:var(--sub);opacity:.5">${label}</span>`;
  }
  return html`<a href="${href}" style="display:inline-flex;align-items:center;border:1px solid var(--line);border-radius:999px;padding:6px 14px;font-size:13px;margin:0 8px 8px 0;background:var(--card);color:var(--ink)">${label}</a>`;
}

function renderPagerCard(
  state: PageState,
  shown: number,
  activeSymbol: string | null,
  activeTopic: string | null,
  scope: "decision" | "all"
): Html {
  const first = state.total === 0 ? 0 : state.offset + 1;
  const last = state.offset + shown;
  const prev = state.page > 1 ? pageHref(state.page - 1, activeSymbol, activeTopic, scope) : null;
  const next = state.page < state.pageCount ? pageHref(state.page + 1, activeSymbol, activeTopic, scope) : null;
  return html`<section class="card w2 dt-w4">
    <h2>翻页</h2>
    <p style="font-size:12.5px;color:var(--sub);margin-bottom:8px">近 ${WINDOW_DAYS} 天共 ${String(state.total)} 件事件，当前第 ${String(state.page)}/${String(state.pageCount)} 页（第 ${String(first)}-${String(last)} 件，按最近发布时间倒序）。筛选先生效，再分页。</p>
    <div>${joinHtml([renderPagerLink("← 更新", prev), renderPagerLink("更早 →", next)])}</div>
  </section>`;
}

// ---------------------------------------------------------------------------
// Assembly
// ---------------------------------------------------------------------------

function renderNewsBody(
  events: readonly NewsEventRow[],
  symbols: readonly string[],
  activeSymbol: string | null,
  activeTopic: string | null,
  now: Date,
  state: PageState,
  scope: "decision" | "all"
): Html {
  const cards = events.length > 0
    ? joinHtml(events.map((event) => renderEventCard(event, now)))
    : renderEmptyStateCard(activeSymbol !== null || activeTopic !== null);
  // The pager is omitted when the whole filtered window fits on one page -
  // "第 1/1 页" next to two dead arrows is noise, not navigation.
  const pager = state.pageCount > 1
    ? html`<div class="bento" style="margin-top:10px">${renderPagerCard(state, events.length, activeSymbol, activeTopic, scope)}</div>`
    : html``;

  return html`<div class="bento">${renderFilterChipsCard(symbols, activeSymbol, activeTopic, scope)}</div>
    ${pager}
    <div class="bento" style="margin-top:10px">${cards}</div>
    ${pager}`;
}

export function renderNewsPage(
  res: ServerResponse,
  deps: NewsRouteDeps,
  member: Member,
  url: URL,
  nonce: string
): void {
  const now = currentNow(deps);
  const activeSymbol = url.searchParams.get("symbol");
  const activeTopic = url.searchParams.get("topic");
  const scope: "decision" | "all" = url.searchParams.get("scope") === "all" ? "all" : "decision";

  const sinceIso = new Date(now.getTime() - WINDOW_MS).toISOString();
  const filters = {
    sinceIso,
    ownerId: member.id,
    scope,
    ...(activeSymbol ? { symbol: activeSymbol } : {}),
    ...(activeTopic ? { topic: activeTopic } : {})
  };
  // Total + newest timestamp over the whole FILTERED window, then one page of
  // rows out of it. Both halves share buildWindowQuery (data/news.ts), so the
  // count the pager prints and the rows it pages through are the same set.
  const summary = summarizeNewsEventWindow(deps.db, filters);
  const state = resolvePageState(summary.total, url.searchParams.get("page"));
  const events = listNewsEvents(deps.db, { ...filters, limit: PAGE_SIZE, offset: state.offset });
  const symbols = listFilterSymbols(deps.db);

  const page = renderPage({
    title: "新闻",
    nav: "news",
    member: { displayName: member.displayName },
    // Freshness and 数据时间 both come from the WINDOW's newest event, not from
    // this page's newest row: paging back to page 20 does not make the news feed
    // three days stale, and printing that it did would be a false claim about
    // the data behind the page. `last_published_at` is exactly the newest
    // source's published_at (verified on all 1836 of the mini's live rows), so
    // this is the same instant the pre-paging code derived by scanning sources.
    freshness: computeFreshness(summary.latestPublishedAt, now),
    // U2: the newest event's own published time IS this page's data time -
    // the news feed has no separate generation step of its own. There is no
    // "listed but undated" case to disclose here: data/news.ts's
    // `listNewsEvents` filters on `last_published_at IS NOT NULL`, so an
    // event with no known time is never on this page in the first place.
    dataAsOf: summary.latestPublishedAt ? describeDataInstant(summary.latestPublishedAt, now) : null,
    degraded: [],
    bodyHtml: renderNewsBody(events, symbols, activeSymbol, activeTopic, now, state, scope),
    nonce,
    now
  });
  sendHtml(res, 200, page);
}

/**
 * Routes `GET /news`. Returns `true` if the request was handled (including
 * the 401/405 cases), `false` if the path isn't `/news` so the caller can
 * keep trying other routes.
 */
export function handleNewsRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: NewsRouteDeps,
  nonce: string
): boolean {
  if (url.pathname !== "/news") {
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

  renderNewsPage(res, deps, member, url, nonce);
  return true;
}
