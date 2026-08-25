import { DatabaseSync } from "node:sqlite";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ApiTokenRepository, MemberRepository, createId, migrate, type Member } from "@packages/shared-types";

import { createPlatformServer } from "../server.js";
import { createCsrfToken } from "../csrf.js";
import { SESSION_COOKIE_NAME, createSessionToken, verifySessionToken } from "../session.js";

function memoryDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  migrate(db);
  return db;
}

function makeMember(overrides: Partial<Member> = {}): Member {
  return {
    id: "member_1",
    email: "member1@example.com",
    displayName: "Member One",
    riskTags: [],
    stockTags: [],
    showPerformance: true,
    status: "active",
    createdAt: "2026-07-01T00:00:00.000Z",
    ...overrides
  };
}

function seedDisciplineRule(
  db: DatabaseSync,
  opts: { ownerId: string; ruleText: string; enforcement: "hard" | "proposal_check" | "self"; enabled?: boolean; createdAt?: string }
): string {
  const id = createId("rule");
  db.prepare(`
    INSERT INTO discipline_rules (id, owner_id, rule_text, enforcement, enabled, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    id,
    opts.ownerId,
    opts.ruleText,
    opts.enforcement,
    opts.enabled === false ? 0 : 1,
    opts.createdAt ?? "2026-07-01T00:00:00.000Z"
  );
  return id;
}

function seedProposalWithDisciplineReport(
  db: DatabaseSync,
  opts: { ownerId: string; createdAt: string; report: unknown[]; symbol?: string }
): void {
  db.prepare(`
    INSERT INTO proposals (id, owner_id, symbol, side, quantity, order_type, reason, discipline_report, status, created_at, expires_at)
    VALUES (?, ?, ?, 'buy', 1, 'limit', 'test reason', ?, 'pending', ?, ?)
  `).run(
    createId("proposal"),
    opts.ownerId,
    opts.symbol ?? "NVDA.US",
    JSON.stringify(opts.report),
    opts.createdAt,
    opts.createdAt
  );
}

function seedThesis(
  db: DatabaseSync,
  opts: {
    ownerId: string;
    symbol: string;
    direction?: "bull" | "bear" | "neutral";
    visibility?: "system" | "public";
    createdAt?: string;
    bullPoints?: string[];
    bearPoints?: string[];
    targetLow?: number;
    targetHigh?: number;
    invalidationPrice?: number;
  }
): string {
  const id = createId("thesis");
  db.prepare(`
    INSERT INTO theses
      (id, owner_id, symbol, direction, target_low, target_high, invalidation_price,
       visibility, created_at, updated_at, bull_points, bear_points)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    opts.ownerId,
    opts.symbol,
    opts.direction ?? "bull",
    opts.targetLow ?? null,
    opts.targetHigh ?? null,
    opts.invalidationPrice ?? null,
    opts.visibility ?? "system",
    opts.createdAt ?? "2026-07-01T00:00:00.000Z",
    opts.createdAt ?? "2026-07-01T00:00:00.000Z",
    JSON.stringify(opts.bullPoints ?? []),
    JSON.stringify(opts.bearPoints ?? [])
  );
  return id;
}

