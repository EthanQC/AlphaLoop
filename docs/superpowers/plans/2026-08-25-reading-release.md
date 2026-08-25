# AlphaLoop Reading, Consistency And Release Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Finish the product realignment by making reports readable, simplifying strategy/research semantics, correcting trading labels/currency, and deploying the exact release with production evidence.

**Architecture:** Keep existing SSR routes and durable data, replace inconsistent presentation with shared tokens/components, and treat deployment/production acceptance as separate gates. Documentation is corrected to the implemented two-tier, Today-first product.

**Tech Stack:** TypeScript SSR, CSS tokens, Vitest, Playwright/browser acceptance, Git/GitHub CI, Mac mini launchd/OpenClaw deployment.

**Spec:** `docs/superpowers/specs/2026-08-25-daily-decision-assistant-design.md`

**Execution order:** Run after `2026-08-25-decision-core.md` and `2026-08-25-control-surface-and-approval.md`; this plan owns final consistency, release and production acceptance.

## Global Constraints

- Do not delete historical reports, strategy history or production-generated artifacts.
- Public/shared content never includes owner-private holdings, proposals or strategy rows.
- Currency and broker status come from facts, never hardcoded display assumptions.
- Local test, CI, deploy, production readback, Feishu and paper-broker evidence are reported separately.
- A release SHA change requires deployment steps 0–8 from step 0 and doctor `ok: true`.

---

### Task 1: Shared readable typography and report structure

**Files:**
- Modify: `apps/platform-app/src/render/tokens.ts`
- Test: `apps/platform-app/src/render/tokens.test.ts`
- Modify: `apps/platform-app/src/routes/reports.ts`
- Test: `apps/platform-app/src/routes/reports.test.ts`
- Modify: `apps/platform-app/src/reports/markdown.ts`
- Test: `apps/platform-app/src/reports/markdown.test.ts`

- [ ] **Step 1: Write tests for body >=15px, h3 >=17px, h2 >=20px, h1 >=26px and no mobile override below 15px.**
- [ ] **Step 2: Define shared report typography tokens/classes and remove critical inline 13/13.5/14px report-body values.**
- [ ] **Step 3: Render the decision summary first and evidence sections in `<details>` blocks; keep source links accessible without JavaScript.**
- [ ] **Step 4: Use the daily/weekly conclusion parser for daily/weekly summaries and the stock parser only for stock reports.**
- [ ] **Step 5: Run report/token suites and commit `feat: make decision reports readable`.**

### Task 2: Research preflight and decision-first reading

**Files:**
- Modify: `apps/platform-app/src/routes/api-research.ts`
- Test: `apps/platform-app/src/routes/api-research.test.ts`
- Modify: `apps/platform-app/src/routes/research.ts`
- Test: `apps/platform-app/src/routes/research.test.ts`
- Modify: `apps/platform-app/src/research/worker.ts`
- Test: `apps/platform-app/src/research/worker.test.ts`

- [ ] **Step 1: Add failing tests showing operation requests are redirected before task creation/quota reservation.**
- [ ] **Step 2: Add deterministic intent preflight for configuration, approval and order verbs; return links to the relevant web control page.**
- [ ] **Step 3: Reorder completed research to conclusion, personal conflicts and action meaning before data/evidence/process; preserve honest degradation.**
- [ ] **Step 4: Keep research private by default and require an explicit owner action to publish or save as thesis.**
- [ ] **Step 5: Run research suites and commit `feat: make research decision-first`.**

### Task 3: v22 two-tier strategy and supersession

**Files:**
- Modify: `packages/shared-types/src/database.ts`
- Test: `packages/shared-types/src/database.test.ts`
- Modify: `apps/platform-app/src/data/strategy-write.ts`
- Test: `apps/platform-app/src/data/strategy-write-parity.test.ts`
- Modify: `apps/openclaw-config/scripts/strategy-store.mjs`
- Test: `apps/openclaw-config/scripts/strategy-store.test.ts`
- Modify: `apps/platform-app/skill/SKILL.md`

- [ ] **Step 1: Add a v22 migration test for nullable `theses.supersedes_id` with same-owner validation at service level; assert upgrade from v21 preserves every thesis and decision row.**
- [ ] **Step 2: Add a `supersedeThesis` service that creates the replacement, links it, and withdraws the old row atomically while preserving judgments.**
- [ ] **Step 3: Remove stale three-tier/default-circle copy from all user-facing docs and routes; default remains `system`.**
- [ ] **Step 4: Run strategy parity/search tests and commit `feat: formalize two-tier strategy history`.**

### Task 4: Correct proposal states and currency

**Files:**
- Modify: `apps/platform-app/src/routes/paper.ts`
- Test: `apps/platform-app/src/routes/paper.test.ts`
- Modify: `apps/platform-app/src/routes/proposal.ts`
- Test: `apps/platform-app/src/routes/proposal.test.ts`
- Modify: `apps/openclaw-config/scripts/official-paper-monitor.mjs`
- Test: `apps/openclaw-config/scripts/official-paper-monitor.test.ts`
- Modify: `apps/openclaw-config/scripts/reconcile-official-paper-orders.mjs`
- Test: `apps/openclaw-config/scripts/reconcile-official-paper-orders.test.ts`
- Modify: `apps/broker-executor/src/risk.ts`
- Test: `apps/broker-executor/src/risk.test.ts`

