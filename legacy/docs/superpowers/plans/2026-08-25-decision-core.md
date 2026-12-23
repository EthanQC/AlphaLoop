# AlphaLoop Decision Core Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build owner-scoped news relevance evaluations and one structured daily decision brief that powers the Today page, personalized news feed, and Feishu publication.

**Architecture:** Keep shared `news_events` as immutable circle evidence, add owner-scoped evaluation and brief tables, and render every surface from the same structured rows. Deterministic code performs admission/ranking; Agent search remains optional enrichment.

**Tech Stack:** Node.js 24, TypeScript 5.9, node:sqlite, Vitest, server-rendered HTML, existing OpenClaw cron runner.

**Spec:** `docs/superpowers/specs/2026-08-25-daily-decision-assistant-design.md`

## Global Constraints

- `ALLOW_LIVE_EXECUTION=false`; options and shadow execution stay disabled.
- SQLite is the trading and strategy source of truth.
- News facts remain shared; relevance is always keyed by owner.
- The Today surface shows at most three important events and every event has `whyShown`.
- A quiet day is a real persisted brief, not an empty or fabricated long report.
- All timestamps are ISO-8601; displayed times are Beijing time.
- Do not add a frontend framework or third-party runtime dependency.

---

## File Structure

- `packages/shared-types/src/decision.ts` — shared decision types and repositories.
- `packages/shared-types/src/database.ts` — v21 migration only.
- `apps/openclaw-config/scripts/news-relevance.mjs` — deterministic owner relevance evaluator.
- `apps/openclaw-config/scripts/decision-brief.mjs` — assemble/persist per-owner briefs.
- `apps/openclaw-config/scripts/daily-decision.mjs` — scheduled CLI entry point and delivery orchestration.
- `apps/platform-app/src/data/decision.ts` — Today/news read model.
- `apps/platform-app/src/routes/home.ts` — Today surface.
- `apps/platform-app/src/routes/news.ts` and `data/news.ts` — personalized/default evidence view.

### Task 1: v21 decision schema and repositories

**Files:**
- Create: `packages/shared-types/src/decision.ts`
- Modify: `packages/shared-types/src/database.ts`
- Modify: `packages/shared-types/src/index.ts`
- Test: `packages/shared-types/src/database.test.ts`
- Test: `packages/shared-types/src/decision.test.ts`

**Interfaces:**
- Produces: `NewsDecisionEvaluationRepository`, `DecisionBriefRepository`, `DecisionBriefStatus`, `DecisionDirection`.

- [ ] **Step 1: Write the failing migration test**

```ts
it("v21 creates owner-scoped decision tables with idempotent keys", () => {
  const db = new DatabaseSync(":memory:");
  migrate(db);
  expect(getSchemaVersion(db)).toBe(21);
  expect(() => db.prepare(`INSERT INTO news_decision_evaluations
    (event_id, owner_id, relevance_score, materiality_score, direction, confidence,
     affected_symbols, matched_reasons, why_shown, decision_hint, engine_version, evaluated_at)
    VALUES ('evt','member',90,80,'mixed','high','[]','[]','原因','watch','v1','2026-08-25T00:00:00.000Z')`).run()).not.toThrow();
});
```

- [ ] **Step 2: Run `pnpm vitest run packages/shared-types/src/database.test.ts` and verify the schema assertion fails at 20.**
- [ ] **Step 3: Add migration v21 with `news_decision_evaluations`, `decision_briefs`, `decision_brief_items`, FK/UNIQUE/CHECK constraints and owner/date indexes.**
- [ ] **Step 4: Add typed repositories with `upsertEvaluation`, `replaceBrief`, `getLatestForOwner`, and `listBriefItems`; use one `BEGIN IMMEDIATE` transaction for brief replacement.**
- [ ] **Step 5: Run `pnpm vitest run packages/shared-types/src/database.test.ts packages/shared-types/src/decision.test.ts`.**
- [ ] **Step 6: Commit with `feat: add decision brief schema`**

### Task 2: Deterministic relevance engine

**Files:**
- Create: `apps/openclaw-config/scripts/news-relevance.mjs`
- Create: `apps/openclaw-config/scripts/news-relevance.test.ts`
- Create: `apps/openclaw-config/scripts/__fixtures__/news-relevance-samples.json`