function seedThesisHistory(db: DatabaseSync, thesisId: string, note: string, source: string, createdAt: string): void {
  db.prepare(`
    INSERT INTO thesis_history (id, thesis_id, note, source, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(createId("thesis_history"), thesisId, note, source, createdAt);
}

function seedStrategyCard(
  db: DatabaseSync,
  opts: { ownerId: string; name: string; status?: "active" | "paused" | "retired"; visibility?: "system" | "public" }
): string {
  const id = createId("strategy_card");
  db.prepare(`
    INSERT INTO strategy_cards (id, owner_id, name, status, visibility, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, '2026-07-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z')
  `).run(id, opts.ownerId, opts.name, opts.status ?? "active", opts.visibility ?? "system");
  return id;
}

function seedStockFact(db: DatabaseSync, opts: { symbol: string; tradingDay: string; valueNum: number }): void {
  db.prepare(`
    INSERT INTO stock_facts (id, trading_day, symbol, fact_key, value_num, value_text, unit, source, data_time, created_at)
    VALUES (?, ?, ?, 'quote.last', ?, NULL, 'USD', 'test', ?, ?)
  `).run(createId("stock_fact"), opts.tradingDay, opts.symbol, opts.valueNum, opts.tradingDay, opts.tradingDay);
}

describe("strategy route (GET /strategy)", () => {
  let repoRoot: string;
  let db: DatabaseSync;
  let server: ReturnType<typeof createPlatformServer>;
  let baseUrl: string;

  const NOW = () => new Date("2026-07-14T12:00:00.000Z");

  beforeEach(async () => {
    repoRoot = mkdtempSync(join(tmpdir(), "platform-app-strategy-route-"));
    mkdirSync(join(repoRoot, "reports"), { recursive: true });
    db = memoryDb();
    server = createPlatformServer({ db, repoRoot, now: NOW });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(repoRoot, { recursive: true, force: true });
  });

  function seedMemberWithToken(overrides: Partial<Member> = {}): { member: Member; token: string } {
    const member = makeMember(overrides);
    new MemberRepository(db).upsert(member);
    const token = new ApiTokenRepository(db).issue(member.id, "test").token;
    return { member, token };
  }

  function authed(path: string, token: string): Promise<Response> {
    return fetch(`${baseUrl}${path}`, { headers: { authorization: `Bearer ${token}` } });
  }

  it("returns 401 without any identity", async () => {
    const response = await fetch(`${baseUrl}/strategy`);
    expect(response.status).toBe(401);
  });

  it("renders all real (shipped) empty states when the viewer has no rules/cards/theses and nobody else has published anything", async () => {
    const { token } = seedMemberWithToken();
    const response = await authed("/strategy", token);
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain("你还没有登记任何纪律规则。");
    expect(body).toContain("你还没有策略卡。");
    expect(body).toContain("你还没有记过任何个股论点。");
    expect(body).toContain("圈内还没有人公开策略或论点。"); // circle section, DIFFERENT wording
    expect(body).not.toContain("P7 上线"); // no stale placeholder text anywhere
    expect(body).toContain('class="form-grid form-grid-2"');
    expect(body).toContain('<span>策略卡名称</span>');
    expect(body).toContain('<span>目标下限</span>');
  });

  describe("① 我的纪律", () => {
    it("renders enforcement badges mapped correctly for all three enforcement kinds", async () => {
      const { member, token } = seedMemberWithToken();
      seedDisciplineRule(db, { ownerId: member.id, ruleText: "单票仓位不超过20%", enforcement: "hard" });
      seedDisciplineRule(db, { ownerId: member.id, ruleText: "亏损超过5%需复盘", enforcement: "proposal_check" });
      seedDisciplineRule(db, { ownerId: member.id, ruleText: "财报前不加仓", enforcement: "self" });

      const response = await authed("/strategy", token);
      const body = await response.text();

      expect(body).toContain("代码强制");
      expect(body).toContain("提案检查");
      expect(body).toContain("自我约束");
      expect(body).toContain("近30天无相关提案"); // real (no-data) 近30天遵守 stat, not a P7 placeholder
      expect(body).not.toContain("统计 P7 上线");
    });

    it("orders enabled rules before disabled ones (enabled first) and still shows disabled rules to their owner", async () => {
      const { member, token } = seedMemberWithToken();
      seedDisciplineRule(db, {
        ownerId: member.id,
        ruleText: "已停用规则",
        enforcement: "self",
        enabled: false,
        createdAt: "2026-06-01T00:00:00.000Z"
      });
      seedDisciplineRule(db, {
        ownerId: member.id,
        ruleText: "启用中规则",
        enforcement: "hard",
        enabled: true,
        createdAt: "2026-05-01T00:00:00.000Z"
      });

      const response = await authed("/strategy", token);
      const body = await response.text();

      expect(body).toContain("已停用规则"); // disabled rules still shown to their own owner
      const enabledIdx = body.indexOf("启用中规则");
      const disabledIdx = body.indexOf("已停用规则");
      expect(enabledIdx).toBeGreaterThan(-1);
      expect(enabledIdx).toBeLessThan(disabledIdx); // enabled-first ordering
    });

    it("B never sees A's discipline rules on B's own strategy page", async () => {
      const memberA = makeMember({ id: "member_a", email: "a@example.com" });
      new MemberRepository(db).upsert(memberA);
      seedDisciplineRule(db, { ownerId: "member_a", ruleText: "A的专属规则", enforcement: "hard" });

      const { token: tokenB } = seedMemberWithToken({ id: "member_b", email: "b@example.com" });
      const response = await authed("/strategy", tokenB);
      const body = await response.text();
      expect(body).not.toContain("A的专属规则");
    });

    it("近30天遵守 renders a real tally computed from this owner's proposals.discipline_report JSON", async () => {
      const { member, token } = seedMemberWithToken();
      const ruleId = seedDisciplineRule(db, { ownerId: member.id, ruleText: "仓位≤20%", enforcement: "hard" });
      seedProposalWithDisciplineReport(db, {
        ownerId: member.id,
        createdAt: "2026-07-10T00:00:00.000Z",
        report: [{ ruleId, ruleText: "仓位≤20%", enforcement: "hard", pass: true, detail: "ok" }]
      });
      seedProposalWithDisciplineReport(db, {
        ownerId: member.id,
        createdAt: "2026-07-11T00:00:00.000Z",
        report: [{ ruleId, ruleText: "仓位≤20%", enforcement: "hard", pass: false, detail: "违反" }]
      });

      const response = await authed("/strategy", token);
      const body = await response.text();
      expect(body).toContain("近30天 2 次检查，遵守 1 / 违反 1");
    });

    it("近30天遵守 ignores another owner's proposals (isolation)", async () => {
      const memberA = makeMember({ id: "member_a", email: "a@example.com" });
      new MemberRepository(db).upsert(memberA);
      const ruleIdA = seedDisciplineRule(db, { ownerId: "member_a", ruleText: "A的规则", enforcement: "hard" });
      seedProposalWithDisciplineReport(db, {
        ownerId: "member_a",
        createdAt: "2026-07-10T00:00:00.000Z",
        report: [{ ruleId: ruleIdA, ruleText: "A的规则", enforcement: "hard", pass: true, detail: "ok" }]
      });

      const { member: memberB, token: tokenB } = seedMemberWithToken({ id: "member_b", email: "b@example.com" });
      seedDisciplineRule(db, { ownerId: memberB.id, ruleText: "B的规则", enforcement: "hard" });

      const response = await authed("/strategy", tokenB);
      const body = await response.text();
      expect(body).toContain("近30天无相关提案"); // B's own rule has no matching proposals of its own
    });
  });

  describe("② 我的策略卡与论点", () => {
    it("shows the viewer's own thesis regardless of its visibility, with the correct visibility pill and direction label", async () => {
      const { member, token } = seedMemberWithToken();
      seedThesis(db, { ownerId: member.id, symbol: "NVDA.US", direction: "bull", visibility: "system" });

      const response = await authed("/strategy", token);
      const body = await response.text();

      expect(body).toContain("NVDA.US");
      expect(body).toContain("看多");
      expect(body).toContain("系统可用");
    });

    it("shows a public visibility pill for the viewer's own public thesis", async () => {
      const { member, token } = seedMemberWithToken();
      seedThesis(db, { ownerId: member.id, symbol: "TSLA.US", direction: "bear", visibility: "public" });

      const response = await authed("/strategy", token);
      const body = await response.text();

      expect(body).toContain("看空");
      expect(body).toContain("公开");
    });

    it("renders thesis_history as an append-only, oldest-first timeline", async () => {
      const { member, token } = seedMemberWithToken();
      const thesisId = seedThesis(db, { ownerId: member.id, symbol: "AAPL.US" });
      seedThesisHistory(db, thesisId, "第二次判断", "自我批注", "2026-07-05T00:00:00.000Z");
      seedThesisHistory(db, thesisId, "第一次判断", "审批卡采集", "2026-07-01T00:00:00.000Z");

      const response = await authed("/strategy", token);
      const body = await response.text();

      const firstIdx = body.indexOf("第一次判断");
      const secondIdx = body.indexOf("第二次判断");
      expect(firstIdx).toBeGreaterThan(-1);
      expect(secondIdx).toBeGreaterThan(-1);
      expect(firstIdx).toBeLessThan(secondIdx); // oldest first
    });

    it("shows 暂无判断历史 when a thesis has no history rows", async () => {
      const { member, token } = seedMemberWithToken();
      seedThesis(db, { ownerId: member.id, symbol: "QQQ.US" });

      const response = await authed("/strategy", token);
      const body = await response.text();
      expect(body).toContain("暂无判断历史");
    });

    it("renders bull_points/bear_points as a double column (看多依据/看空依据)", async () => {
      const { member, token } = seedMemberWithToken();
      seedThesis(db, {
        ownerId: member.id,
        symbol: "NVDA.US",
        bullPoints: ["算力需求旺盛", "财报超预期"],
        bearPoints: ["估值偏高"]
      });

      const response = await authed("/strategy", token);
      const body = await response.text();

      expect(body).toContain("看多依据");
      expect(body).toContain("看空依据");
      expect(body).toContain("算力需求旺盛");
      expect(body).toContain("财报超预期");
      expect(body).toContain("估值偏高");
    });

    it("renders 暂无依据 for a thesis with no recorded bull/bear points", async () => {
      const { member, token } = seedMemberWithToken();
      seedThesis(db, { ownerId: member.id, symbol: "QQQ.US" });

      const response = await authed("/strategy", token);
      const body = await response.text();
      expect(body).toContain("暂无依据");
    });

    it("judgment timeline annotates each entry with computeThesisOutcome's verdict, using the latest stock_facts price", async () => {
      const { member, token } = seedMemberWithToken();
      const thesisId = seedThesis(db, {
        ownerId: member.id,
        symbol: "NVDA.US",
        direction: "bull",
        targetHigh: 200,
        invalidationPrice: 100
      });
      seedThesisHistory(db, thesisId, "第一次判断", "self", "2026-07-01T00:00:00.000Z");
      seedStockFact(db, { symbol: "NVDA.US", tradingDay: "2026-07-13", valueNum: 180 });

      const response = await authed("/strategy", token);
      const body = await response.text();

      expect(body).toContain("走势偏向目标"); // price 180 closer to target 200 than invalidation 100
      expect(body).toContain("最新价 180");
      expect(body).toContain("样本不足"); // n=1 < 10
    });

    it("strategy cards render name + status badge (活跃/暂停/退役) + visibility pill, before the thesis cards", async () => {
      const { member, token } = seedMemberWithToken();
      seedStrategyCard(db, { ownerId: member.id, name: "动量策略", status: "active", visibility: "system" });
      seedStrategyCard(db, { ownerId: member.id, name: "价值策略", status: "paused", visibility: "public" });
      seedStrategyCard(db, { ownerId: member.id, name: "退役策略", status: "retired" });

      const response = await authed("/strategy", token);
      const body = await response.text();

      expect(body).toContain("动量策略");
      expect(body).toContain("活跃");
      expect(body).toContain("价值策略");
      expect(body).toContain("暂停");
      expect(body).toContain("退役策略");
      expect(body).toContain("退役");

      const cardsIdx = body.indexOf("我的策略卡与论点");
      const cardNameIdx = body.indexOf("动量策略");
      const thesesHeaderIdx = body.indexOf("你还没有记过任何个股论点。");
      expect(cardsIdx).toBeGreaterThan(-1);
      expect(cardNameIdx).toBeGreaterThan(cardsIdx);
      expect(thesesHeaderIdx).toBeGreaterThan(cardNameIdx); // cards render before theses
    });

    it("B never sees A's system-visibility strategy card on B's own strategy page", async () => {
      const memberA = makeMember({ id: "member_a", email: "a@example.com" });
      new MemberRepository(db).upsert(memberA);
      seedStrategyCard(db, { ownerId: "member_a", name: "A的私有策略卡", visibility: "system" });

      const { token: tokenB } = seedMemberWithToken({ id: "member_b", email: "b@example.com" });
      const response = await authed("/strategy", tokenB);
      const body = await response.text();
      expect(body).not.toContain("A的私有策略卡");
    });
  });

  describe("③ 圈子公开区: visibility filtering", () => {
    it("A's 'system' (private) thesis is invisible in B's 圈子公开区", async () => {
      const memberA = makeMember({ id: "member_a", email: "a@example.com", displayName: "甲" });
      new MemberRepository(db).upsert(memberA);
      seedThesis(db, { ownerId: "member_a", symbol: "NVDA.US", visibility: "system", direction: "bear" });

      const { token: tokenB } = seedMemberWithToken({ id: "member_b", email: "b@example.com" });
      const response = await authed("/strategy", tokenB);
      const body = await response.text();

      expect(body).toContain("圈内还没有人公开策略或论点。"); // A's system thesis must not leak into B's circle section
    });

    it("A's 'public' thesis IS visible in B's 圈子公开区, grouped under A's display name linking to /member/<A>", async () => {
      const memberA = makeMember({ id: "member_a", email: "a@example.com", displayName: "甲" });
      new MemberRepository(db).upsert(memberA);
      seedThesis(db, { ownerId: "member_a", symbol: "NVDA.US", visibility: "public", direction: "bull" });

      const { token: tokenB } = seedMemberWithToken({ id: "member_b", email: "b@example.com" });
      const response = await authed("/strategy", tokenB);
      const body = await response.text();

      expect(body).toContain("甲");
      expect(body).toContain('href="/member/member_a"');
      expect(body).toContain("NVDA.US");
    });

    it("the viewer's OWN public thesis does not appear a second time in their own 圈子公开区 (that section is for OTHER members only)", async () => {
      const { member, token } = seedMemberWithToken();
      seedThesis(db, { ownerId: member.id, symbol: "MSFT.US", visibility: "public" });

      const response = await authed("/strategy", token);
      const body = await response.text();
      // Own public thesis shows once (② section) but circle section (③) is empty.
      expect(body).toContain("圈内还没有人公开策略或论点。");
    });

    it("does not show a revoked member's public thesis in the circle section", async () => {
      const memberA = makeMember({ id: "member_a", email: "a@example.com", displayName: "甲", status: "revoked" });
      new MemberRepository(db).upsert(memberA);
      seedThesis(db, { ownerId: "member_a", symbol: "NVDA.US", visibility: "public" });

      const { token: tokenB } = seedMemberWithToken({ id: "member_b", email: "b@example.com" });
      const response = await authed("/strategy", tokenB);
      const body = await response.text();
      expect(body).toContain("圈内还没有人公开策略或论点。");
    });

    it("A's public strategy card IS visible in B's 圈子公开区, grouped under A; A's system-only card is not", async () => {
      const memberA = makeMember({ id: "member_a", email: "a@example.com", displayName: "甲" });
      new MemberRepository(db).upsert(memberA);
      seedStrategyCard(db, { ownerId: "member_a", name: "A的公开策略卡", status: "active", visibility: "public" });
      seedStrategyCard(db, { ownerId: "member_a", name: "A的系统策略卡", visibility: "system" });

      const { token: tokenB } = seedMemberWithToken({ id: "member_b", email: "b@example.com" });
      const response = await authed("/strategy", tokenB);
      const body = await response.text();

      expect(body).toContain("甲");
      expect(body).toContain("A的公开策略卡");
      expect(body).not.toContain("A的系统策略卡");
    });

    it("groups A's public theses AND public strategy cards together under A's name", async () => {
      const memberA = makeMember({ id: "member_a", email: "a@example.com", displayName: "甲" });
      new MemberRepository(db).upsert(memberA);
      seedThesis(db, { ownerId: "member_a", symbol: "NVDA.US", visibility: "public" });
      seedStrategyCard(db, { ownerId: "member_a", name: "A的公开策略卡", visibility: "public" });

      const { token: tokenB } = seedMemberWithToken({ id: "member_b", email: "b@example.com" });
      const response = await authed("/strategy", tokenB);
      const body = await response.text();

      const nameIdx = body.indexOf("甲");
      const cardIdx = body.indexOf("A的公开策略卡");
      const thesisIdx = body.indexOf("NVDA.US");
      expect(nameIdx).toBeGreaterThan(-1);
      expect(cardIdx).toBeGreaterThan(nameIdx);
      expect(thesisIdx).toBeGreaterThan(nameIdx);
    });
  });

  it("carries the CSP nonce and makes no third-party requests", async () => {
    const { token } = seedMemberWithToken();
    const response = await authed("/strategy", token);
    const csp = response.headers.get("content-security-policy") ?? "";
    const nonceMatch = /nonce-([^']+)/u.exec(csp);
    expect(nonceMatch).not.toBeNull();
    const body = await response.text();
    expect(body).toContain(`nonce="${nonceMatch?.[1]}"`);
    expect(body).not.toMatch(/https?:\/\//iu);
  });

  // -------------------------------------------------------------------------
  // 档位随时可调 from a browser (req §1.7/§2.1) - POST /strategy/{theses,cards}/<id>/{promote,demote}
  //
  // Before 2026-07-30 the only tier control a logged-in member could reach was
  // research.ts's 设为公开; /api/theses|cards/:id/{promote,demote} are
  // bearer-ONLY (api-strategy.ts, and the skill manifest says so), so the
  // `alphaloop_session` cookie a browser holds could not change a tier at all.
  // -------------------------------------------------------------------------
  describe("tier controls (档位随时可调)", () => {
    function cookieFor(memberId: string): string {
      const token = createSessionToken(memberId, Date.now() + 60 * 60 * 1000) as string;
      return `${SESSION_COOKIE_NAME}=${token}`;
    }

    function postBoundForm(path: string, cookie: string, action: string, fields: Record<string, string> = {}): Promise<Response> {
      const sessionToken = cookie.split("=").slice(1).join("=");
      const memberId = verifySessionToken(sessionToken, Date.now());
      if (!memberId) throw new Error("test cookie did not verify");
      const csrf = createCsrfToken(memberId, action, Date.now() + 60 * 60_000);
      return fetch(`${baseUrl}${path}`, {
        method: "POST",
        headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ csrf: csrf ?? "", ...fields }).toString(),
        redirect: "manual"
      });
    }

    function postForm(path: string, cookie: string): Promise<Response> {
      const segments = path.split("/").filter(Boolean);
      const group = segments[1];
      const operation = segments[3];
      const action = group === "theses"
        ? `strategy.thesis.${operation === "promote" || operation === "demote" ? "visibility" : operation}`
        : `strategy.card.${operation === "promote" || operation === "demote" ? "visibility" : operation}`;
      return postBoundForm(path, cookie, action);
    }

    function visibilityOfThesis(id: string): string {
      return String(
        (db.prepare(`SELECT visibility FROM theses WHERE id = ?`).get(id) as { visibility: string } | undefined)
          ?.visibility
      );
    }

    function visibilityOfCard(id: string): string {
      return String(
        (
          db.prepare(`SELECT visibility FROM strategy_cards WHERE id = ?`).get(id) as
            | { visibility: string }
            | undefined
        )?.visibility
      );
    }

    it("renders a promote control for a system row and a demote control for a public one", async () => {
      const { member, token } = seedMemberWithToken();
      const systemThesis = seedThesis(db, { ownerId: member.id, symbol: "NVDA.US", visibility: "system" });
      const publicThesis = seedThesis(db, { ownerId: member.id, symbol: "TSM.US", visibility: "public" });
      const systemCard = seedStrategyCard(db, { ownerId: member.id, name: "私有打法", visibility: "system" });
      const publicCard = seedStrategyCard(db, { ownerId: member.id, name: "公开打法", visibility: "public" });

      const body = await (await authed("/strategy", token)).text();

      expect(body).toContain(`action="/strategy/theses/${systemThesis}/promote"`);
      expect(body).toContain(`action="/strategy/theses/${publicThesis}/demote"`);
      expect(body).toContain(`action="/strategy/cards/${systemCard}/promote"`);
      expect(body).toContain(`action="/strategy/cards/${publicCard}/demote"`);
      expect(body).toContain("设为公开");
      expect(body).toContain("降回系统可用");
    });

    it("a browser SESSION COOKIE (not a bearer token) can promote and demote a thesis", async () => {
      const { member } = seedMemberWithToken();
      const thesisId = seedThesis(db, { ownerId: member.id, symbol: "NVDA.US", visibility: "system" });
      const cookie = cookieFor(member.id);

      const promote = await postForm(`/strategy/theses/${thesisId}/promote`, cookie);
      expect(promote.status).toBe(303);
      expect(promote.headers.get("location")).toBe("/strategy?notice=thesis-promoted");
      expect(visibilityOfThesis(thesisId)).toBe("public");

      const demote = await postForm(`/strategy/theses/${thesisId}/demote`, cookie);
      expect(demote.status).toBe(303);
      expect(demote.headers.get("location")).toBe("/strategy?notice=thesis-demoted");
      expect(visibilityOfThesis(thesisId)).toBe("system");
    });

    it("a browser SESSION COOKIE can promote and demote a strategy card", async () => {
      const { member } = seedMemberWithToken();
      const cardId = seedStrategyCard(db, { ownerId: member.id, name: "超跌反弹短线", visibility: "system" });
      const cookie = cookieFor(member.id);

      await postForm(`/strategy/cards/${cardId}/promote`, cookie);
      expect(visibilityOfCard(cardId)).toBe("public");

      const demote = await postForm(`/strategy/cards/${cardId}/demote`, cookie);
      expect(demote.headers.get("location")).toBe("/strategy?notice=card-demoted");
      expect(visibilityOfCard(cardId)).toBe("system");
    });

    it("the demote notice on the page says the already-published content is NOT recalled", async () => {
      const { token } = seedMemberWithToken();
      const body = await (await authed("/strategy?notice=thesis-demoted", token)).text();
      expect(body).toContain("降档已生效");
      expect(body).toContain("不回收");
    });

    it("a demoted thesis disappears from another member's 圈子公开区", async () => {
      const { member } = seedMemberWithToken({ id: "member_owner", email: "owner@example.com", displayName: "甲" });
      const thesisId = seedThesis(db, { ownerId: member.id, symbol: "NVDA.US", visibility: "public" });
      const { token: viewerToken } = seedMemberWithToken({ id: "member_viewer", email: "viewer@example.com" });

      expect(await (await authed("/strategy", viewerToken)).text()).toContain("NVDA.US");

      await postForm(`/strategy/theses/${thesisId}/demote`, cookieFor(member.id));

      const after = await (await authed("/strategy", viewerToken)).text();
      expect(after).toContain("圈内还没有人公开策略或论点。");
      expect(after).not.toContain("NVDA.US");
    });

    it("403s another member's row and changes nothing; 404s an id that does not exist", async () => {
      const { member: owner } = seedMemberWithToken({ id: "member_owner2", email: "owner2@example.com" });
      const thesisId = seedThesis(db, { ownerId: owner.id, symbol: "NVDA.US", visibility: "public" });
      const cardId = seedStrategyCard(db, { ownerId: owner.id, name: "别人的卡", visibility: "public" });
      const { member: attacker } = seedMemberWithToken({ id: "member_attacker", email: "attacker@example.com" });
      const cookie = cookieFor(attacker.id);

      expect((await postForm(`/strategy/theses/${thesisId}/demote`, cookie)).status).toBe(403);
      expect((await postForm(`/strategy/theses/${thesisId}/promote`, cookie)).status).toBe(403);
      expect((await postForm(`/strategy/cards/${cardId}/demote`, cookie)).status).toBe(403);
      expect(visibilityOfThesis(thesisId)).toBe("public");
      expect(visibilityOfCard(cardId)).toBe("public");

      expect((await postForm("/strategy/theses/thesis_nope/demote", cookie)).status).toBe(404);
      expect((await postForm("/strategy/cards/strategy_card_nope/promote", cookie)).status).toBe(404);
    });

    it("401s with no identity at all, and 405s a GET on a write path", async () => {
      const { member } = seedMemberWithToken();
      const thesisId = seedThesis(db, { ownerId: member.id, symbol: "NVDA.US", visibility: "system" });

      const unauth = await fetch(`${baseUrl}/strategy/theses/${thesisId}/promote`, { method: "POST" });
      expect(unauth.status).toBe(401);
      expect(visibilityOfThesis(thesisId)).toBe("system");

      const wrongMethod = await fetch(`${baseUrl}/strategy/theses/${thesisId}/promote`, {
        headers: { cookie: cookieFor(member.id) }
      });
      expect(wrongMethod.status).toBe(405);
    });

    it("keeps the bearer-only rule on /api/theses intact - the cookie still cannot reach it", async () => {
      const { member } = seedMemberWithToken();
      const thesisId = seedThesis(db, { ownerId: member.id, symbol: "NVDA.US", visibility: "system" });

      const viaCookie = await fetch(`${baseUrl}/api/theses/${thesisId}/promote`, {
        method: "POST",
        headers: { cookie: cookieFor(member.id) }
      });
      expect(viaCookie.status).toBe(401);
      expect(visibilityOfThesis(thesisId)).toBe("system");

      // ...while the skill's bearer token still works on the same endpoint.
      const viaBearer = await fetch(`${baseUrl}/api/theses/${thesisId}/promote`, {
        method: "POST",
        headers: { authorization: `Bearer ${new ApiTokenRepository(db).issue(member.id, "skill").token}` }
      });
      expect(viaBearer.status).toBe(200);
      expect(visibilityOfThesis(thesisId)).toBe("public");
    });

    it("writes an audit_log row for both directions", async () => {
      const { member } = seedMemberWithToken();
      const thesisId = seedThesis(db, { ownerId: member.id, symbol: "NVDA.US", visibility: "system" });
      const cookie = cookieFor(member.id);

      await postForm(`/strategy/theses/${thesisId}/promote`, cookie);
      await postForm(`/strategy/theses/${thesisId}/demote`, cookie);

      const rows = db
        .prepare(`SELECT action FROM audit_log WHERE category = 'strategy_memory'`)
        .all() as Array<{ action: string }>;
      expect(rows.map((row) => row.action)).toEqual(expect.arrayContaining(["thesis promote", "thesis demote"]));
    });

    it("creates and manages rules, cards and theses entirely from browser forms", async () => {
      const { member } = seedMemberWithToken();
      const cookie = cookieFor(member.id);

      expect((await postBoundForm("/strategy/rules/create", cookie, "strategy.rule.create", {
        ruleText: "单票不超过 5%", enforcement: "hard"
      })).status).toBe(303);
      const ruleId = String((db.prepare(`SELECT id FROM discipline_rules WHERE owner_id=?`).get(member.id) as { id: string }).id);
      await postBoundForm(`/strategy/rules/${ruleId}/disable`, cookie, "strategy.rule.disable");
      expect(db.prepare(`SELECT enabled FROM discipline_rules WHERE id=?`).get(ruleId)).toEqual({ enabled: 0 });
      await postBoundForm(`/strategy/rules/${ruleId}/enable`, cookie, "strategy.rule.enable");
      expect(db.prepare(`SELECT enabled FROM discipline_rules WHERE id=?`).get(ruleId)).toEqual({ enabled: 1 });

      await postBoundForm("/strategy/cards/create", cookie, "strategy.card.create", { name: "财报后确认", scene: "财报" });
      const card = db.prepare(`SELECT id,visibility FROM strategy_cards WHERE owner_id=?`).get(member.id) as { id: string; visibility: string };
      expect(card.visibility).toBe("system");
      await postBoundForm(`/strategy/cards/${card.id}/status`, cookie, "strategy.card.status", { status: "paused" });
      expect(db.prepare(`SELECT status FROM strategy_cards WHERE id=?`).get(card.id)).toEqual({ status: "paused" });

      await postBoundForm("/strategy/theses/create", cookie, "strategy.thesis.create", {
        symbol: "nvda", direction: "bull", targetLow: "190", targetHigh: "220", invalidationPrice: "170"
      });
      const thesis = db.prepare(`SELECT id,symbol,visibility FROM theses WHERE owner_id=?`).get(member.id) as { id: string; symbol: string; visibility: string };
      expect(thesis).toEqual(expect.objectContaining({ symbol: "NVDA.US", visibility: "system" }));
      await postBoundForm(`/strategy/theses/${thesis.id}/judgment`, cookie, "strategy.thesis.judgment", { note: "等待指引确认", source: "web" });
      expect(db.prepare(`SELECT note FROM thesis_history WHERE thesis_id=?`).get(thesis.id)).toEqual({ note: "等待指引确认" });
    });

    it("rejects a browser strategy write with a missing or wrong CSRF token", async () => {
      const { member } = seedMemberWithToken();
      const response = await fetch(`${baseUrl}/strategy/rules/create`, {
        method: "POST",
        headers: { cookie: cookieFor(member.id), "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ csrf: "wrong", ruleText: "不应创建", enforcement: "hard" }).toString()
      });
      expect(response.status).toBe(403);
      expect(db.prepare(`SELECT COUNT(*) AS count FROM discipline_rules WHERE owner_id=?`).get(member.id)).toEqual({ count: 0 });
    });
  });
});
