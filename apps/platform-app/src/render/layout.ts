import { formatBeijingWeekdayTime } from "./format.js";
import { html, joinHtml, trustedHtml, type Html } from "./html.js";
import { COLOR_SCHEME_CSS, STRUCTURAL_CSS, THEME_DARK_CSS, THEME_LIGHT_CSS } from "./tokens.js";

/** The top-level destinations (identical set in both
 * the desktop sidenav and the mobile bottom tab bar). */
export type NavId = "home" | "reports" | "news" | "paper" | "strategy" | "settings";

/** Freshness enum for the generated-at bar's pill (plan Task 3). */
export type Freshness = "最新" | "延迟" | "部分缺失";

export interface RenderPageMember {
  displayName: string;
}

/**
 * `dataAsOf`'s third state: THIS PAGE SHOWS DATA AND ITS TIME CANNOT BE
 * DETERMINED.
 *
 * WHY IT IS NOT JUST `null` (2026-07-30, Task 19). `null` means "this page
 * has no data time because it has no data" - a 404 shell, a 403, a bare
 * form - and the topbar then says nothing about data, correctly. A page that
 * IS showing content whose time it could not resolve is a different fact, and
 * rendering it the same way hides a hole: the reader sees a list of rows and
 * a 页面生成于 clock, and the only timestamp on screen belongs to their own
 * request. So this state renders 「数据时间未知」 with the reason, per the
 * Global Constraint that unavailable data gets an honest disclosure naming
 * why (a silently absent number is a fabrication too).
 */
export interface UnknownDataTime {
  /** Reader-facing, names the reason - it is rendered in the topbar. */
  readonly unknownReason: string;
}

/** Builds the `dataAsOf` value for "has data, time unresolvable". */
export function unknownDataTime(reason: string): UnknownDataTime {
  return { unknownReason: reason };
}

function isUnknownDataTime(value: DataAsOf): value is UnknownDataTime {
  return typeof value === "object" && value !== null && "unknownReason" in value;
}

/** What the topbar can be told about when this page's content is from:
 * a pre-formatted string (known), an `UnknownDataTime` (has data, no time),
 * or `null` (no data at all). */
export type DataAsOf = string | UnknownDataTime | null;

export interface RenderPageOptions {
  title: string;
  nav: NavId;
  member: RenderPageMember;
  freshness: Freshness;
  /**
   * WHEN THE CONTENT ON THIS PAGE IS FROM, already formatted for a reader by
   * render/format.ts's `describeDataDay`/`describeDataInstant` (e.g.
   * `07-27（3 天前）`). REQUIRED - `null` is a legal value but must be chosen
   * deliberately, and means "this page has no data time" (a 404, a
   * forbidden page, a pure form): the topbar then shows only 页面生成于.
   *
   * WHY REQUIRED (2026-07-30, U2): the topbar used to read `生成于 07-30 周四
   * 00:18` on a page whose entire content was from 07-27. That timestamp
   * described the REQUEST, and a reader who assumes it describes the data -
   * which is the only reason a "生成于" line is on a data page at all - was
   * silently misled by three days. Making the field required forces every
   * one of this app's pages to state, in its own render call, where its data
   * time comes from; there is no default that could be wrong.
   *
   * `unknownDataTime(reason)` is the third answer, for a page that HAS
   * content but could not date it - see UnknownDataTime above.
   */
  dataAsOf: DataAsOf;
  /** Non-empty => render the degradation banner (req §1.1: never silent). */
  degraded: string[];
  /** Page content. Must be pre-built `Html` - never a raw string - so every
   * template in the app is forced through the escaping/trustedHtml
   * discipline in ./html.ts. */
  bodyHtml: Html;
  /** Per-request CSP nonce; lands on this page's single inline `<script>`. */
  nonce: string;
  /** Injectable clock for deterministic tests; defaults to wall clock. */
  now?: Date;
}

interface NavItemDef {
  id: NavId;
  href: string;
  label: string;
  icon: Html;
}

