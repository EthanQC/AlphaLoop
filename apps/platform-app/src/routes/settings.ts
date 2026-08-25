import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";

import { AlertRuleService, WatchlistService, methodNotAllowed, sendJson } from "@packages/shared-types";

import { createCsrfToken, verifyCsrfToken } from "../csrf.js";
import { renderUnauthorizedPage, resolveIdentity } from "../identity.js";
import { html, joinHtml, type Html } from "../render/html.js";
import { renderPage } from "../render/layout.js";

export interface SettingsRouteDeps {
  db: DatabaseSync;
  now?: () => Date;
}

const CSRF_TTL_MS = 2 * 60 * 60_000;
const FORM_LIMIT_BYTES = 32 * 1024;

function sendHtml(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

function actionToken(memberId: string, action: string, now: Date): string {
  return createCsrfToken(memberId, action, now.getTime() + CSRF_TTL_MS) ?? "";
}

function hiddenCsrf(token: string): Html {
  return html`<input type="hidden" name="csrf" value="${token}">`;
}

function controlForm(action: string, token: string, fields: Html, label: string, danger = false): Html {
  return html`<form method="post" action="${action}" style="display:inline-flex;gap:8px;align-items:center;flex-wrap:wrap">
    ${hiddenCsrf(token)}${fields}
    <button class="btn${danger ? "" : " primary"}" type="submit" style="flex:none;padding:7px 12px">${label}</button>
  </form>`;
}

function renderWatchlist(memberId: string, service: WatchlistService, now: Date): Html {
  const rows = service.list(memberId);
  const list = rows.length === 0
    ? html`<p style="font-size:13px;color:var(--sub)">还没有关注标的。先添加一只，例如 NVDA；最多启用 20 只。</p>`
    : joinHtml(rows.map((row) => {
        const action = row.active ? "pause" : "resume";
        return html`<div class="stat-line">
          <span><b class="mono">${row.symbol}</b> · ${row.active ? "正在关注" : "已暂停"}</span>
          <span style="display:flex;gap:6px">
            ${controlForm(`/settings/watchlist/${action}`, actionToken(memberId, `watchlist.${action}`, now), html`<input type="hidden" name="symbol" value="${row.symbol}">`, row.active ? "暂停" : "恢复")}
            ${controlForm("/settings/watchlist/remove", actionToken(memberId, "watchlist.remove", now), html`<input type="hidden" name="symbol" value="${row.symbol}">`, "移除", true)}
          </span>
        </div>`;
      }));
  return html`<section class="card w2 dt-w2">
    <h2>关注列表</h2>
    <div style="margin-bottom:12px">${controlForm(
      "/settings/watchlist/add",
      actionToken(memberId, "watchlist.add", now),
      html`<label>标的 <input name="symbol" required placeholder="NVDA" style="padding:8px;border:1px solid var(--line);border-radius:8px;background:var(--card);color:var(--ink)"></label>`,
      "添加关注"
    )}</div>
    ${list}
  </section>`;
}

function renderAlerts(memberId: string, service: AlertRuleService, now: Date): Html {
  const rows = service.list(memberId);
  const list = rows.filter((row) => !row.removedAt).length === 0
    ? html`<p style="font-size:13px;color:var(--sub)">还没有提醒。提醒只针对你当前启用的关注标的。</p>`
    : joinHtml(rows.filter((row) => !row.removedAt).map((row) => {
        const action = row.enabled ? "pause" : "resume";
        return html`<div class="stat-line">
          <span><b class="mono">${row.symbol}</b> · ${row.ruleType} · 阈值 ${row.threshold} · ${row.enabled ? "启用" : "暂停"}</span>
          <span style="display:flex;gap:6px">
            ${controlForm(`/settings/alerts/${action}`, actionToken(memberId, `alert.${action}`, now), html`<input type="hidden" name="ruleId" value="${row.id}">`, row.enabled ? "暂停" : "恢复")}
            ${controlForm("/settings/alerts/remove", actionToken(memberId, "alert.remove", now), html`<input type="hidden" name="ruleId" value="${row.id}">`, "移除", true)}
          </span>
        </div>`;
      }));
  return html`<section class="card w2 dt-w2">
    <h2>价格与风险提醒</h2>
    <div style="margin-bottom:12px">${controlForm(
      "/settings/alerts/create",
      actionToken(memberId, "alert.create", now),
      html`<label>标的 <input name="symbol" required placeholder="NVDA" style="width:96px;padding:8px;border:1px solid var(--line);border-radius:8px;background:var(--card);color:var(--ink)"></label>
      <label>类型 <select name="ruleType"><option value="daily_move">单日涨跌</option><option value="unrealized_pnl">浮动盈亏</option><option value="spike_5m">5 分钟波动</option><option value="exposure">仓位占比</option></select></label>
      <label>阈值 <input name="threshold" type="number" min="0.01" step="0.01" required value="5" style="width:82px"></label>
      <label>方向 <select name="direction"><option value="both">双向</option><option value="up">向上</option><option value="down">向下</option></select></label>
      <label>频率 <select name="frequency"><option value="once_daily">每日一次</option><option value="continuous">持续</option></select></label>`,
      "创建提醒"
    )}</div>
    ${list}
  </section>`;
}

async function readForm(req: IncomingMessage): Promise<URLSearchParams> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > FORM_LIMIT_BYTES) {
      throw new Error("表单过大。");
    }
    chunks.push(bytes);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

