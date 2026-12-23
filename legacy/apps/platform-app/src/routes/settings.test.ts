import { DatabaseSync } from "node:sqlite";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ApiTokenRepository, migrate } from "@packages/shared-types";

import { createPlatformServer } from "../server.js";

function csrfFrom(html: string, action: string): string {
  const escaped = action.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = new RegExp(`<form[^>]+action="${escaped}"[\\s\\S]*?name="csrf" value="([^"]+)"`, "u").exec(html);
  if (!match?.[1]) throw new Error(`missing csrf for ${action}`);
  return match[1];
}

describe("web settings controls", () => {
  let db: DatabaseSync;
  let server: ReturnType<typeof createPlatformServer>;
  let baseUrl: string;
  let tokenA: string;
  let tokenB: string;

  beforeEach(async () => {
    db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(db);
    const insert = db.prepare(`INSERT INTO members
      (id,email,display_name,risk_tags,stock_tags,show_performance,status,created_at)
      VALUES (?,?,?,?,?,1,'active','2026-08-25T00:00:00.000Z')`);
    insert.run("member_a", "a@example.com", "成员甲", "[]", "[]");
    insert.run("member_b", "b@example.com", "成员乙", "[]", "[]");
    tokenA = new ApiTokenRepository(db).issue("member_a", "test-a").token;
    tokenB = new ApiTokenRepository(db).issue("member_b", "test-b").token;
    server = createPlatformServer({ db, repoRoot: process.cwd(), now: () => new Date("2026-08-25T01:00:00.000Z") });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  });

  const auth = (token: string) => ({ authorization: `Bearer ${token}` });

  async function post(path: string, fields: Record<string, string>, token = tokenA): Promise<Response> {
    return fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: { ...auth(token), "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields).toString(),
      redirect: "manual"
    });
  }

  it("requires authentication and renders discoverable watchlist/alert forms", async () => {
    expect((await fetch(`${baseUrl}/settings/watchlist`)).status).toBe(401);
    const response = await fetch(`${baseUrl}/settings/watchlist`, { headers: auth(tokenA) });
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain("关注列表与提醒");
    expect(body).toContain('action="/settings/watchlist/add"');
    expect(body).toContain('action="/settings/alerts/create"');
  });

  it("creates, pauses, resumes and removes a watch target with CSRF and PRG", async () => {
    const page = await (await fetch(`${baseUrl}/settings/watchlist`, { headers: auth(tokenA) })).text();
    const addCsrf = csrfFrom(page, "/settings/watchlist/add");
    const added = await post("/settings/watchlist/add", { csrf: addCsrf, symbol: "nvda" });
    expect(added.status).toBe(303);
    expect(added.headers.get("location")).toContain("notice=watchlist-added");

    const updatedPage = await (await fetch(`${baseUrl}/settings/watchlist`, { headers: auth(tokenA) })).text();
    expect(updatedPage).toContain("NVDA.US");
    for (const [action, expectedActive] of [["pause", 0], ["resume", 1]] as const) {
      const html = await (await fetch(`${baseUrl}/settings/watchlist`, { headers: auth(tokenA) })).text();
      const csrf = csrfFrom(html, `/settings/watchlist/${action}`);
      expect((await post(`/settings/watchlist/${action}`, { csrf, symbol: "NVDA.US" })).status).toBe(303);
      expect(db.prepare(`SELECT active FROM stock_analysis_targets WHERE owner_id='member_a' AND symbol='NVDA.US'`).get()).toEqual({ active: expectedActive });
    }
    const removePage = await (await fetch(`${baseUrl}/settings/watchlist`, { headers: auth(tokenA) })).text();
    expect((await post("/settings/watchlist/remove", { csrf: csrfFrom(removePage, "/settings/watchlist/remove"), symbol: "NVDA.US" })).status).toBe(303);
    expect(db.prepare(`SELECT COUNT(*) AS count FROM stock_analysis_targets WHERE owner_id='member_a'`).get()).toEqual({ count: 0 });
  });

  it("rejects bad CSRF, validation errors and cross-owner alert changes", async () => {
    expect((await post("/settings/watchlist/add", { csrf: "bad", symbol: "NVDA" })).status).toBe(403);

    const pageA = await (await fetch(`${baseUrl}/settings/watchlist`, { headers: auth(tokenA) })).text();
    await post("/settings/watchlist/add", { csrf: csrfFrom(pageA, "/settings/watchlist/add"), symbol: "NVDA" });
    const alertPage = await (await fetch(`${baseUrl}/settings/alerts`, { headers: auth(tokenA) })).text();
    const invalid = await post("/settings/alerts/create", {
      csrf: csrfFrom(alertPage, "/settings/alerts/create"), symbol: "NVDA", ruleType: "daily_move",
      threshold: "0", direction: "both", frequency: "once_daily"
    });
    expect(invalid.status).toBe(400);
    await post("/settings/alerts/create", {
      csrf: csrfFrom(alertPage, "/settings/alerts/create"), symbol: "NVDA", ruleType: "daily_move",
      threshold: "5", direction: "both", frequency: "once_daily"
    });

    const pageB = await (await fetch(`${baseUrl}/settings/watchlist`, { headers: auth(tokenB) })).text();
    await post("/settings/watchlist/add", { csrf: csrfFrom(pageB, "/settings/watchlist/add"), symbol: "AAPL" }, tokenB);
    const alertPageB = await (await fetch(`${baseUrl}/settings/alerts`, { headers: auth(tokenB) })).text();
    await post("/settings/alerts/create", {
      csrf: csrfFrom(alertPageB, "/settings/alerts/create"), symbol: "AAPL", ruleType: "daily_move",
      threshold: "5", direction: "both", frequency: "once_daily"
    }, tokenB);
    const ruleId = String((db.prepare(`SELECT id FROM alert_rules WHERE owner_id='member_b'`).get() as { id: string }).id);
    const currentA = await (await fetch(`${baseUrl}/settings/alerts`, { headers: auth(tokenA) })).text();
    expect((await post("/settings/alerts/pause", { csrf: csrfFrom(currentA, "/settings/alerts/pause"), ruleId })).status).toBe(403);
  });
});