// Nav icons copied VERBATIM from final.html (both the sidenav .nav-item and
// mobile .tab reuse the same markup; final.html's CSS sizes them per
// context via `.nav-item svg` / `.tab svg`, not inline width/height).
const NAV_ITEMS: readonly NavItemDef[] = [
  {
    id: "home",
    href: "/",
    label: "首页",
    icon: trustedHtml(
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V21h14V9.5"/></svg>'
    )
  },
  {
    id: "reports",
    href: "/reports",
    label: "报告",
    icon: trustedHtml(
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3h9l4 4v14H6z"/><path d="M9 12h6M9 16h6"/></svg>'
    )
  },
  {
    id: "news",
    href: "/news",
    label: "新闻",
    icon: trustedHtml(
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="15" rx="2"/><path d="M7 9h7M7 13h10M7 17h6"/></svg>'
    )
  },
  {
    id: "paper",
    href: "/paper",
    label: "模拟盘",
    icon: trustedHtml(
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 17l5-5 4 3 6-7 3 3"/><path d="M3 21h18"/></svg>'
    )
  },
  {
    id: "strategy",
    href: "/strategy",
    label: "策略",
    icon: trustedHtml(
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4.5"/><circle cx="12" cy="12" r="1"/></svg>'
    )
  },
  {
    id: "settings",
    href: "/settings/watchlist",
    label: "设置",
    icon: trustedHtml(
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1-2.8 2.8-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.6v.2h-4V21a1.7 1.7 0 0 0-1-1.6 1.7 1.7 0 0 0-1.9.3l-.1.1L4.2 17l.1-.1a1.7 1.7 0 0 0 .3-1.9A1.7 1.7 0 0 0 3 14H2.8v-4H3a1.7 1.7 0 0 0 1.6-1 1.7 1.7 0 0 0-.3-1.9L4.2 7 7 4.2l.1.1a1.7 1.7 0 0 0 1.9.3A1.7 1.7 0 0 0 10 3V2.8h4V3a1.7 1.7 0 0 0 1 1.6 1.7 1.7 0 0 0 1.9-.3l.1-.1L19.8 7l-.1.1a1.7 1.7 0 0 0-.3 1.9 1.7 1.7 0 0 0 1.6 1h.2v4H21a1.7 1.7 0 0 0-1.6 1Z"/></svg>'
    )
  }
];

// Sidenav's own theme toggle icon (distinct from the topbar's 🌓 emoji
// button) - copied verbatim from final.html's <button class="theme-btn">.
const THEME_TOGGLE_SIDENAV_ICON = trustedHtml(
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>'
);

// The inline theme-init/toggle script. The init IIFE and toggleTheme()'s
// body are copied VERBATIM from final.html's closing <script> block. This
// is the ONLY inline <script> this page emits; its `nonce` attribute must
// match the per-request CSP nonce.
//
// One deliberate deviation from final.html: the theme buttons there wire up
// via `onclick="toggleTheme()"` attributes, which final.html can do because
// it is a standalone mockup with no CSP. platform-app's real CSP is
// `script-src 'nonce-<nonce>'` (security.ts) with no `'unsafe-inline'`, and
// per the CSP3 spec a nonce-only script-src does NOT cover inline event
// handler attributes (only <script>/<style> elements) - browsers block
// onclick under that policy. Confirmed live: Chrome logs "Executing inline
// event handler violates... Content Security Policy" and the click is a
// no-op. So instead of onclick attributes, both theme buttons are wired up
// from inside this nonce'd script via addEventListener - same
// toggleTheme() logic, CSP-compliant invocation.
const THEME_SCRIPT_BODY = `(function(){
  var saved = localStorage.getItem('alphaloop-theme');
  var theme = saved || (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  document.documentElement.setAttribute('data-theme', theme);
})();
function toggleTheme(){
  var cur = document.documentElement.getAttribute('data-theme');
  var next = cur === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  localStorage.setItem('alphaloop-theme', next);
}
Array.prototype.forEach.call(document.querySelectorAll('.theme-btn'), function(btn){
  btn.addEventListener('click', toggleTheme);
});`;

/**
 * Formats an instant as `MM-DD 周X HH:mm` in Asia/Shanghai (Beijing) time,
 * echoing the `<b>07-12 周日</b> ... 生成 20:05` style used in final.html's
 * topbar mock. Beijing time has no DST, so a fixed IANA zone is exact.
 *
 * The implementation now lives in render/format.ts (one Intl formatter for
 * the whole app instead of five private copies); this export is kept because
 * routes/news.ts and layout.test.ts already reference it by this name.
 */
export function formatBeijingGeneratedAt(date: Date): string {
  return formatBeijingWeekdayTime(date);
}

/**
 * How old a paper-trading snapshot may be before its page stops calling
 * itself 最新. Was a private constant in home.ts; hoisted here (2026-07-30)
 * because member-card.ts and paper.ts show the SAME snapshot and used to
 * hard-code `freshness: "最新"` regardless of its age - three pages
 * disagreeing about whether the same row is fresh is a bug by construction.
 */
export const SNAPSHOT_FRESH_WINDOW_MS = 90 * 60 * 1000;

/** 最新 when the snapshot was fetched inside the window, 延迟 otherwise. A
 * caller with NO snapshot must pass 部分缺失 itself - there is deliberately
 * no "no data" case here, because a missing snapshot and a stale one are
 * different facts and the caller knows which it has. */
export function snapshotFreshness(fetchedAtIso: string, now: Date): Freshness {
  const fetchedMs = new Date(fetchedAtIso).getTime();
  if (Number.isNaN(fetchedMs)) {
    return "部分缺失";
  }
  return now.getTime() - fetchedMs < SNAPSHOT_FRESH_WINDOW_MS ? "最新" : "延迟";
}

