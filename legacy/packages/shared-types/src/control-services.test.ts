import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

import { migrate } from "./database.js";
import {
  AlertRuleService,
  ProposalDraftService,
  StrategyService,
  WatchlistService
} from "./control-services.js";

function dbWithMembers(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  migrate(db);
  const insert = db.prepare(`INSERT INTO members
    (id,email,display_name,risk_tags,stock_tags,show_performance,status,created_at)
    VALUES (?,?,?,?,?,1,'active','2026-08-25T00:00:00.000Z')`);
  insert.run("member_a", "a@example.com", "成员甲", "[]", "[]");
  insert.run("member_b", "b@example.com", "成员乙", "[]", "[]");
  return db;
}

describe("owner-scoped control services", () => {
  it("normalizes watchlist symbols, isolates owners and enforces the active 20-symbol cap", () => {
    const db = dbWithMembers();
    const service = new WatchlistService(db, () => "2026-08-25T01:00:00.000Z");

    expect(service.add("member_a", "nvda").symbol).toBe("NVDA.US");
    expect(service.list("member_b")).toEqual([]);
    for (let index = 0; index < 19; index += 1) {
      service.add("member_a", `T${index}.US`);
    }
    expect(() => service.add("member_a", "AAPL")).toThrow(/20/u);
    expect(service.pause("member_a", "NVDA.US").active).toBe(false);
    expect(service.resume("member_a", "NVDA.US").active).toBe(true);
    expect(() => service.pause("member_b", "NVDA.US")).toThrow(/无权|未找到/u);
  });

  it("validates alert facts and refuses another owner's mutation", () => {
    const db = dbWithMembers();
    const watchlist = new WatchlistService(db);
    watchlist.add("member_a", "NVDA");
    const service = new AlertRuleService(db);

    expect(() => service.create("member_a", {
      symbol: "NVDA",
      ruleType: "daily_move",
      threshold: 0,
      direction: "both",
      frequency: "once_daily"
    })).toThrow(/正数/u);
    const rule = service.create("member_a", {
      symbol: "NVDA",
      ruleType: "daily_move",
      threshold: 5,
      direction: "down",
      frequency: "once_daily"
    });
    expect(rule.symbol).toBe("NVDA.US");
    expect(service.pause("member_a", rule.id).enabled).toBe(false);
    expect(() => service.resume("member_b", rule.id)).toThrow(/无权/u);
    expect(service.remove("member_a", rule.id).removedAt).not.toBeNull();
  });

  it("defaults strategy content to system, preserves append-only judgments and toggles rules", () => {
    const db = dbWithMembers();
    const service = new StrategyService(db);

    const rule = service.createRule("member_a", { ruleText: "单票不超过 5%", enforcement: "hard" });
    const ruleId = String(rule.id);
    expect(service.setRuleEnabled("member_a", ruleId, false).enabled).toBe(false);
    expect(service.setRuleEnabled("member_a", ruleId, true).enabled).toBe(true);

    const card = service.createCard("member_a", { name: "财报后确认", scene: "财报" });
    const thesis = service.createThesis("member_a", { symbol: "NVDA", direction: "bull" });
    const cardId = String(card.id);
    const thesisId = String(thesis.id);
    expect(card.visibility).toBe("system");
    expect(thesis.visibility).toBe("system");
    service.appendThesisJudgment("member_a", thesisId, { note: "第一次判断", source: "manual" });
    service.appendThesisJudgment("member_a", thesisId, { note: "修正判断", source: "correction" });
    expect(db.prepare("SELECT note FROM thesis_history WHERE thesis_id=? ORDER BY rowid").all(thesisId)).toEqual([
      { note: "第一次判断" },
      { note: "修正判断" }
    ]);
    expect(() => service.setCardVisibility("member_b", cardId, "public")).toThrow(/无权/u);

    const replacement = service.supersedeThesis("member_a", thesisId, {
      direction: "neutral",
      targetLow: 180,
      targetHigh: 210
    });
    expect(replacement).toEqual(expect.objectContaining({ ownerId: "member_a", symbol: "NVDA.US", supersedesId: thesisId }));
    expect(db.prepare(`SELECT status FROM theses WHERE id=?`).get(thesisId)).toEqual({ status: "superseded" });
    expect(db.prepare(`SELECT COUNT(*) AS count FROM thesis_history WHERE thesis_id=?`).get(thesisId)).toEqual({ count: 2 });
    expect(() => service.supersedeThesis("member_b", String(replacement.id), { direction: "bear" })).toThrow(/无权/u);
  });

  it("creates only pending equity proposal drafts and blocks an active circuit breaker", () => {
    const db = dbWithMembers();
    const service = new ProposalDraftService(db, () => new Date("2026-08-25T01:00:00.000Z"));
    const proposal = service.create("member_a", {
      symbol: "qqq",
      side: "buy",
      quantity: 2,
      orderType: "limit",
      limitPrice: 600,
      reason: "回踩计划位",
      invalidation: "跌破 580",
      stopLoss: 580
    });
    expect(proposal).toEqual(expect.objectContaining({ ownerId: "member_a", symbol: "QQQ.US", status: "pending" }));
    expect(db.prepare("SELECT COUNT(*) AS count FROM execution_reports").get()).toEqual({ count: 0 });

    db.prepare(`INSERT INTO circuit_breaker_state (owner_id,paused_until,reason,weekly_loss_pct,tripped_at)
      VALUES ('member_b','2026-08-26T00:00:00.000Z','weekly loss',3.2,'2026-08-25T00:00:00.000Z')`).run();
    expect(() => service.create("member_b", {
      symbol: "QQQ",
      side: "buy",
      quantity: 1,
      orderType: "market",
      reason: "不应创建"
    })).toThrow(/熔断/u);
    expect(db.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE category='control'").get()).toEqual({ count: 1 });
  });

  it("checks a single-position cap against that symbol and treats sells as risk-reducing", () => {
    const db = dbWithMembers();
    db.prepare(`INSERT INTO official_paper_snapshots
      (id,fetched_at,reason,net_assets,total_cash,market_value,positions,raw,owner_id)
      VALUES ('snapshot_a','2026-08-25T00:55:00.000Z','manual',100000,45000,55000,?,?, 'member_a')`).run(
      JSON.stringify([
        { symbol: "AAPL.US", quantity: 100, price: 500, currency: "USD" },
        { symbol: "NVDA.US", quantity: 20, price: 100, currency: "USD" }
      ]),
      JSON.stringify({ primaryAsset: { currency: "USD" } })
    );
    new StrategyService(db).createRule("member_a", {
      ruleText: "单票仓位不超过总资产 5%",
      enforcement: "hard"
    });
    const service = new ProposalDraftService(db, () => new Date("2026-08-25T01:00:00.000Z"));

    const buy = service.create("member_a", {
      symbol: "NVDA",
      side: "buy",
      quantity: 10,
      orderType: "limit",
      limitPrice: 100,
      reason: "单票仓位从 2% 增至 3%"
    });
    const sell = service.create("member_a", {
      symbol: "NVDA",
      side: "sell",
      quantity: 10,
      orderType: "limit",
      limitPrice: 100,
      reason: "单票仓位从 2% 降至 1%"
    });

    expect(buy.disciplineReport).toEqual(expect.arrayContaining([
      expect.objectContaining({ pass: true, detail: expect.stringContaining("3.00%") })
    ]));
    expect(sell.disciplineReport).toEqual(expect.arrayContaining([
      expect.objectContaining({ pass: true, detail: expect.stringContaining("1.00%") })
    ]));
    expect(() => service.create("member_a", {
      symbol: "NVDA",
      side: "buy",
      quantity: 40,
      orderType: "limit",
      limitPrice: 100,
      reason: "单票仓位会从 2% 增至 6%"
    })).toThrow(/纪律硬检查未通过/u);
  });
});
