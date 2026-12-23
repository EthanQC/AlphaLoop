/**
 * Phase 8 Task 3 (2026-07-16 plan): the submission/promotion JSON API behind
 * the in-site question box - `POST /api/research` (enqueue a new research
 * task, subject to the daily quota) and `POST /api/research/:id/promote`
 * (private -> public, owner-gated).
 *
 * IDENTITY CHAIN - deliberately `resolveIdentity`, NOT `resolveBearerIdentity`
 * (unlike routes/api-strategy.ts's bearer-only write surface): the plan is
 * explicit that this endpoint serves TWO different callers - "首页提问框走
 * Access" (a browser session behind Cloudflare Access, carrying only the
 * `Cf-Access-Authenticated-User-Email` header) AND "skill 走 bearer" (a
 * member's own skill client, carrying `Authorization: Bearer <token>`) - so
 * this module accepts either, with bearer winning if both are present
 * (identity.ts's own resolution order), exactly like every GET/HTML route in
 * this app already does. api-strategy.ts's bearer-only rule does NOT apply
 * here; that rule is specific to the machine-only strategy-memory WRITE
 * surface, not a blanket "no Access header on writes" policy for this whole
 * app.
 *
 * OWNERSHIP IS ALWAYS THE RESOLVED IDENTITY, NEVER A BODY FIELD: mirrors
 * api-strategy.ts's own module header - `identity.id` is the only source of
 * `ownerId` a submitted task is ever created with; a body `ownerId` field (if
 * present at all) is never read, so a caller attempting to submit "as"
 * another member via a spoofed body field simply creates a row owned by
 * THEIR OWN resolved identity instead (api-research.test.ts's negative test).
 *
 * QUOTA: `ResearchTaskRepository.createIfWithinQuota` (Task 1) already do the
 * atomic count-then-insert; this handler's only job is computing "today" as
 * a US/Eastern trading-day label (`currentUsEasternTradingDay` below) to pass
 * in, and translating a `{ok:false, reason:'quota_exceeded'}` result into the
 * plan's exact Chinese 429 message.
 *
 * WORKER KICK IS NON-BLOCKING: a successful submission returns
 * `{ok:true, taskId, redirect}` immediately - the response is never delayed
 * waiting for the (potentially many-second) research pipeline to run. The
 * injected `researchWorker.tick()` call (if a worker was supplied at all) is
 * deliberately NOT awaited by the HTTP response path; any rejection it
 * produces is caught and merely logged (worker.ts's own `tick()` already
 * guarantees it never rejects in the first place - this catch is pure
 * defense-in-depth against a future change to that contract).
 *
 * TWO SUBMISSION SHAPES (Phase 8 Task 4, 2026-07-16 plan): the home page's
 * question box (routes/home.ts) is now a real `<form method="post"
 * action="/api/research">`, which a browser submits as a full-page
 * navigation with an `application/x-www-form-urlencoded` body - not JSON.
 * The skill/bearer caller this endpoint already served keeps sending JSON.
 * `handleSubmit` branches on the REQUEST's `Content-Type` (not the `Accept`
 * header - a plain `curl`/test client sends `Accept: *\/*` by default, which
 * would make an Accept-based branch indistinguishable from "any API caller",
 * whereas a browser `<form>` post's Content-Type is deterministically
 * `application/x-www-form-urlencoded` unless `enctype` is overridden, which
 * home.ts's form never does):
 *   - `application/x-www-form-urlencoded` body -> a browser form post. On
 *     success, respond `303 See Other` with `Location: /research/<id>` (a
 *     303 - not 302 - so the browser's follow-up request is forced to GET
 *     regardless of the original method, the standard "POST then redirect to
 *     a GET page" pattern). This is a full navigation, so JSON in the body
 *     would just be plain text dumped in the browser - a redirect is the
 *     only reasonable response shape here.
 *   - anything else (including no body / JSON / missing Content-Type) -> the
 *     original `{ok, taskId, redirect}` JSON shape, unchanged, for the
 *     skill/bearer caller and every existing test.
 * Error responses (400 empty question, 429 quota) are NOT branched the same
 * way - both callers still get the same JSON error body on those paths. A
 * browser form submission that somehow hits one of those (the `required`
 * attribute on home.ts's input makes an empty submit unreachable in
 * practice; quota exhaustion is a real but rare edge someone can hit) will
 * see the raw JSON error rather than a rendered page - a known, accepted gap
 * for this task (no error-banner UI was in scope), not a silent failure.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";

import {
  AuditLogRepository,
  ResearchTaskRepository,
  methodNotAllowed,
  readJsonBody,
  sendJson
} from "@packages/shared-types";

import { createThesis, type ThesisDirection } from "../data/strategy-write.js";
import { resolveIdentity } from "../identity.js";
import { guardAsyncWrite } from "./async-guard.js";

/** Minimal shape this route needs from a research worker - matches
 * `ResearchWorker`'s own `tick` method (research/worker.ts) without importing
 * the whole worker module, so this route (and its tests) can inject a bare
 * `{tick: async () => ...}` fake with no dependency on how the real worker is
 * built. */