**Interfaces:**
- Consumes: news event shape from `news-engine.mjs`, owner holdings, targets, theses, cards and rules.
- Produces: `evaluateNewsForOwner(event, context): NewsDecisionEvaluationInput` and `rankEvaluations(values)`.

- [ ] **Step 1: Add fixture cases for held ticker, watchlist ticker, Fed/government, war/sanctions, systemic institution, index mega-cap, earthquake/flood, local politics and generic social news.**
- [ ] **Step 2: Write failing tests that require direct holdings/targets to score at least 80, systemic exceptions at least 65, and unrelated disaster/social samples below the default admission threshold 60.**
- [ ] **Step 3: Implement separate relevance/materiality/direction calculations. Use deterministic keyword/entity rules and explicit matched reasons; never add score merely because direction is known.**

```js
export const DEFAULT_RELEVANCE_THRESHOLD = 60;
export function shouldShowEvaluation(value) {
  return value.relevanceScore >= DEFAULT_RELEVANCE_THRESHOLD
    && value.materialityScore >= 40
    && value.whyShown.trim().length > 0;
}
```

- [ ] **Step 4: Add stable tie-breaking by relevance, materiality, published time, then event id.**
- [ ] **Step 5: Run `pnpm vitest run apps/openclaw-config/scripts/news-relevance.test.ts`.**
- [ ] **Step 6: Commit with `feat: rank news by owner relevance`**

### Task 3: Persist owner evaluations

**Files:**
- Modify: `apps/openclaw-config/scripts/news-relevance.mjs`
- Test: `apps/openclaw-config/scripts/news-relevance.test.ts`
- Modify: `apps/openclaw-config/scripts/scheduled-report.mjs`
- Test: `apps/openclaw-config/scripts/scheduled-report.test.ts`

**Interfaces:**
- Produces: `evaluateAndPersistNewsForOwners(db, events, { now, engineVersion })`.

- [ ] **Step 1: Write a failing two-owner test proving the same event is admitted for the owner holding NVDA and archived for an owner with no matching exposure.**
- [ ] **Step 2: Load active members and owner context with SQL-scoped targets, latest positions, active theses/cards/rules; exclude migration sentinels.**
- [ ] **Step 3: Persist all evaluations, including low-relevance archive rows, through `NewsDecisionEvaluationRepository.upsertEvaluation`.**
- [ ] **Step 4: Wire persistence immediately after the existing news event upsert in `scheduled-report.mjs`; failure must mark decision generation degraded without erasing shared events.**
- [ ] **Step 5: Run the two focused suites and commit `feat: persist personalized news decisions`.**

### Task 4: Build structured action/watch/quiet briefs

**Files:**
- Create: `apps/openclaw-config/scripts/decision-brief.mjs`
- Create: `apps/openclaw-config/scripts/decision-brief.test.ts`

**Interfaces:**
- Consumes: persisted evaluations, latest snapshot, alerts, circuit breaker, discipline and pending proposals.
- Produces: `buildDecisionBrief(input)` and `persistDecisionBrief(db, brief)`.

- [ ] **Step 1: Write failing tests for `action`, `watch`, and `quiet`, maximum three event items, deterministic rank, source-health disclosure, and no long prose in quiet mode.**
- [ ] **Step 2: Implement status rules: hard/near-hard risk or pending high-risk decision -> action; admitted event/soft risk -> watch; otherwise quiet. Missing all fact sources is degraded failure, never quiet.**
- [ ] **Step 3: Persist one brief per `(owner_id, market_date)` and replace items atomically on rerun.**
- [ ] **Step 4: Run `pnpm vitest run apps/openclaw-config/scripts/decision-brief.test.ts` and commit `feat: build daily decision briefs`.**

### Task 5: Schedule at the correct pre-market slot

**Files:**
- Modify: `apps/openclaw-config/scripts/trading-schedule.mjs`
- Test: `apps/openclaw-config/scripts/trading-schedule.test.ts`
- Modify: `apps/openclaw-config/scripts/openclaw-cron-jobs.mjs`
- Test: `apps/openclaw-config/scripts/openclaw-cron-jobs.test.ts`
- Create: `apps/openclaw-config/scripts/daily-decision.mjs`
- Create: `apps/openclaw-config/scripts/daily-decision.test.ts`
- Modify: `package.json`

