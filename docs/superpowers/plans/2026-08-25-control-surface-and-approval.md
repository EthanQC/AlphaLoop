# AlphaLoop Control Surface And Approval Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make common configuration visible and writable on the web while keeping one deterministic, owner-scoped simulated-trading approval path.

**Architecture:** Put owner validation and mutations in shared domain services, then call them from SSR browser routes, bearer APIs, CLI, and Trading Copilot. Browser writes use session-bound CSRF; Feishu approval verifies the signed callback and calls broker-executor only after atomic approval.

**Tech Stack:** Node.js 24, TypeScript, node:sqlite, server-rendered forms, Feishu card callbacks, existing broker-executor HTTP contract.

**Spec:** `docs/superpowers/specs/2026-08-25-daily-decision-assistant-design.md`

**Execution order:** Run after `2026-08-25-decision-core.md`; it consumes the v21 schema and Today/navigation changes but remains independently testable.

## Global Constraints

- Browser and bot operations always bind owner to the resolved member.
- Real-money, option and shadow execution stay disabled in compiled code.
- Proposal creation never submits an order; only owner approval can dispatch to broker-executor.
- All writes are audited; repeats are idempotent or refused before state change.
- No plaintext credentials or approval tokens in logs, reports or memory.

---

## File Structure

- `packages/shared-types/src/control-services.ts` — watchlist/alert/strategy/proposal mutations.
- `apps/platform-app/src/csrf.ts` — session-bound CSRF generation/verification.
- `apps/platform-app/src/routes/settings.ts` — watchlist and alert forms/actions.
- `apps/platform-app/src/routes/strategy.ts` — full rule/card/thesis forms/actions.
- `apps/platform-app/src/data/broker-executor-client.ts` — approved-proposal dispatcher.
- `apps/platform-app/src/routes/feishu-callback.ts` — authoritative decision + dispatch adapter.

### Task 1: Shared owner-scoped control services

**Files:**
- Create: `packages/shared-types/src/control-services.ts`
- Create: `packages/shared-types/src/control-services.test.ts`
- Modify: `packages/shared-types/src/index.ts`

**Interfaces:**
- Produces: `WatchlistService`, `AlertRuleService`, `StrategyService`, `ProposalDraftService`.

- [ ] **Step 1: Write failing tests for owner isolation, symbol normalization, 20-symbol cap, alert validation, strategy default visibility=`system`, append-only judgments, rule enable/disable and proposal draft guards.**
- [ ] **Step 2: Move/reuse SQL semantics from current MJS stores without changing table contracts; service methods take `actorId` and never accept a separate untrusted owner.**
- [ ] **Step 3: Write one audit row in the same transaction as every mutation.**
- [ ] **Step 4: Run the focused suite and commit `refactor: centralize owner control services`.**

### Task 2: Session-bound CSRF

**Files:**
- Create: `apps/platform-app/src/csrf.ts`
- Create: `apps/platform-app/src/csrf.test.ts`
- Modify: `apps/platform-app/src/session.ts`

**Interfaces:**
- Produces: `createCsrfToken(memberId, action, expiresAt)` and `verifyCsrfToken(token, memberId, action, now)`.

- [ ] **Step 1: Write failing tests for valid token, wrong member/action, expiry, tamper, and missing session secret.**
- [ ] **Step 2: Implement HMAC-SHA256 tokens with constant-time comparison using the existing session secret; token payload contains member, action and expiry only.**
- [ ] **Step 3: Run tests and commit `feat: protect browser writes with csrf`.**

### Task 3: Watchlist and alert settings page

**Files:**
- Create: `apps/platform-app/src/routes/settings.ts`
- Create: `apps/platform-app/src/routes/settings.test.ts`
- Modify: `apps/platform-app/src/server.ts`
- Modify: `apps/platform-app/src/render/layout.ts`

**Interfaces:**
- Consumes: `WatchlistService`, `AlertRuleService`, CSRF helpers.
- Produces: GET/POST routes under `/settings/watchlist` and `/settings/alerts`.

- [ ] **Step 1: Write HTTP tests for authenticated GET, anonymous 401, valid create/pause/resume/remove, wrong CSRF 403, owner isolation, validation error and PRG 303.**
- [ ] **Step 2: Render visible forms and current rows with concise examples; never require a CLI command to discover an action.**
- [ ] **Step 3: Route every POST through shared services and return a page notice after redirect.**
- [ ] **Step 4: Run route/cache-header tests and commit `feat: manage watchlists and alerts on web`.**

### Task 4: Full strategy controls

**Files:**
- Modify: `apps/platform-app/src/routes/strategy.ts`
- Test: `apps/platform-app/src/routes/strategy.test.ts`
- Modify: `apps/platform-app/src/routes/api-strategy.ts`
- Test: `apps/platform-app/src/routes/api-strategy.test.ts`

