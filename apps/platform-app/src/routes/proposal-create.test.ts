import { DatabaseSync } from "node:sqlite";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ApiTokenRepository, MemberRepository, createId, migrate, type CardTransport, type Member } from "@packages/shared-types";

import { createPlatformServer } from "../server.js";

describe("browser proposal drafts", () => {
  let db: DatabaseSync;
  let server: ReturnType<typeof createPlatformServer>;
  let baseUrl: string;
  let token: string;
  let sends: unknown[];

  beforeEach(async () => {
    db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(db);
    const member: Member = {
      id: "member_a",
      email: "a@example.com",
      feishuOpenId: "ou_member_a",
      displayName: "成员甲",
      riskTags: [],
      stockTags: [],
      showPerformance: true,
      status: "active",
      createdAt: "2026-08-25T00:00:00.000Z"
    };
    new MemberRepository(db).upsert(member);
    token = new ApiTokenRepository(db).issue(member.id, "proposal-test").token;
    sends = [];
    const transport: CardTransport = {
      async sendCard(target, card) {
        sends.push({ target, card });
        return { ok: true, messageId: "om_proposal" };
      },
      async updateCard() { return { ok: true }; }
    };
    server = createPlatformServer({
      db,
      repoRoot: process.cwd(),
      now: () => new Date("2026-08-25T01:00:00.000Z"),
      cardTransport: transport
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  });

  function auth(): Record<string, string> {
    return { authorization: `Bearer ${token}` };
  }

  async function formToken(): Promise<string> {
    const html = await (await fetch(`${baseUrl}/paper`, { headers: auth() })).text();
    const match = /action="\/proposal\/create"[\s\S]*?name="csrf" value="([^"]+)"/u.exec(html);
    if (!match?.[1]) throw new Error("proposal csrf not rendered");
    return match[1];
  }

  async function submit(fields: Record<string, string>): Promise<Response> {
    return fetch(`${baseUrl}/proposal/create`, {
      method: "POST",
      headers: { ...auth(), "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf: await formToken(), ...fields }).toString(),
      redirect: "manual"
    });
  }

  function seedUsdSnapshot(): void {
    db.prepare(`INSERT INTO official_paper_snapshots
      (id,fetched_at,reason,net_assets,total_cash,market_value,positions,raw,owner_id)
      VALUES (?,'2026-08-25T00:55:00.000Z','manual',10000,9000,1000,?,?, 'member_a')`).run(
      createId("snapshot"),
      JSON.stringify([{ symbol: "AAPL.US", quantity: 10, price: 100, currency: "USD" }]),
      JSON.stringify({ primaryAsset: { currency: "USD" } })
    );
  }

  it("creates only a pending proposal, shows budget, sends one owner card and never calls a broker", async () => {
    seedUsdSnapshot();
    const response = await submit({
      symbol: "qqq", side: "buy", quantity: "2", orderType: "limit", limitPrice: "500",
      reason: "回踩计划位", invalidation: "跌破 480", stopLoss: "480"
    });
    expect(response.status).toBe(303);
    const row = db.prepare(`SELECT id,status,budget_impact,ticket_id FROM proposals WHERE owner_id='member_a'`).get() as Record<string, unknown>;
    expect(row).toEqual(expect.objectContaining({ status: "pending", budget_impact: 10, ticket_id: null }));
    expect(sends).toHaveLength(1);
    expect(db.prepare(`SELECT COUNT(*) AS count FROM execution_reports`).get()).toEqual({ count: 0 });

    const detail = await (await fetch(`${baseUrl}/proposal/${String(row.id)}`, { headers: auth() })).text();
    expect(detail).toContain("预算影响：10.0%");
  });

  it("blocks circuit-breaker and hard-discipline violations before writing a row", async () => {
    db.prepare(`INSERT INTO circuit_breaker_state (owner_id,paused_until,reason,weekly_loss_pct,tripped_at)
      VALUES ('member_a','2026-08-26T00:00:00.000Z','weekly loss',3.2,'2026-08-25T00:00:00.000Z')`).run();
    const blocked = await submit({ symbol: "QQQ", side: "buy", quantity: "1", orderType: "market", reason: "blocked" });
    expect(blocked.status).toBe(400);
    expect(db.prepare(`SELECT COUNT(*) AS count FROM proposals`).get()).toEqual({ count: 0 });

    db.prepare(`DELETE FROM circuit_breaker_state WHERE owner_id='member_a'`).run();
    seedUsdSnapshot();
    db.prepare(`INSERT INTO discipline_rules (id,owner_id,rule_text,enforcement,linked_strategy,enabled,created_at,disabled_at)
      VALUES ('rule_cap','member_a','仓位 ≤ 15%','hard',NULL,1,'2026-08-25T00:00:00.000Z',NULL)`).run();
    const hard = await submit({ symbol: "QQQ", side: "buy", quantity: "2", orderType: "limit", limitPrice: "500", reason: "too large" });
    expect(hard.status).toBe(400);
    expect(await hard.text()).toContain("纪律硬检查未通过");
    expect(db.prepare(`SELECT COUNT(*) AS count FROM proposals`).get()).toEqual({ count: 0 });
  });

  it("rejects missing CSRF without creating or sending anything", async () => {
    const response = await fetch(`${baseUrl}/proposal/create`, {
      method: "POST",
      headers: { ...auth(), "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf: "bad", symbol: "QQQ", side: "buy", quantity: "1", orderType: "market", reason: "x" }).toString()
    });
    expect(response.status).toBe(403);
    expect(db.prepare(`SELECT COUNT(*) AS count FROM proposals`).get()).toEqual({ count: 0 });
    expect(sends).toHaveLength(0);
  });
});