function actionName(group: string, action: string): string {
  return `${group === "alerts" ? "alert" : group}.${action}`;
}

async function handlePost(req: IncomingMessage, res: ServerResponse, url: URL, deps: SettingsRouteDeps): Promise<void> {
  const member = resolveIdentity(req, deps.db);
  if (!member) {
    sendJson(res, 401, { ok: false, error: "未获授权：请先登录" });
    return;
  }
  if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/x-www-form-urlencoded")) {
    sendJson(res, 415, { ok: false, error: "设置写入只接受表单提交。" });
    return;
  }
  const segments = url.pathname.split("/").filter(Boolean);
  const group = String(segments[1]);
  const action = String(segments[2]);
  try {
    const form = await readForm(req);
    const boundAction = actionName(group, action);
    if (!verifyCsrfToken(form.get("csrf") ?? "", member.id, boundAction, (deps.now?.() ?? new Date()).getTime())) {
      sendJson(res, 403, { ok: false, error: "表单已过期或校验失败，请刷新页面后重试。" });
      return;
    }
    if (group === "watchlist") {
      const service = new WatchlistService(deps.db);
      const symbol = form.get("symbol") ?? "";
      if (action === "add") service.add(member.id, symbol);
      else if (action === "pause") service.pause(member.id, symbol);
      else if (action === "resume") service.resume(member.id, symbol);
      else if (action === "remove") service.remove(member.id, symbol);
      else throw new Error("不支持的关注列表操作。");
    } else if (group === "alerts") {
      const service = new AlertRuleService(deps.db);
      if (action === "create") {
        service.create(member.id, {
          symbol: form.get("symbol") ?? "",
          ruleType: (form.get("ruleType") ?? "") as "daily_move",
          threshold: Number(form.get("threshold")),
          direction: (form.get("direction") ?? "") as "both",
          frequency: (form.get("frequency") ?? "") as "once_daily"
        });
      } else {
        const ruleId = form.get("ruleId") ?? "";
        if (action === "pause") service.pause(member.id, ruleId);
        else if (action === "resume") service.resume(member.id, ruleId);
        else if (action === "remove") service.remove(member.id, ruleId);
        else throw new Error("不支持的提醒操作。");
      }
    }
    const noticeAction = action === "add" ? "added" : action === "create" ? "created" : `${action}d`;
    res.writeHead(303, { location: `/settings/${group}?notice=${group}-${noticeAction}` });
    res.end();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    sendJson(res, /无权/u.test(message) ? 403 : 400, { ok: false, error: message });
  }
}

export function handleSettingsRoute(req: IncomingMessage, res: ServerResponse, url: URL, deps: SettingsRouteDeps, nonce: string): boolean {
  const segments = url.pathname.split("/").filter(Boolean);
  if (segments[0] !== "settings") {
    return false;
  }
  const group = segments[1];
  if (segments.length === 3) {
    if (req.method !== "POST") {
      methodNotAllowed(res);
      return true;
    }
    void handlePost(req, res, url, deps);
    return true;
  }
  if (segments.length !== 2 || (group !== "watchlist" && group !== "alerts")) {
    return false;
  }
  if (req.method !== "GET") {
    methodNotAllowed(res);
    return true;
  }
  const member = resolveIdentity(req, deps.db);
  if (!member) {
    sendHtml(res, 401, renderUnauthorizedPage(nonce));
    return true;
  }
  const now = deps.now?.() ?? new Date();
  const notice = url.searchParams.get("notice");
  const body = html`${notice ? html`<div class="bento"><section class="card w2 dt-w4"><span class="pill ok">设置已保存</span></section></div>` : html``}
    <div class="bento" style="margin-top:10px">
      <section class="card w2 dt-w4"><h2>关注列表与提醒</h2><p style="font-size:13px;color:var(--sub)">常用配置直接在这里修改；所有动作只作用于当前账号并写入审计记录。</p></section>
      ${renderWatchlist(member.id, new WatchlistService(deps.db), now)}
      ${renderAlerts(member.id, new AlertRuleService(deps.db), now)}
    </div>`;
  sendHtml(res, 200, renderPage({
    title: "设置",
    nav: "settings",
    member,
    freshness: "最新",
    dataAsOf: null,
    degraded: [],
    bodyHtml: body,
    nonce,
    now
  }));
  return true;
}