export interface ResearchWorkerLike {
  tick(): Promise<boolean>;
}

export interface ApiResearchRouteDeps {
  db: DatabaseSync;
  /** Injectable clock for deterministic tests; defaults to wall clock. */
  now?: () => Date;
  /** In-process research worker (research/worker.ts) to kick, fire-and-
   * forget, after a successful submission. Omitted entirely in tests that
   * don't care about processing (the task stays `queued`, precisely like a
   * real submission an instant before the worker's next tick would look). */
  researchWorker?: ResearchWorkerLike;
}

const NEW_YORK_TIMEZONE = "America/New_York";

/**
 * TS port (NOT an import - see research/worker.ts's own module header for
 * the full "apps/openclaw-config/scripts is plain .mjs with no dist of its
 * own" rationale, which applies identically here) of trading-schedule.mjs's
 * `currentUsEasternTradingDay` - the exact same Intl-based zoned-date-label
 * computation as that file's `getZonedParts(date, 'America/New_York').
 * dateLabel`, trimmed to only the year/month/day fields this endpoint needs
 * (no weekday/hour/minute/second - this module has no use for them). Mirrors
 * database.test.ts's own `todayUsEasternTradingDay` test helper, which
 * documents the identical "not imported, for the same package-layering
 * reason" rule for the SAME computation. ANTI-DRIFT: any change to
 * trading-schedule.mjs's zoned-date-label algorithm must be mirrored here.
 */