**Interfaces:**
- Produces: `isDecisionBriefSlot(date)` and `pnpm decision:daily:run`.

- [ ] **Step 1: Write DST tests: 20:00 Asia/Shanghai is due during US daylight time, 21:00 during standard time, non-trading dates are skipped, and uncovered calendar years fail loud.**
- [ ] **Step 2: Implement `isDecisionBriefSlot` by comparing the actual New York open instant with the candidate instant; accept only a 90-minute lead.**
- [ ] **Step 3: Register candidate cron slots at 20:00 and 21:00 Monday–Friday; the CLI guard makes the non-due slot a cheap idempotent skip. Keep weekly and stock-analysis jobs separate.**
- [ ] **Step 4: Make `daily-decision.mjs` refresh the existing report/news facts, build owner briefs, persist them, and return one JSON envelope with per-owner statuses.**
- [ ] **Step 5: Run focused tests and commit `feat: schedule premarket decision briefs`.**

### Task 6: Today and personalized news surfaces

**Files:**
- Create: `apps/platform-app/src/data/decision.ts`
- Create: `apps/platform-app/src/data/decision.test.ts`
- Modify: `apps/platform-app/src/routes/home.ts`
- Test: `apps/platform-app/src/routes/home.test.ts`
- Modify: `apps/platform-app/src/data/news.ts`
- Modify: `apps/platform-app/src/routes/news.ts`
- Test: `apps/platform-app/src/routes/news.test.ts`

**Interfaces:**
- Produces: `loadTodayDecision(db, ownerId)` and owner-scoped news list/summary queries.

- [ ] **Step 1: Write route tests for the four Today blocks, maximum three events, visible `为什么给我看`, quiet card, and owner isolation.**
- [ ] **Step 2: Replace the home research-first layout with decision-first rendering; keep research as a secondary link.**
- [ ] **Step 3: Join `news_decision_evaluations` by resolved member for the default news feed; add `scope=all` for the evidence archive and stop treating `impact_affected='[]'` as macro by itself.**
- [ ] **Step 4: Preserve exact-source links and pagination; display direction, confidence, affected symbols and reason independently.**
- [ ] **Step 5: Run platform data/route suites and commit `feat: make Today the primary decision surface`.**

### Task 7: Deliver one Feishu decision card

**Files:**
- Create: `packages/shared-types/src/decision-cards.ts`
- Create: `packages/shared-types/src/decision-cards.test.ts`
- Modify: `apps/openclaw-config/scripts/daily-decision.mjs`
- Test: `apps/openclaw-config/scripts/daily-decision.test.ts`
- Modify: `packages/shared-types/src/deep-links.ts`

**Interfaces:**
- Produces: `composeDecisionBriefCard(brief, items, baseUrl)`.

- [ ] **Step 1: Write card tests for action/watch/quiet, a maximum of three important changes, data time, degradation, and `/` Today deep link.**
- [ ] **Step 2: Render one owner-scoped card from persisted rows; no second summary computation and no long report chapters.**
- [ ] **Step 3: Record generated/sent/skipped/failed delivery separately and make retries idempotent per owner/date.**
- [ ] **Step 4: Run focused tests and commit `feat: deliver daily decision cards`.**

### Task 8: Decision-core integration gate

**Files:**
- Modify: `README.md`
- Modify: `apps/openclaw-config/scripts/openclaw-runtime-doctor-core.mjs`
- Test: `apps/openclaw-config/scripts/openclaw-runtime-doctor-core.test.ts`

- [ ] **Step 1: Add doctor checks for v21 schema, installed decision cron, latest decision brief freshness, and failed decision deliveries.**
- [ ] **Step 2: Update README scheduling/product descriptions without deleting historical runbook evidence.**
- [ ] **Step 3: Run `pnpm test`, `pnpm typecheck`, and `pnpm build`.**
- [ ] **Step 4: Commit `test: gate the daily decision pipeline`.**