/** Exported so other pages' own inline freshness pills (e.g. home.ts's
 * per-card "我的模拟盘概览" pill) map 最新/延迟/部分缺失 to the same
 * ok/warn color as this page's own topbar pill, instead of each carrying its
 * own copy that could silently drift out of sync with this one. */
export function freshnessPillClass(freshness: string): "ok" | "warn" {
  return freshness === "最新" ? "ok" : "warn";
}

function renderNavItem(item: NavItemDef, active: boolean, variant: "nav-item" | "tab"): Html {
  const className = active ? `${variant} on` : variant;
  return html`<a class="${className}" href="${item.href}">${item.icon}${item.label}</a>`;
}

function renderDegradedBanner(reasons: string[]): Html {
  if (reasons.length === 0) {
    return trustedHtml("");
  }
  const items = joinHtml(reasons.map((reason) => html`<li>${reason}</li>`));
  return html`<div class="bento" style="padding-bottom:0">
      <section class="card w2 dt-w4 amber" role="alert" aria-label="数据降级提示">
        <h2 style="color:var(--amber)">数据降级提示</h2>
        <ul style="margin:0;padding-left:18px;font-size:13px;color:var(--ink)">${items}</ul>
      </section>
    </div>`;
}

/**
 * Renders a complete platform-app HTML document: theme tokens + init script,
 * sidenav (desktop) / bottom tabs (mobile), the generated-at + freshness
 * bar, an optional degradation banner, the caller's body content, and a
 * footer. Exactly one inline `<script>` (theme init/toggle) is emitted,
 * carrying `nonce` - callers must set the matching
 * `Content-Security-Policy: script-src 'nonce-<nonce>'` header themselves
 * (see security.ts); this function only renders the markup.
 */
export function renderPage(options: RenderPageOptions): string {
  const { title, nav, member, freshness, degraded, bodyHtml, nonce, dataAsOf } = options;
  const now = options.now ?? new Date();
  const generatedAt = formatBeijingGeneratedAt(now);
  const pillClass = freshnessPillClass(freshness);
  // The data time is the PROMINENT half; the request time keeps its own,
  // explicitly-labelled slot so it can never be mistaken for the data's.
  const timeBar = isUnknownDataTime(dataAsOf)
    ? html`<span><b>${member.displayName}</b> · <span class="a">数据时间未知</span>（${dataAsOf.unknownReason}）</span
        ><span style="color:var(--sub);margin-left:8px">页面生成于 ${generatedAt}</span>`
    : dataAsOf
      ? html`<span><b>${member.displayName}</b> · 数据时间 ${dataAsOf}</span
          ><span style="color:var(--sub);margin-left:8px">页面生成于 ${generatedAt}</span>`
      : html`<span><b>${member.displayName}</b> · 页面生成于 ${generatedAt}</span>`;

  const sidenavItems = joinHtml(
    NAV_ITEMS.map((item) => renderNavItem(item, item.id === nav, "nav-item"))
  );
  const tabItems = joinHtml(NAV_ITEMS.map((item) => renderNavItem(item, item.id === nav, "tab")));

  const page = html`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · AlphaLoop</title>
<style>${trustedHtml(THEME_LIGHT_CSS)}
${trustedHtml(THEME_DARK_CSS)}
${trustedHtml(COLOR_SCHEME_CSS)}
${trustedHtml(STRUCTURAL_CSS)}</style>
</head>
<body>
<div class="app">
  <aside class="sidenav" aria-label="主导航">
    <div class="brand">Alpha<span>Loop</span></div>
    ${sidenavItems}
    <button class="theme-btn" type="button">${THEME_TOGGLE_SIDENAV_ICON}<span id="themeLabel2">切换主题</span></button>
  </aside>
  <div class="main">
    <div class="topbar">
      <span style="display:flex;flex-wrap:wrap;align-items:baseline">${timeBar}</span>
      <span style="display:flex;gap:8px;align-items:center">
        <span class="pill ${pillClass}">${freshness}</span>
        <button class="theme-btn" type="button" aria-label="切换深浅主题"><span id="themeLabel">🌓</span></button>
      </span>
    </div>
    ${renderDegradedBanner(degraded)}
    ${bodyHtml}
    <nav class="tabs" aria-label="主导航">
      ${tabItems}
    </nav>
    <footer style="padding:20px 16px 96px;text-align:center;font-size:11px;color:var(--sub)">AlphaLoop 内部平台 · 仅圈内成员可见</footer>
  </div>
</div>
<script nonce="${nonce}">
${trustedHtml(THEME_SCRIPT_BODY)}
</script>
</body>
</html>
`;

  return page.__html;
}