function currentUsEasternTradingDay(date: Date): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: NEW_YORK_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(date);
  const byType = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${byType.year}-${byType.month}-${byType.day}`;
}

function currentNow(deps: ApiResearchRouteDeps): Date {
  return deps.now ? deps.now() : new Date();
}

function unauthorized(res: ServerResponse): void {
  sendJson(res, 401, {
    ok: false,
    error: "未获授权：请通过圈内白名单邮箱登录，或提供有效的 Authorization: Bearer <token>"
  });
}

const FORM_URLENCODED_CONTENT_TYPE = "application/x-www-form-urlencoded";

export interface ResearchOperationRedirect {
  reason: "operational_intent";
  redirect: "/settings/watchlist" | "/settings/alerts" | "/strategy" | "/paper";
  message: string;
}

export function preflightResearchOperation(question: string): ResearchOperationRedirect | null {
  const text = question.trim();
  const imperative = /(帮我|请|新建|创建|添加|加到|删除|移除|暂停|恢复|设置|修改|改成|设为|批准|审批|拒绝|减半|下单|执行|调仓)/u.test(text)
    || /^(买入|卖出)\s*\d/u.test(text)
    || /(帮我|请).*(买入|卖出)/u.test(text);
  if (!imperative) {
    return null;
  }
  if (/(提醒|预警|阈值)/u.test(text)) {
    return { reason: "operational_intent", redirect: "/settings/alerts", message: "这是提醒配置，不占用研究额度；请到提醒设置处理。" };
  }
  if (/(自选|标的池|关注列表|关注标的)/u.test(text)) {
    return { reason: "operational_intent", redirect: "/settings/watchlist", message: "这是关注列表配置，不占用研究额度；请到关注列表处理。" };
  }
  if (/(规则|纪律|策略|论点|记忆)/u.test(text)) {
    return { reason: "operational_intent", redirect: "/strategy", message: "这是策略配置，不占用研究额度；请到策略页处理。" };
  }
  if (/(批准|审批|拒绝|减半|提案|买入|卖出|下单|调仓)/u.test(text)) {
    return { reason: "operational_intent", redirect: "/paper", message: "这是模拟盘/审批操作，不占用研究额度；审批必须由本人在飞书卡片点击。" };
  }
  return null;
}

/** True for a browser `<form method="post">` submission (home.ts's question
 * box) - see module header's "TWO SUBMISSION SHAPES". Matched as a prefix,
 * not an exact string, since a real browser sends
 * `application/x-www-form-urlencoded;charset=UTF-8` (a `;charset=` suffix),
 * not the bare MIME type. */
function isFormUrlEncoded(req: IncomingMessage): boolean {
  const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
  return contentType.startsWith(FORM_URLENCODED_CONTENT_TYPE);
}

async function readRawBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readBody(req: IncomingMessage, formEncoded: boolean): Promise<Record<string, unknown>> {
  if (formEncoded) {
    const raw = await readRawBody(req);
    return Object.fromEntries(new URLSearchParams(raw).entries());
  }
  try {
    const parsed = await readJsonBody<unknown>(req);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------------------
// POST /api/research
// ---------------------------------------------------------------------------

async function handleSubmit(req: IncomingMessage, res: ServerResponse, deps: ApiResearchRouteDeps): Promise<void> {
  const identity = resolveIdentity(req, deps.db);
  if (!identity) {
    unauthorized(res);
    return;
  }

  const isFormSubmit = isFormUrlEncoded(req);
  const body = await readBody(req, isFormSubmit);

  // `question` is the ONLY body field this endpoint reads - see module
  // header: any `ownerId` field the caller sends is silently ignored, never
  // rejected, exactly like api-strategy.ts's own write endpoints.
  const question = typeof body.question === "string" ? body.question.trim() : "";
  if (!question) {
    sendJson(res, 400, { ok: false, error: "缺少 question 字段", field: "question" });
    return;
  }

  const operation = preflightResearchOperation(question);
  if (operation) {
    if (isFormSubmit) {
      res.writeHead(303, { Location: operation.redirect });
      res.end();
      return;
    }
    sendJson(res, 409, { ok: false, ...operation });
    return;
  }

  const now = currentNow(deps);
  const tradingDay = currentUsEasternTradingDay(now);
  const repo = new ResearchTaskRepository(deps.db);
  const result = repo.createIfWithinQuota({ ownerId: identity.id, question, tradingDay });

  if (!result.ok) {
    sendJson(res, 429, {
      ok: false,
      error: `今日研究配额已用完（${result.used}/${result.limit}），美东交易日切界后重置`,
      used: result.used,
      limit: result.limit
    });
    return;
  }

  if (deps.researchWorker) {
    // Fire-and-forget - see module header's "WORKER KICK IS NON-BLOCKING".
    deps.researchWorker.tick().catch((error: unknown) => {
      console.warn(
        `POST /api/research: kicked worker tick failed: ${error instanceof Error ? error.message : String(error)}`
      );
    });
  }

  const redirect = `/research/${result.task.id}`;
  if (isFormSubmit) {
    // See module header's "TWO SUBMISSION SHAPES" - 303 (not 302) so the
    // browser's follow-up request is a GET regardless of the original
    // method.
    res.writeHead(303, { Location: redirect });
    res.end();
    return;
  }

  sendJson(res, 201, { ok: true, taskId: result.task.id, redirect });
}

// ---------------------------------------------------------------------------
// POST /api/research/:id/promote
// ---------------------------------------------------------------------------

async function handlePromote(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ApiResearchRouteDeps,
  taskId: string
): Promise<void> {
  const identity = resolveIdentity(req, deps.db);
  if (!identity) {
    unauthorized(res);
    return;
  }

  const repo = new ResearchTaskRepository(deps.db);
  const task = repo.getById(taskId);
  if (!task) {
    sendJson(res, 404, { ok: false, error: `未找到研究任务：${taskId}` });
    return;
  }
  // Resolve-row-first, compare-owner (proposal.ts/research.ts's own
  // discipline, cited by api-strategy.ts's module header) - 404 for a
  // nonexistent row is distinct from 403 for a real row owned by someone
  // else.
  if (task.ownerId !== identity.id) {
    sendJson(res, 403, { ok: false, error: "无权操作：该研究任务属于其他成员" });
    return;
  }

  // Capture the pre-promotion visibility BEFORE calling promoteVisibility:
  // that method is a no-op for an already-public task (returns the row
  // unchanged), so a retried/duplicate promote of an already-public task must
  // NOT append a second, misleading "research promote" audit entry for a state
  // change that didn't actually happen.
  const wasAlreadyPublic = task.visibility === "public";
  const updated = repo.promoteVisibility(taskId, identity.id);

  // Task 18 (2026-07-30): the research page's 「确认设为公开」 is a real
  // `<form method="post">` (routes/research.ts), so this endpoint now has the
  // SAME two submission shapes handleSubmit documents. A full-page navigation
  // gets a 303 back to the page it came from; the skill/bearer caller keeps
  // the unchanged JSON body.

  // Plan Task 3: "本阶段简化：仅 owner 校验 + 记 audit" - the reference-check
  // confirmation dialog (does the promoted verdict cite any 系统档 private
  // thesis/discipline text?) is explicitly out of scope here (front-end P10);
  // a REAL private->public transition is still audited, following strategy.mjs's
  // own `AuditLogRepository.write(category, "<noun> <verb>", payload)`
  // convention (e.g. its "thesis promote"/"card promote" entries).
  if (!wasAlreadyPublic) {
    new AuditLogRepository(deps.db).write("research", "research promote", { taskId, ownerId: identity.id });
  }

  if (isFormUrlEncoded(req)) {
    res.writeHead(303, { Location: `/research/${taskId}` });
    res.end();
    return;
  }

  sendJson(res, 200, { ok: true, task: updated });
}

// ---------------------------------------------------------------------------
// POST /api/research/:id/thesis - 存为论点 (req §1.3 step 4: 研判中的判断可一键
// "存为论点"), Task 18. The research page's control; owner-gated exactly like
// promote above (resolve the row first by id, then compare owners, so a
// missing row 404s and someone else's row 403s).
//
// WHY NOT api-strategy.ts: that module is bearer-token-only by design (its own
// module header), because it is the machine/skill write face. This is a
// browser form on a page the member is already reading, so it uses the same
// `resolveIdentity` chain the rest of this module documents - and the thesis
// it writes is owned by the RESOLVED identity, never by a body field.
//
// The thesis lands at `system` visibility (data/strategy-write.ts's default):
// saving a judgment is not publishing it, and there is a separate, deliberate
// promote step for that.
// ---------------------------------------------------------------------------

const THESIS_DIRECTIONS: ReadonlySet<string> = new Set(["bull", "bear", "neutral"]);

async function handleSaveAsThesis(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ApiResearchRouteDeps,
  taskId: string
): Promise<void> {
  const identity = resolveIdentity(req, deps.db);
  if (!identity) {
    unauthorized(res);
    return;
  }

  const isFormSubmit = isFormUrlEncoded(req);
  const body = await readBody(req, isFormSubmit);

  const task = new ResearchTaskRepository(deps.db).getById(taskId);
  if (!task) {
    sendJson(res, 404, { ok: false, error: `未找到研究任务：${taskId}` });
    return;
  }
  if (task.ownerId !== identity.id) {
    sendJson(res, 403, { ok: false, error: "无权操作：该研究任务属于其他成员" });
    return;
  }

  const symbol = typeof body.symbol === "string" ? body.symbol.trim().toUpperCase() : "";
  if (!symbol) {
    sendJson(res, 400, { ok: false, error: "缺少 symbol 字段", field: "symbol" });
    return;
  }
  const rawDirection = typeof body.direction === "string" ? body.direction : "";
  if (!THESIS_DIRECTIONS.has(rawDirection)) {
    sendJson(res, 400, { ok: false, error: "direction 只能是 bull/bear/neutral", field: "direction" });
    return;
  }
  const direction = rawDirection as ThesisDirection;

  // The saved thesis carries the verdict's OWN conclusion as its evidence
  // point - never an invented one, and never an empty shell. A finished task
  // always has a result_json; a hand-seeded row without one is refused rather
  // than saved blank.
  const conclusion = task.resultJson?.conclusion?.trim() ?? "";
  if (!conclusion) {
    sendJson(res, 400, { ok: false, error: "这条研判没有可保存的结论（result_json 为空）" });
    return;
  }
  const point = `来自研判「${task.title ?? task.question}」：${conclusion}`;

  const thesis = createThesis(deps.db, {
    ownerId: identity.id,
    symbol,
    direction,
    ...(direction === "bear" ? { bearPoints: [point] } : { bullPoints: [point] })
  });

  new AuditLogRepository(deps.db).write("research", "thesis from research", {
    taskId,
    thesisId: thesis.id,
    ownerId: identity.id,
    symbol
  });

  if (isFormSubmit) {
    res.writeHead(303, { Location: `/research/${taskId}` });
    res.end();
    return;
  }

  sendJson(res, 201, { ok: true, thesis });
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

/**
 * Routes every `/api/research*` endpoint this module owns. Returns `true` if
 * the request was handled (including 401/400/403/404/405 responses), `false`
 * if the path doesn't belong here so the caller (server.ts) can keep trying
 * other routes/handlers.
 */
export function handleApiResearchRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: ApiResearchRouteDeps
): boolean {
  const segments = url.pathname.split("/").filter((segment) => segment.length > 0);
  if (segments.length < 2 || segments[0] !== "api" || segments[1] !== "research") {
    return false;
  }

  if (segments.length === 2) {
    if (req.method !== "POST") {
      methodNotAllowed(res);
      return true;
    }
    guardAsyncWrite(handleSubmit(req, res, deps), req, res, "api-research");
    return true;
  }

  if (segments.length === 4 && segments[3] === "promote") {
    if (req.method !== "POST") {
      methodNotAllowed(res);
      return true;
    }
    guardAsyncWrite(handlePromote(req, res, deps, segments[2] as string), req, res, "api-research");
    return true;
  }

  if (segments.length === 4 && segments[3] === "thesis") {
    if (req.method !== "POST") {
      methodNotAllowed(res);
      return true;
    }
    guardAsyncWrite(handleSaveAsThesis(req, res, deps, segments[2] as string), req, res, "api-research");
    return true;
  }

  return false;
}