- [ ] **Step 1: Write tests for browser creation of a rule, strategy card and thesis; enable/disable, status and visibility changes; append judgment; owner/CSRF negatives.**
- [ ] **Step 2: Add SSR forms above each strategy section and contextual controls on each row; default every new card/thesis to system visibility.**
- [ ] **Step 3: Route browser and bearer writes through `StrategyService`; remove duplicate validation that can drift.**
- [ ] **Step 4: Run focused tests and commit `feat: manage strategies directly on web`.**

### Task 5: Browser proposal drafts

**Files:**
- Create: `apps/platform-app/src/routes/proposal-create.ts`
- Create: `apps/platform-app/src/routes/proposal-create.test.ts`
- Modify: `apps/platform-app/src/server.ts`
- Modify: `apps/platform-app/src/routes/paper.ts`

- [ ] **Step 1: Write tests proving POST creates only a pending proposal/card, hard discipline and circuit breaker block it, budget is shown, and no broker HTTP request occurs.**
- [ ] **Step 2: Render a proposal-draft form from the member's paper page with symbol, side, quantity, limit, reason, invalidation and stop-loss.**
- [ ] **Step 3: Use `ProposalDraftService`, deliver the owner card, audit the result, and redirect to `/proposal/<id>`.**
- [ ] **Step 4: Run focused tests and commit `feat: create paper proposals from web`.**

### Task 6: Shared broker-executor dispatcher

**Files:**
- Create: `apps/platform-app/src/data/broker-executor-client.ts`
- Create: `apps/platform-app/src/data/broker-executor-client.test.ts`
- Modify: `apps/openclaw-config/scripts/proposals.mjs`
- Test: `apps/openclaw-config/scripts/proposals.test.ts`

**Interfaces:**
- Produces: `dispatchApprovedProposal(proposal, { fetchImpl, baseUrl, sharedSecret })`.

- [ ] **Step 1: Write contract tests for secret header, proposal id, non-2xx, network failure and redacted error text.**
- [ ] **Step 2: Implement the same `/v1/tickets` contract the current CLI uses; missing secret fails closed before fetch.**
- [ ] **Step 3: Make the CLI adapter share equivalent contract fixtures so browser callback and CLI cannot drift.**
- [ ] **Step 4: Run dispatcher/CLI/executor contract suites and commit `refactor: share approved proposal dispatch contract`.**

### Task 7: Complete deterministic Feishu approval

**Files:**
- Modify: `apps/platform-app/src/routes/feishu-callback.ts`
- Test: `apps/platform-app/src/routes/feishu-callback.test.ts`
- Modify: `apps/platform-app/src/server.ts`

- [ ] **Step 1: Extend tests so approve/approve-half consume once then dispatch exactly once; reject never dispatches; dispatch failure leaves approved for resubmit; replay never dispatches again.**
- [ ] **Step 2: Inject the dispatcher into route dependencies and call it only after owner/signature/expiry/token checks and atomic consume.**
- [ ] **Step 3: Return success with a warning when executor is unreachable, persist the warning audit, and keep the card's decision immutable.**
- [ ] **Step 4: Keep encrypted payloads fail-closed unless official decryption is implemented and tested; document the production console setting.**
- [ ] **Step 5: Run callback and broker-executor suites and commit `feat: execute approved paper callbacks deterministically`.**

### Task 8: Configuration and doctor gates

**Files:**
- Modify: `.env.local.example`
- Modify: `docs/superpowers/specs/secrets-inventory.md`
- Modify: `apps/openclaw-config/scripts/openclaw-runtime-doctor-core.mjs`
- Test: `apps/openclaw-config/scripts/openclaw-runtime-doctor-core.test.ts`
- Modify: `apps/openclaw-config/agents/control.md`

- [ ] **Step 1: Add non-secret configuration names for callback signing and broker dispatch; never include values.**
- [ ] **Step 2: Make doctor error when the approval callback key is absent on a deployed host and verify the public callback endpoint health without sending an action.**
- [ ] **Step 3: Update Trading Copilot routes to two visibility tiers and remove LLM approval-command inference.**
- [ ] **Step 4: Run doctor/persona/route tests and commit `docs: align control and approval boundaries`.**

### Task 9: Control-surface integration gate

- [ ] **Step 1: Run `pnpm test`, `pnpm typecheck`, and `pnpm build`.**
- [ ] **Step 2: Start a disposable platform instance with a seeded DB and use browser E2E to create/pause/resume a watch target, alert, rule, card and thesis, then create a proposal draft without broker execution.**
- [ ] **Step 3: Record screenshots/receipts under a gitignored runtime acceptance directory.**
- [ ] **Step 4: Commit any test-only wiring as `test: cover web control workflows`.**