- [ ] **Step 1: Write tests that `executed` renders “已提交券商/已执行”, while broker filled/partial/cancelled/expired states render their real labels.**
- [ ] **Step 2: Derive currency from snapshot/account facts and fail to “币种未知” rather than default USD/HKD.**
- [ ] **Step 3: When multiple members resolve to the same broker account, aggregate current exposure and weekly-loss facts by account before enforcing the 10% budget and 3% breaker; never grant each owner a separate allowance against one account.**
- [ ] **Step 4: Ensure reconciliation updates the lifecycle/read model without rewriting the owner's immutable approval decision.**
- [ ] **Step 5: Run paper/proposal/reconcile/risk suites and commit `fix: render and enforce broker facts honestly`.**

### Task 5: De-emphasize social surfaces without deleting isolation

**Files:**
- Modify: `apps/platform-app/src/routes/home.ts`
- Test: `apps/platform-app/src/routes/home.test.ts`
- Modify: `apps/platform-app/src/routes/member-card.ts`
- Test: `apps/platform-app/src/routes/member-card.test.ts`
- Modify: `apps/platform-app/src/routes/paper.ts`
- Test: `apps/platform-app/src/routes/paper.test.ts`

- [ ] **Step 1: Assert the Today page has no primary comparison/member-card CTA.**
- [ ] **Step 2: Keep direct member-card and paper comparison URLs working with current owner/public guards.**
- [ ] **Step 3: Remove claims that unavailable public monthly reports or local-private visibility already exist.**
- [ ] **Step 4: Run route privacy suites and commit `refactor: keep social features secondary`.**

### Task 6: Public/tunnel and product consistency doctor

**Files:**
- Modify: `apps/openclaw-config/scripts/openclaw-runtime-doctor-core.mjs`
- Test: `apps/openclaw-config/scripts/openclaw-runtime-doctor-core.test.ts`
- Modify: `README.md`
- Modify: `docs/superpowers/specs/2026-07-12-detailed-requirements.md`

- [ ] **Step 1: Add doctor checks for cloudflared system service, public `/health`, decision schema/job/brief freshness and callback configuration; secrets are reported only as configured/unconfigured.**
- [ ] **Step 2: Update the old r2 specification with a superseded banner linking the approved 2026-08-25 design; do not silently rewrite its historical decisions.**
- [ ] **Step 3: Update README and platform skill copy to state two visibility tiers, SQLite truth, memoryd write-only mirror, product scope, commands and schedule.**
- [ ] **Step 4: Run doctor/docs contract suites and commit `docs: align runtime with decision assistant`.**

### Task 7: Automated and visual quality gates

- [ ] **Step 1: Run focused suites after each task, then `pnpm test`, `pnpm typecheck`, `pnpm build`, and `git diff --check`.**
- [ ] **Step 2: Run code review across data integrity, security, money path, privacy, accessibility, source quality and deployment seams; fix every P1/P2 before release.**
- [ ] **Step 3: Start a disposable app with seeded action/watch/quiet data and capture desktop/mobile, light/dark screenshots for Today, news, settings, strategy, report and proposal.**
- [ ] **Step 4: Verify with browser automation that common writes work without CLI and no page makes external browser requests.**
- [ ] **Step 5: Commit acceptance tests/screenshots only when they belong in existing test fixtures; keep runtime captures gitignored.**

### Task 8: Release identity and CI

- [ ] **Step 1: Confirm only intended files changed and the walkthrough ZIP remains untracked.**
- [ ] **Step 2: Commit remaining implementation, push exact `main` SHA to `origin/main`, and wait for GitHub CI success.**
- [ ] **Step 3: Record local/origin SHA, test counts, build/typecheck status and artifact/config diffs.**

### Task 9: Mac mini deployment

- [ ] **Step 1: Read-only verify mini HEAD, working tree, production DB backup/integrity, ledger and doctor. Preserve generated report artifacts.**
- [ ] **Step 2: Run the full authorized deployment from step 0 with `DEPLOY_ACK_GATEWAY_RESTART=yes zsh apps/openclaw-config/scripts/deploy.sh`; do not use `DEPLOY_FROM_STEP`.**
- [ ] **Step 3: Require steps 0–8 all exit 0 and `pnpm openclaw:runtime:doctor` returns `ok: true` at the release SHA.**
- [ ] **Step 4: Verify paper account + official-paper enabled, live/option/shadow disabled, and no automatic proposal approval.**

### Task 10: Independent production acceptance

- [ ] **Step 1: Re-read deployed HEAD, ledger, doctor, system services, OpenClaw cron jobs, public `/health`, anonymous 401 and authenticated Today/news pages.**
- [ ] **Step 2: Verify migrated production rows and generate one dry-run/controlled decision brief without deleting or rewriting historical news.**
- [ ] **Step 3: Verify a Feishu decision card delivery and callback handshake; never synthesize an owner approval click in production.**
- [ ] **Step 4: Validate approve/reject/expiry in automated disposable tests. Report any remaining owner-click or five-trading-day real-use acceptance as a human/time gate, not as software failure or completed evidence.**
- [ ] **Step 5: If cold-start is safe within the maintenance window, reboot and verify no GUI login plus ports 18789/18792/4312/4314/8766 and RSSHub `/healthz`; otherwise retain the previous cold-start receipt and explicitly mark the new release's cold-start test pending.**
