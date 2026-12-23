import { createHash, randomBytes, randomInt, scryptSync, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type {
  EquityAssetClass,
  ExecutionResultStatus,
  ExecutionReport,
  JsonValue,
  Member,
  MonthlyReview,
  MonthlyReviewResult,
  MonthlyReviewStatus,
  OfficialPaperOrderLifecycle,
  OfficialPaperOrderLifecycleStage,
  OrderSide,
  Proposal,
  ProposalConfidence,
  ProposalStatus,
  ResearchConfidence,
  ResearchResult,
  ResearchTask,
  ResearchTaskStatus
} from "./domain.js";
import { createId, nowIso } from "./domain.js";

function toJson(value: unknown): string {
  return JSON.stringify(value ?? null);
}

function fromJson<T>(value: string | null): T {
  return value ? (JSON.parse(value) as T) : (null as T);
}

export function openTradingDatabase(filePath: string): DatabaseSync {
  mkdirSync(dirname(filePath), { recursive: true });

  const db = new DatabaseSync(filePath);
  // FIX 4 (mini-deployment finding): the sqlite file inherits the process
  // umask (typically 644, world-readable) while .env.local is 600 - this db
  // holds member emails/feishu ids and the full order history, so tighten it
  // to owner-only right after open. Wrapped: a chmod failure on an exotic
  // filesystem (or a special path like ':memory:') must not break opening
  // the database - the file simply keeps its default mode there.
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // Non-fatal by design; see comment above.
  }
  db.exec("PRAGMA busy_timeout = 5000;");
  try {
    db.exec("PRAGMA journal_mode = WAL;");
  } catch (error) {
    const message = (error as Error).message.toLowerCase();
    if (!message.includes("database is locked")) {
      throw error;
    }
  }
  db.exec("PRAGMA foreign_keys = ON;");
  migrate(db);
  return db;
}

// FIX 2 (2026-07 adversarial audit, symbol-format mismatch): TS mirror of
// apps/openclaw-config/scripts/report-data.mjs's normalizeSymbol (the
// codebase-wide symbol convention - see that file). Snapshots store
// Longbridge-suffixed symbols ('AAPL.US') while CLI input may be bare
// ('AAPL'); comparing symbols without applying this on BOTH sides makes a
// legitimate held position invisible ('AAPL' !== 'AAPL.US'). Keep the two
// implementations in sync if the convention ever changes.
export function normalizeSymbol(value: unknown): string {
  const symbol = String(value ?? "").trim().toUpperCase();
  if (!symbol) {
    return "";
  }
  if (/^[A-Z0-9.-]+\.[A-Z]{2,4}$/u.test(symbol) || symbol.startsWith(".")) {
    return symbol;
  }
  if (/^[A-Z]{1,6}$/u.test(symbol)) {
    return `${symbol}.US`;
  }
  return symbol;
}

export const SCHEMA_VERSION = 22;

export function getSchemaVersion(db: DatabaseSync): number {
  const row = db.prepare("PRAGMA user_version").get() as { user_version: number };
  return Number(row.user_version);
}

// A migration step is normally just a function. Steps that rebuild a table
// (DROP + CREATE + RENAME, needed to add/change a CHECK or FK - SQLite has no
// ALTER TABLE for that) must run with `PRAGMA foreign_keys = OFF` for the
// duration of the rebuild, because SQLite's rebuild-a-table procedure can
// otherwise choke on other tables' now-momentarily-satisfied-differently FK
// references to the table being dropped and recreated (see
// https://www.sqlite.org/lang_altertable.html#otherkindsoftablesc, step 1).
// `needsForeignKeysOff: true` opts a step into that handling; see migrate().
type MigrationStep =
  | ((db: DatabaseSync) => void)
  | { run: (db: DatabaseSync) => void; needsForeignKeysOff: true };

const MIGRATIONS: MigrationStep[] = [
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS audit_log (
        id TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        action TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS execution_reports (
        id TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        metadata TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS notification_targets (
        channel TEXT PRIMARY KEY,
        target_type TEXT NOT NULL,
        target_id TEXT NOT NULL,
        source TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS official_paper_order_lifecycle (
        id TEXT PRIMARY KEY,
        ticket_id TEXT,
        external_order_id TEXT NOT NULL UNIQUE,
        provider TEXT NOT NULL,
        environment TEXT NOT NULL,
        account_mode TEXT NOT NULL,
        symbol TEXT NOT NULL,
        asset_class TEXT NOT NULL,
        side TEXT NOT NULL,
        quantity REAL NOT NULL,
        limit_price REAL,
        broker_status TEXT NOT NULL,
        local_status TEXT NOT NULL,
        lifecycle_stage TEXT NOT NULL,
        submitted_at TEXT NOT NULL,
        last_observed_at TEXT NOT NULL,
        raw TEXT NOT NULL,
        notes TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS official_paper_order_lifecycle_status_idx
        ON official_paper_order_lifecycle(symbol, lifecycle_stage, last_observed_at);

      CREATE TABLE IF NOT EXISTS official_paper_snapshots (
        id TEXT PRIMARY KEY,
        fetched_at TEXT NOT NULL,
        reason TEXT NOT NULL,
        net_assets REAL,
        total_cash REAL,
        market_value REAL NOT NULL,
        positions TEXT NOT NULL,
        raw TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS official_paper_snapshots_time_idx
        ON official_paper_snapshots(fetched_at);

      CREATE TABLE IF NOT EXISTS paper_strategy_reflections (
        id TEXT PRIMARY KEY,
        snapshot_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        summary TEXT NOT NULL,
        payload TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS stock_analysis_targets (
        symbol TEXT PRIMARY KEY,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS stock_analysis_runs (
        id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        symbols TEXT NOT NULL,
        markdown_path TEXT NOT NULL,
        pdf_path TEXT NOT NULL,
        delivery TEXT NOT NULL
      );
    `);
  },
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS members (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        feishu_open_id TEXT UNIQUE,
        display_name TEXT NOT NULL,
        risk_tags TEXT NOT NULL DEFAULT '[]',
        stock_tags TEXT NOT NULL DEFAULT '[]',
        show_performance INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS api_tokens (
        id TEXT PRIMARY KEY,
        member_id TEXT NOT NULL REFERENCES members(id),
        token_hash TEXT NOT NULL UNIQUE,
        label TEXT NOT NULL,
        revoked_at TEXT,
        created_at TEXT NOT NULL
      );
    `);
  },
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS discipline_rules (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES members(id),
        rule_text TEXT NOT NULL, enforcement TEXT NOT NULL CHECK(enforcement IN ('hard','proposal_check','self')),
        linked_strategy TEXT, enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL, disabled_at TEXT);
      CREATE TABLE IF NOT EXISTS theses (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES members(id),
        symbol TEXT NOT NULL, direction TEXT NOT NULL CHECK(direction IN ('bull','bear','neutral')),
        target_low REAL, target_high REAL, invalidation_price REAL,
        visibility TEXT NOT NULL DEFAULT 'system' CHECK(visibility IN ('system','public')),
        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','withdrawn','superseded')),
        memory_slug TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS theses_owner_symbol_idx ON theses(owner_id, symbol, status);
      CREATE TABLE IF NOT EXISTS thesis_history (
        id TEXT PRIMARY KEY, thesis_id TEXT NOT NULL REFERENCES theses(id),
        note TEXT NOT NULL, source TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS proposals (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES members(id),
        symbol TEXT NOT NULL, side TEXT NOT NULL, quantity REAL NOT NULL, order_type TEXT NOT NULL,
        limit_price REAL, reason TEXT NOT NULL, evidence TEXT NOT NULL DEFAULT '[]',
        strategy_ref TEXT, discipline_report TEXT NOT NULL DEFAULT '[]',
        invalidation TEXT, stop_loss REAL, budget_impact REAL, confidence TEXT,
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','approved_half','rejected','expired','executed','failed')),
        approval_token TEXT UNIQUE, consumed_at TEXT, decided_at TEXT, decided_by TEXT,
        ticket_id TEXT, outcome TEXT, card_message_id TEXT,
        created_at TEXT NOT NULL, expires_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS proposals_owner_status_idx ON proposals(owner_id, status, created_at);
      CREATE TABLE IF NOT EXISTS alert_rules (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES members(id),
        symbol TEXT NOT NULL, rule_type TEXT NOT NULL CHECK(rule_type IN ('daily_move','unrealized_pnl','spike_5m','exposure')),
        threshold REAL NOT NULL, direction TEXT NOT NULL DEFAULT 'both',
        frequency TEXT NOT NULL CHECK(frequency IN ('once_daily','continuous')),
        hysteresis REAL NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS alert_events (
        id TEXT PRIMARY KEY, rule_id TEXT NOT NULL REFERENCES alert_rules(id), owner_id TEXT NOT NULL,
        triggered_at TEXT NOT NULL, value REAL NOT NULL, message_id TEXT, feedback TEXT);
      CREATE TABLE IF NOT EXISTS alert_runtime_state (
        rule_id TEXT PRIMARY KEY REFERENCES alert_rules(id),
        armed INTEGER NOT NULL DEFAULT 1, last_value REAL, cooldown_until TEXT,
        last_fired_trading_day TEXT);
      CREATE TABLE IF NOT EXISTS alert_daily_quota (
        owner_id TEXT NOT NULL, trading_day TEXT NOT NULL, fired_count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (owner_id, trading_day));
      CREATE TABLE IF NOT EXISTS analysis_predictions (
        id TEXT PRIMARY KEY, symbol TEXT NOT NULL, report_path TEXT NOT NULL,
        conclusion TEXT NOT NULL, confidence TEXT NOT NULL CHECK(confidence IN ('low','medium','high')),
        review_trigger TEXT, review_date TEXT, outcome TEXT, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS research_tasks (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES members(id),
        question TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','running','done','degraded','failed')),
        steps TEXT NOT NULL DEFAULT '[]', budget_spent INTEGER NOT NULL DEFAULT 0,
        result_path TEXT, visibility TEXT NOT NULL DEFAULT 'private' CHECK(visibility IN ('private','public')),
        created_at TEXT NOT NULL, finished_at TEXT);
      CREATE INDEX IF NOT EXISTS research_tasks_owner_day_idx ON research_tasks(owner_id, created_at);
      CREATE TABLE IF NOT EXISTS run_log (
        id TEXT PRIMARY KEY, job TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT,
        ok INTEGER, inputs TEXT NOT NULL DEFAULT '[]', actions TEXT NOT NULL DEFAULT '[]',
        failed_step TEXT, retries INTEGER NOT NULL DEFAULT 0, call_count INTEGER NOT NULL DEFAULT 0,
        evidence TEXT NOT NULL DEFAULT '[]');
    `);
  },
  (db) => {
    db.exec(`
      ALTER TABLE official_paper_snapshots ADD COLUMN owner_id TEXT;
      ALTER TABLE official_paper_order_lifecycle ADD COLUMN owner_id TEXT;
      ALTER TABLE stock_analysis_targets ADD COLUMN owner_id TEXT;
      ALTER TABLE paper_strategy_reflections ADD COLUMN owner_id TEXT;
      CREATE INDEX IF NOT EXISTS official_paper_snapshots_owner_idx ON official_paper_snapshots(owner_id, fetched_at);
    `);
  },
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS feishu_context_messages (
        id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        text TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS feishu_context_messages_time_idx
        ON feishu_context_messages(created_at);
    `);
  },
  (db) => {
    // Closes the gap documented in task P2-4: alert_rules had no column to
    // distinguish a soft-removed rule from a merely-paused one, so `resume`
    // could revive a removed rule. `removed_at` (nullable) is that marker:
    // NULL means "never removed" (active or paused via `enabled`); a
    // timestamp means soft-removed. `enabled` keeps its existing meaning
    // (pause/resume flip it) independent of this column.
    db.exec("ALTER TABLE alert_rules ADD COLUMN removed_at TEXT;");
  },
  {
    needsForeignKeysOff: true,
    // Task H3 (phase2.5 hardening): closes three structural gaps that would
    // silently corrupt data the moment P6 brings a second member online.
    // All four rebuilds below run inside ONE transaction (migrate()'s normal
    // per-step transaction), following SQLite's documented table-rebuild
    // recipe: CREATE new -> INSERT ... SELECT -> DROP old -> RENAME. No
    // secondary indexes existed on any of these four tables pre-v7, so there
    // is nothing to recreate on that front.
    run: (db) => {
      // ----------------------------------------------------------------
      // 1) members: add CHECK(status IN ('active','revoked')). Column set
      //    and UNIQUE constraints (email, feishu_open_id) are unchanged.
      // ----------------------------------------------------------------
      db.exec(`
        CREATE TABLE members_new (
          id TEXT PRIMARY KEY,
          email TEXT NOT NULL UNIQUE,
          feishu_open_id TEXT UNIQUE,
          display_name TEXT NOT NULL,
          risk_tags TEXT NOT NULL DEFAULT '[]',
          stock_tags TEXT NOT NULL DEFAULT '[]',
          show_performance INTEGER NOT NULL DEFAULT 1,
          status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','revoked')),
          created_at TEXT NOT NULL
        );
      `);
      db.exec(`
        INSERT INTO members_new
          (id, email, feishu_open_id, display_name, risk_tags, stock_tags, show_performance, status, created_at)
        SELECT id, email, feishu_open_id, display_name, risk_tags, stock_tags, show_performance, status, created_at
        FROM members;
      `);
      db.exec("DROP TABLE members;");
      db.exec("ALTER TABLE members_new RENAME TO members;");

      // ----------------------------------------------------------------
      // 2) alert_rules: add CHECK(direction IN ('both','up','down')) so a
      //    typo'd direction can never again be silently treated as 'both'
      //    by the engine. Every other column/constraint (including v6's
      //    removed_at) is preserved verbatim.
      // ----------------------------------------------------------------
      db.exec(`
        CREATE TABLE alert_rules_new (
          id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES members(id),
          symbol TEXT NOT NULL, rule_type TEXT NOT NULL CHECK(rule_type IN ('daily_move','unrealized_pnl','spike_5m','exposure')),
          threshold REAL NOT NULL, direction TEXT NOT NULL DEFAULT 'both' CHECK(direction IN ('both','up','down')),
          frequency TEXT NOT NULL CHECK(frequency IN ('once_daily','continuous')),
          hysteresis REAL NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL, removed_at TEXT
        );
      `);
      db.exec(`
        INSERT INTO alert_rules_new
          (id, owner_id, symbol, rule_type, threshold, direction, frequency, hysteresis, enabled, created_at, removed_at)
        SELECT id, owner_id, symbol, rule_type, threshold, direction, frequency, hysteresis, enabled, created_at, removed_at
        FROM alert_rules;
      `);
      db.exec("DROP TABLE alert_rules;");
      db.exec("ALTER TABLE alert_rules_new RENAME TO alert_rules;");

      // ----------------------------------------------------------------
      // 3) alert_events: owner_id becomes a real FK to members(id) (it was
      //    already NOT NULL, but had no FK). A handful of hardening
      //    scenarios are guarded against zero data loss:
      //    - a row whose owner_id is NULL/empty (never possible through
      //      this app's own write path today, but tolerated defensively -
      //      see task brief) is backfilled from its OWNING RULE's owner_id
      //      via a JOIN.
      //    - if the owning rule is ALSO gone (dangling rule_id, e.g. from
      //      manual DB surgery predating deleteRule's cascade), there is no
      //      rule to join against. Silently dropping the event is not
      //      acceptable, so it is attributed to a dedicated placeholder
      //      member ('__legacy_system__', status 'revoked' so it never
      //      shows up as a real/active member) created on demand, only if
      //      such a row actually exists.
      // ----------------------------------------------------------------
      const legacySystemMemberCreatedAt = nowIso();
      db.prepare(`
        INSERT OR IGNORE INTO members (id, email, display_name, status, created_at)
        SELECT '__legacy_system__', '__legacy_system__@alphaloop.invalid',
               'Legacy System (migration placeholder)', 'revoked', ?
        WHERE EXISTS (
          SELECT 1 FROM alert_events e
          LEFT JOIN alert_rules r ON r.id = e.rule_id
          WHERE COALESCE(NULLIF(e.owner_id, ''), r.owner_id) IS NULL
        );
      `).run(legacySystemMemberCreatedAt);

      db.exec(`
        CREATE TABLE alert_events_new (
          id TEXT PRIMARY KEY, rule_id TEXT NOT NULL REFERENCES alert_rules(id),
          owner_id TEXT NOT NULL REFERENCES members(id),
          triggered_at TEXT NOT NULL, value REAL NOT NULL, message_id TEXT, feedback TEXT
        );
      `);
      db.exec(`
        INSERT INTO alert_events_new (id, rule_id, owner_id, triggered_at, value, message_id, feedback)
        SELECT
          e.id,
          e.rule_id,
          COALESCE(NULLIF(e.owner_id, ''), r.owner_id, '__legacy_system__'),
          e.triggered_at, e.value, e.message_id, e.feedback
        FROM alert_events e
        LEFT JOIN alert_rules r ON r.id = e.rule_id;
      `);
      db.exec("DROP TABLE alert_events;");
      db.exec("ALTER TABLE alert_events_new RENAME TO alert_events;");

      // ----------------------------------------------------------------
      // 4) stock_analysis_targets: rebuilt for a per-owner watchlist.
      //    `symbol TEXT PRIMARY KEY` structurally cannot express "each
      //    member maintains their own pool" (P6 spec) - it becomes
      //    composite PK (symbol, owner_id). SQLite composite PKs allow
      //    owner_id to be NULL and NULLs don't dedupe against each other,
      //    so owner_id MUST be NOT NULL or the uniqueness guarantee is a
      //    no-op. Existing NULL rows (the single-shared-watchlist era) are
      //    backfilled to sentinel '__legacy_shared__', interpreted at the
      //    code layer as "shared pool, visible to any member" (see
      //    isSymbolWatched in market-alerts-store.mjs). No FK to members:
      //    the sentinel is not a member. The old table's PK was `symbol`
      //    alone, so there is at most one row per symbol already - backfill
      //    can never create a (symbol, owner_id) collision.
      // ----------------------------------------------------------------
      db.exec(`
        CREATE TABLE stock_analysis_targets_new (
          symbol TEXT NOT NULL,
          owner_id TEXT NOT NULL CHECK(owner_id <> ''),
          active INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (symbol, owner_id)
        );
      `);
      db.exec(`
        INSERT INTO stock_analysis_targets_new (symbol, owner_id, active, created_at, updated_at)
        SELECT symbol, COALESCE(NULLIF(owner_id, ''), '__legacy_shared__'), active, created_at, updated_at
        FROM stock_analysis_targets;
      `);
      db.exec("DROP TABLE stock_analysis_targets;");
      db.exec("ALTER TABLE stock_analysis_targets_new RENAME TO stock_analysis_targets;");

      // ----------------------------------------------------------------
      // Post-rebuild integrity gate for the ONE guarantee this step newly
      // declares: alert_events.owner_id -> members(id). The rebuild runs
      // with PRAGMA foreign_keys OFF, so a pre-existing "ghost" owner_id
      // (nonexistent member - unreachable through the app's own write
      // path, but so was NULL, which we defend against above) would be
      // copied straight into a table whose DDL now promises it cannot
      // exist, and SQLite never re-validates existing rows when the
      // pragma comes back on. Fail loud inside the transaction instead:
      // the migration rolls back and the operator sees exactly which
      // rows are bad. Deliberately NOT a blanket foreign_key_check -
      // dangling rule_id rows are pre-existing corruption the task brief
      // requires preserving (orphaned events must not be dropped), so
      // only the newly-declared owner_id edge is enforced here.
      // ----------------------------------------------------------------
      const ghostOwners = db.prepare(`
        SELECT e.id, e.owner_id FROM alert_events e
        LEFT JOIN members m ON m.id = e.owner_id
        WHERE m.id IS NULL
        LIMIT 5
      `).all() as Array<{ id: string; owner_id: string }>;
      if (ghostOwners.length > 0) {
        const detail = ghostOwners.map((r) => `${r.id} -> ${r.owner_id}`).join(", ");
        throw new Error(
          `v7 migration aborted: alert_events rows reference nonexistent members (${detail}); ` +
          `repair the owner_id values (or restore the missing members) and re-run.`
        );
      }
    }
  },
  (db) => {
    // Phase 4 Task 2 (news engine, 2026-07-15 plan): three brand-new tables,
    // no rebuilds of anything pre-existing - a plain step suffices (no
    // needsForeignKeysOff). DDL is spec-frozen verbatim from the plan; do not
    // hand-edit without updating the plan doc first.
    //
    // news_events / news_event_sources hold the clustered, multi-source news
    // events the news engine produces (one row per event, one row per raw
    // source article feeding that event). daily_facts is the per-trading-day
    // fact table used to catch fabricated numbers in generated reports (the
    // facts.numeric_match quality gate, Task 6) - it has no FK to anything
    // and is populated independently at report-generation time.
    //
    // These tables intentionally have no owner_id column: per Global
    // Constraint in the plan, news is a public asset shared across the whole
    // stock pool, not per-member data - unlike stock_analysis_targets (v7),
    // there is no per-owner watchlist semantics to express here.
    db.exec(`
      CREATE TABLE news_events (
        id TEXT PRIMARY KEY, cluster_key TEXT NOT NULL UNIQUE,
        title_zh TEXT NOT NULL, summary_zh TEXT,
        impact_direction TEXT CHECK(impact_direction IN ('bullish','bearish','neutral','unknown')),
        impact_affected TEXT NOT NULL DEFAULT '[]', impact_reason TEXT,
        first_published_at TEXT, last_published_at TEXT,
        source_count INTEGER NOT NULL DEFAULT 0, zh_source_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE INDEX news_events_window_idx ON news_events(last_published_at);
      CREATE TABLE news_event_sources (
        id TEXT PRIMARY KEY, event_id TEXT NOT NULL REFERENCES news_events(id),
        origin TEXT NOT NULL, publisher TEXT NOT NULL, url TEXT, title_raw TEXT NOT NULL,
        published_at TEXT, lang TEXT NOT NULL DEFAULT 'unknown', created_at TEXT NOT NULL);
      CREATE INDEX news_event_sources_event_idx ON news_event_sources(event_id);
      CREATE TABLE daily_facts (
        id TEXT PRIMARY KEY, trading_day TEXT NOT NULL, fact_key TEXT NOT NULL,
        value_num REAL, value_text TEXT, unit TEXT, source TEXT NOT NULL,
        data_time TEXT NOT NULL, created_at TEXT NOT NULL,
        UNIQUE(trading_day, fact_key));
    `);
  },
  (db) => {
    // Phase 5 Task 1 (2026-07-15 plan): stock_facts is the per-stock,
    // per-trading-day analogue of v8's daily_facts (news-store.mjs's
    // replaceDailyFacts/getDailyFacts) - it holds every number a per-symbol
    // stock-analysis report narrative may cite (quote/valuation/history/
    // options/news/institutional-placeholder facts), keyed by (trading_day,
    // symbol, fact_key) rather than daily_facts' (trading_day, fact_key),
    // because these facts are inherently per-symbol, not portfolio-wide. A
    // brand-new table, no rebuild of anything pre-existing - a plain step
    // suffices (no needsForeignKeysOff). DDL is spec-frozen verbatim from the
    // plan; do not hand-edit without updating the plan doc first.
    //
    // Unlike daily_facts (whose store does a full-trading-day DELETE+INSERT),
    // the store for this table (stock-facts-store.mjs's replaceStockFacts)
    // scopes its DELETE to (trading_day, symbol): a batch run analyzing many
    // symbols on the same trading_day must never let one symbol's refresh
    // wipe out its sibling symbols' rows, since they all share that same
    // trading_day.
    //
    // No owner_id: per Global Constraint, stock facts are a public asset (the
    // stock-analysis pool is shared across the whole member base), not
    // per-member data - same reasoning v8's news tables already documented.
    db.exec(`
      CREATE TABLE stock_facts (
        id TEXT PRIMARY KEY, trading_day TEXT NOT NULL, symbol TEXT NOT NULL,
        fact_key TEXT NOT NULL, value_num REAL, value_text TEXT, unit TEXT,
        source TEXT NOT NULL, data_time TEXT NOT NULL, created_at TEXT NOT NULL,
        UNIQUE(trading_day, symbol, fact_key));
      CREATE INDEX stock_facts_symbol_day_idx ON stock_facts(symbol, trading_day);
    `);
  },
  (db) => {
    // Phase 6 Task 1 (2026-07-15 plan): circuit_breaker_state is the
    // per-owner circuit-breaker's persisted state - a row's mere EXISTENCE
    // with paused_until in the future means "new proposal generation is
    // paused for this owner" (Task 2's assertProposalAllowed/isPaused reads
    // it that way), so a trip survives process restarts. A brand-new table,
    // no rebuild of anything pre-existing - a plain step suffices (no
    // needsForeignKeysOff). DDL is spec-frozen VERBATIM from the plan's
    // Global Constraints (column list/order/types/constraints unchanged;
    // only whitespace reflowed for readability, matching how v8/v9 already
    // treat their own spec-frozen DDL) - do not hand-edit without updating
    // the plan doc first.
    //
    // owner_id is the PRIMARY KEY (one row per owner, not history) and a
    // real FK to members(id) - unlike news/stock_facts tables, this data is
    // inherently per-member, so there is no shared/sentinel-owner case to
    // consider here.
    db.exec(`
      CREATE TABLE circuit_breaker_state (
        owner_id TEXT PRIMARY KEY REFERENCES members(id),
        paused_until TEXT NOT NULL,
        reason TEXT NOT NULL,
        weekly_loss_pct REAL,
        tripped_at TEXT NOT NULL
      );
    `);
  },
  (db) => {
    // Phase 6 Task 4 (2026-07-15 plan): "先记录后执行" (record-before-execute)
    // requires broker-executor to INSERT a official_paper_order_lifecycle row
    // BEFORE calling the broker (Global Constraint ⑤) - at that moment there
    // is no external_order_id yet (the broker hasn't replied). The original
    // (pre-Phase-6) DDL declared `external_order_id TEXT NOT NULL UNIQUE`,
    // which makes that pre-broker-call row structurally impossible. This step
    // is the one DDL change this phase's "此外 DDL 冻结" constraint did not
    // anticipate when it was written (before Task 4's own record-before-
    // execute requirement was fully scoped out): without it, the money-path
    // invariant the whole task exists to harden cannot be implemented at all.
    // The fix is deliberately narrow - drop NOT NULL, keep everything else
    // (including UNIQUE - SQLite's UNIQUE already permits multiple NULLs, so
    // dropping NOT NULL alone is sufficient; a genuine collision between two
    // REAL external_order_id values is still caught). No other column, no
    // other table, changes. SQLite has no ALTER COLUMN, so this is the
    // standard table-rebuild recipe (CREATE new -> INSERT ... SELECT -> DROP
    // old -> RENAME) already used by the v7 step above. No FK references this
    // table and this table references nothing, so no needsForeignKeysOff.
    //
    // Defensive existence check: a couple of this file's OWN pre-existing
    // migration tests build deliberately partial legacy-shape fixtures (just
    // members/alert_rules/alert_events/stock_analysis_targets) that never
    // created official_paper_order_lifecycle at all, because no migration
    // step before this one ever needed to touch it. Every REAL database does
    // have it (MIGRATIONS[0] creates it), but rather than make this step
    // silently assume that, a missing table is handled by creating it
    // directly in its final (nullable-external_order_id) shape - equivalent
    // to "there is nothing to rebuild", not an error.
    const tableExists = db
      .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'official_paper_order_lifecycle'`)
      .get();

    if (!tableExists) {
      db.exec(`
        CREATE TABLE official_paper_order_lifecycle (
          id TEXT PRIMARY KEY,
          ticket_id TEXT,
          external_order_id TEXT UNIQUE,
          provider TEXT NOT NULL,
          environment TEXT NOT NULL,
          account_mode TEXT NOT NULL,
          symbol TEXT NOT NULL,
          asset_class TEXT NOT NULL,
          side TEXT NOT NULL,
          quantity REAL NOT NULL,
          limit_price REAL,
          broker_status TEXT NOT NULL,
          local_status TEXT NOT NULL,
          lifecycle_stage TEXT NOT NULL,
          submitted_at TEXT NOT NULL,
          last_observed_at TEXT NOT NULL,
          raw TEXT NOT NULL,
          notes TEXT NOT NULL,
          owner_id TEXT
        );
        CREATE INDEX IF NOT EXISTS official_paper_order_lifecycle_status_idx
          ON official_paper_order_lifecycle(symbol, lifecycle_stage, last_observed_at);
        CREATE INDEX IF NOT EXISTS official_paper_order_lifecycle_owner_idx
          ON official_paper_order_lifecycle(owner_id, lifecycle_stage, submitted_at);
      `);
      return;
    }

    db.exec(`
      CREATE TABLE official_paper_order_lifecycle_new (
        id TEXT PRIMARY KEY,
        ticket_id TEXT,
        external_order_id TEXT UNIQUE,
        provider TEXT NOT NULL,
        environment TEXT NOT NULL,
        account_mode TEXT NOT NULL,
        symbol TEXT NOT NULL,
        asset_class TEXT NOT NULL,
        side TEXT NOT NULL,
        quantity REAL NOT NULL,
        limit_price REAL,
        broker_status TEXT NOT NULL,
        local_status TEXT NOT NULL,
        lifecycle_stage TEXT NOT NULL,
        submitted_at TEXT NOT NULL,
        last_observed_at TEXT NOT NULL,
        raw TEXT NOT NULL,
        notes TEXT NOT NULL,
        owner_id TEXT
      );
    `);
    db.exec(`
      INSERT INTO official_paper_order_lifecycle_new
        (id, ticket_id, external_order_id, provider, environment, account_mode, symbol, asset_class,
         side, quantity, limit_price, broker_status, local_status, lifecycle_stage, submitted_at,
         last_observed_at, raw, notes, owner_id)
      SELECT
        id, ticket_id, external_order_id, provider, environment, account_mode, symbol, asset_class,
        side, quantity, limit_price, broker_status, local_status, lifecycle_stage, submitted_at,
        last_observed_at, raw, notes, owner_id
      FROM official_paper_order_lifecycle;
    `);
    db.exec("DROP TABLE official_paper_order_lifecycle;");
    db.exec("ALTER TABLE official_paper_order_lifecycle_new RENAME TO official_paper_order_lifecycle;");
    db.exec(`
      CREATE INDEX IF NOT EXISTS official_paper_order_lifecycle_status_idx
        ON official_paper_order_lifecycle(symbol, lifecycle_stage, last_observed_at);
      CREATE INDEX IF NOT EXISTS official_paper_order_lifecycle_owner_idx
        ON official_paper_order_lifecycle(owner_id, lifecycle_stage, submitted_at);
    `);
  },
  {
    needsForeignKeysOff: true,
    // Phase 7 Task 1 (2026-07-15 plan, strategy memory): schema v12, two
    // changes bundled into one step (DDL spec-frozen VERBATIM from the plan's
    // Global Constraints):
    //
    //   1) NEW `strategy_cards` table (playbook cards: scene/entry/risk/exit,
    //      two-tier visibility mirroring theses) + its (owner_id, status)
    //      index. Purely additive - no rebuild needed for this half, and it
    //      doesn't itself require needsForeignKeysOff (nothing references it
    //      yet), but it shares this step's toggle for the same reason v7's
    //      four-table rebuild shared one toggle across unrelated tables: it's
    //      one schema-version bump, and the toggle is harmless around a plain
    //      CREATE TABLE.
    //
    //   2) `theses` gains two evidence columns - bull_points/bear_points,
    //      JSON arrays of the bull/bear case's structured points, each
    //      `NOT NULL DEFAULT '[]'` so every pre-existing row backfills to "no
    //      points recorded yet" with zero data loss. SQLite has no
    //      `ALTER TABLE ... ADD COLUMN ... CHECK`, so this reuses the EXACT
    //      v7/H3 table-rebuild recipe (CREATE new -> INSERT ... SELECT ->
    //      DROP old -> RENAME) to preserve theses' v3
    //      CHECK(direction)/CHECK(visibility)/CHECK(status) constraints and
    //      its (owner_id, symbol, status) index verbatim while adding the two
    //      columns. needsForeignKeysOff is REQUIRED for this half:
    //      thesis_history.thesis_id REFERENCES theses(id), so dropping
    //      `theses` with the pragma on would choke exactly like v7's rebuild
    //      of members/alert_rules did on ITS child tables (see that step's
    //      own comment) - even though thesis_history's own rows are never
    //      touched here (their thesis_id values are stable across the
    //      rebuild, since every existing theses.id is carried through
    //      unchanged by the INSERT ... SELECT below).
    run: (db) => {
      // ----------------------------------------------------------------
      // 1) strategy_cards: brand-new table.
      // ----------------------------------------------------------------
      db.exec(`
        CREATE TABLE strategy_cards (
          id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES members(id),
          name TEXT NOT NULL, scene TEXT, entry_condition TEXT, risk_control TEXT, exit_rule TEXT,
          status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused','retired')),
          visibility TEXT NOT NULL DEFAULT 'system' CHECK(visibility IN ('system','public')),
          memory_slug TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE INDEX strategy_cards_owner_status_idx ON strategy_cards(owner_id, status);
      `);

      // ----------------------------------------------------------------
      // 2) theses: rebuild to add bull_points/bear_points, preserving every
      //    v3 column/CHECK/index verbatim.
      //
      //    Defensive existence check (same precedent as the v11 step above,
      //    "a couple of this file's OWN pre-existing migration tests build
      //    deliberately partial legacy-shape fixtures"): a handful of THIS
      //    file's hand-built legacy fixtures set `PRAGMA user_version` to a
      //    pre-v3 value without ever physically creating `theses` (no
      //    migration step before this one needed to touch it after v3
      //    created it, so nothing forced those fixtures to be complete).
      //    Every REAL database has it (MIGRATIONS[2] creates it) - but
      //    rather than assume that, a missing table is handled by creating
      //    it directly in its final (v12) shape, equivalent to "there is
      //    nothing to rebuild", not an error.
      // ----------------------------------------------------------------
      const thesesExists = db
        .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'theses'`)
        .get();

      if (!thesesExists) {
        db.exec(`
          CREATE TABLE theses (
            id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES members(id),
            symbol TEXT NOT NULL, direction TEXT NOT NULL CHECK(direction IN ('bull','bear','neutral')),
            target_low REAL, target_high REAL, invalidation_price REAL,
            visibility TEXT NOT NULL DEFAULT 'system' CHECK(visibility IN ('system','public')),
            status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','withdrawn','superseded')),
            memory_slug TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
            bull_points TEXT NOT NULL DEFAULT '[]', bear_points TEXT NOT NULL DEFAULT '[]'
          );
          CREATE INDEX theses_owner_symbol_idx ON theses(owner_id, symbol, status);
        `);
      } else {
        db.exec(`
          CREATE TABLE theses_new (
            id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES members(id),
            symbol TEXT NOT NULL, direction TEXT NOT NULL CHECK(direction IN ('bull','bear','neutral')),
            target_low REAL, target_high REAL, invalidation_price REAL,
            visibility TEXT NOT NULL DEFAULT 'system' CHECK(visibility IN ('system','public')),
            status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','withdrawn','superseded')),
            memory_slug TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
            bull_points TEXT NOT NULL DEFAULT '[]', bear_points TEXT NOT NULL DEFAULT '[]'
          );
        `);
        db.exec(`
          INSERT INTO theses_new
            (id, owner_id, symbol, direction, target_low, target_high, invalidation_price,
             visibility, status, memory_slug, created_at, updated_at, bull_points, bear_points)
          SELECT id, owner_id, symbol, direction, target_low, target_high, invalidation_price,
                 visibility, status, memory_slug, created_at, updated_at, '[]', '[]'
          FROM theses;
        `);
        db.exec("DROP TABLE theses;");
        db.exec("ALTER TABLE theses_new RENAME TO theses;");
        db.exec("CREATE INDEX theses_owner_symbol_idx ON theses(owner_id, symbol, status);");
      }

      // ----------------------------------------------------------------
      // Post-rebuild integrity gate (v7 precedent): theses.owner_id ->
      // members(id) is an EXISTING guarantee (unchanged by this step - it
      // was already `NOT NULL REFERENCES members(id)` since v3), but the
      // rebuild ran with PRAGMA foreign_keys OFF, and SQLite never
      // re-validates existing rows once the pragma comes back on. A
      // pre-existing "ghost" owner_id would otherwise be copied straight
      // through unnoticed. Fail loud inside the transaction instead - the
      // migration rolls back and the operator sees exactly which rows are
      // bad (same shape as v7's own alert_events gate).
      // ----------------------------------------------------------------
      const ghostOwners = db.prepare(`
        SELECT t.id, t.owner_id FROM theses t
        LEFT JOIN members m ON m.id = t.owner_id
        WHERE m.id IS NULL
        LIMIT 5
      `).all() as Array<{ id: string; owner_id: string }>;
      if (ghostOwners.length > 0) {
        const detail = ghostOwners.map((r) => `${r.id} -> ${r.owner_id}`).join(", ");
        throw new Error(
          `v12 migration aborted: theses rows reference nonexistent members (${detail}); ` +
          `repair the owner_id values (or restore the missing members) and re-run.`
        );
      }
    }
  },
  (db) => {
    // Phase 8 Task 1 (2026-07-16 plan, in-site research): three columns onto
    // `research_tasks` (created back in v3 - MIGRATIONS[2] - and untouched by
    // every step since) for the research pipeline's (Task 2) final write:
    //   - result_json: the full ResearchResult (conclusion/keyPoints/
    //     dataTable/comparison/evidence/skipped - see domain.ts's
    //     ResearchResult) as JSON text, NULL until the task finishes.
    //   - confidence: the SAME low/medium/high vocabulary as
    //     ProposalConfidence/analysis_predictions.confidence, CHECK-enforced
    //     (NULL allowed - a queued/running task has no confidence yet).
    //   - title: a short human label for report/archive list rows and the
    //     verdict page header, separate from the raw `question` text.
    //
    // A plain ADD COLUMN suffices (v6's alert_rules.removed_at precedent, NOT
    // v7/v12's DROP+CREATE+RENAME rebuild recipe): none of the three columns
    // change an EXISTING column's type/CHECK/FK, and no other table holds an
    // FK reference to research_tasks - so this needs no
    // `needsForeignKeysOff` either. SQLite's ALTER TABLE ADD COLUMN DOES
    // support a CHECK clause as long as it doesn't reference another column
    // (confirmed directly against this project's node:sqlite build before
    // writing this - `ALTER TABLE t ADD COLUMN c TEXT CHECK(c IS NULL OR c IN
    // (...))` both accepts NULL/valid values and rejects an invalid one).
    //
    // Defensive existence check (same precedent as the v11/v12 steps above,
    // "a couple of this file's OWN pre-existing migration tests build
    // deliberately partial legacy-shape fixtures"): a handful of THIS file's
    // hand-built legacy fixtures set `PRAGMA user_version` to a value >= 3
    // (research_tasks' own creation version) without ever physically creating
    // research_tasks, because no migration step between v3 and this one ever
    // needed to touch it. Every REAL database has it (MIGRATIONS[2] creates
    // it) - but rather than assume that, a missing table is handled by
    // creating it directly in its final (v13) shape, equivalent to "there is
    // nothing to rebuild", not an error.
    const tableExists = db
      .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'research_tasks'`)
      .get();

    if (!tableExists) {
      db.exec(`
        CREATE TABLE research_tasks (
          id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES members(id),
          question TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','running','done','degraded','failed')),
          steps TEXT NOT NULL DEFAULT '[]', budget_spent INTEGER NOT NULL DEFAULT 0,
          result_path TEXT, visibility TEXT NOT NULL DEFAULT 'private' CHECK(visibility IN ('private','public')),
          created_at TEXT NOT NULL, finished_at TEXT,
          result_json TEXT, confidence TEXT CHECK(confidence IS NULL OR confidence IN ('low','medium','high')), title TEXT
        );
        CREATE INDEX IF NOT EXISTS research_tasks_owner_day_idx ON research_tasks(owner_id, created_at);
      `);
      return;
    }

    db.exec(`
      ALTER TABLE research_tasks ADD COLUMN result_json TEXT;
      ALTER TABLE research_tasks ADD COLUMN confidence TEXT CHECK(confidence IS NULL OR confidence IN ('low','medium','high'));
      ALTER TABLE research_tasks ADD COLUMN title TEXT;
    `);
  },
  (db) => {
    // Phase 9 Task 1 (2026-07-16 plan, review flywheel): monthly_reviews is
    // the per-owner monthly-review record - draft->confirmed is a manual
    // confirmation gate (plan Global Constraint: "改进建议 only，变更须本人确认",
    // enforced by MonthlyReviewRepository.confirm below, not by this DDL). A
    // brand-new table, no rebuild of anything pre-existing - a plain step
    // suffices (no needsForeignKeysOff), same category as v8's news_events/
    // daily_facts and v9's stock_facts above. DDL is spec-frozen VERBATIM
    // from the plan's Global Constraints ("此外 DDL 冻结") - do not hand-edit
    // without updating the plan doc first.
    //
    // UNIQUE(owner_id, period) is the one-review-per-owner-per-month
    // invariant the plan's "每人一份 per-owner" line requires -
    // MonthlyReviewRepository.upsertDraft below relies on it as its
    // ON CONFLICT target. The extra (owner_id, period) index is redundant
    // with that UNIQUE constraint for lookups (SQLite auto-indexes a UNIQUE
    // constraint) but is declared explicitly anyway per this task's own
    // brief ("+ index (owner_id, period)"), mirroring how v3's
    // proposals_owner_status_idx/theses_owner_symbol_idx already declare
    // explicit indexes alongside this codebase's other owner-scoped tables
    // even where a UNIQUE constraint alone would technically suffice.
    db.exec(`
      CREATE TABLE monthly_reviews (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL REFERENCES members(id),
        period TEXT NOT NULL,
        result_json TEXT,
        status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','confirmed')),
        confirmed_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(owner_id, period)
      );
      CREATE INDEX IF NOT EXISTS monthly_reviews_owner_period_idx ON monthly_reviews(owner_id, period);
    `);
  },
  (db) => {
    // Self-hosted email-code login (2026-07-27): Cloudflare ACCESS never got
    // activated (Zero Trust needs a payment method the operator could not
    // complete), so the `Cf-Access-Authenticated-User-Email` identity path
    // stays permanently FAIL-CLOSED in production and no browser could log in
    // at all. This step backs the replacement: a one-time 6-digit code
    // delivered to the member's own Feishu DM, exchanged for a signed session
    // cookie (apps/platform-app/src/session.ts).
    //
    // Two brand-new tables, nothing pre-existing rebuilt - a plain step
    // suffices (no needsForeignKeysOff), same category as v14's
    // monthly_reviews above.
    //
    // login_codes: one row per issued code.
    //   - code_hash: NEVER the plaintext code. Format
    //     `scrypt:<saltB64url>:<keyB64url>` (buildLoginCodeHash below). scrypt
    //     with a per-row random salt rather than this file's plain-sha256
    //     hashToken, because a 6-digit code has only ~20 bits of entropy: a
    //     sha256 column would be exhaustively reversible in milliseconds by
    //     anyone who could read the file, and a per-row salt additionally
    //     rules out one precomputed table covering every row.
    //   - attempts: wrong-guess counter; LOGIN_CODE_MAX_ATTEMPTS (5) wrong
    //     guesses invalidate the row (see LoginCodeRepository.verify).
    //   - consumed_at / invalidated_at: the single-use flag and the
    //     expired/superseded/attempt-exhausted tombstone respectively. Both
    //     NULL == "this code is still live"; issuing a new code for a member
    //     invalidates their previous live one, so at most one is ever live.
    //
    // login_send_log: the send-throttle ledger (per-email AND per-IP), one row
    // per code-send ATTEMPT. key_hash is a sha256 of `<scope>:<key>` - never
    // the plaintext email/IP - so probing this endpoint with addresses that
    // are not members cannot turn this table into a list of guessed emails.
    // Rows are pruned by LoginThrottleRepository.prune once they age out of
    // every window.
    db.exec(`
      CREATE TABLE login_codes (
        id TEXT PRIMARY KEY,
        member_id TEXT NOT NULL REFERENCES members(id),
        code_hash TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        consumed_at TEXT,
        invalidated_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS login_codes_member_idx ON login_codes(member_id, created_at);

      CREATE TABLE login_send_log (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL CHECK(scope IN ('email','ip')),
        key_hash TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS login_send_log_scope_key_idx ON login_send_log(scope, key_hash, created_at);
    `);
  },
  (db) => {
    // Task 5 (2026-07-28 spec-drift remediation): personal_pages backs
    // requirements §3.2 "个人页（每人一份，随日报生成）" - the per-owner page
    // that the owner's holdings/strategy content moved INTO when Task 4 took
    // it out of the public daily/weekly body. One row per (owner, kind, date);
    // apps/openclaw-config/scripts/personal-page.mjs writes it, and the
    // owner-only platform route reads it back.
    //
    // A brand-new table, nothing pre-existing rebuilt - a plain step suffices
    // (no needsForeignKeysOff), same category as v14's monthly_reviews and
    // v15's login_codes above.
    //
    // - owner_id REFERENCES members(id): §3.2's "个人页只有本人可见" is
    //   enforced at read time by the route's resolveIdentity, but a page whose
    //   owner is not a real member could never be shown to anyone and would
    //   only ever be a leak waiting to happen - the FK makes it impossible to
    //   write one.
    // - CHECK(kind IN ('daily','weekly')): the only two report kinds §3.2/§3.3
    //   attach a personal page to. A typo'd kind would silently produce a page
    //   nothing ever reads, so it fails loud at write time instead.
    // - UNIQUE(owner_id, kind, date): the "每人一份" invariant. Re-running a
    //   day's report must refresh that day's page in place (the generator's
    //   ON CONFLICT target), never accumulate a second copy.
    // - created_at is the generation time of the markdown CURRENTLY stored in
    //   the row: a regenerate overwrites markdown and created_at together, so
    //   a reader can always trust "this text was produced at this time"
    //   (the alternative - freezing created_at at the first generation -
    //   would date fresh content by a stale timestamp).
    db.exec(`
      CREATE TABLE personal_pages (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL REFERENCES members(id),
        kind TEXT NOT NULL CHECK(kind IN ('daily','weekly')),
        date TEXT NOT NULL,
        markdown TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(owner_id, kind, date)
      );
      CREATE INDEX IF NOT EXISTS personal_pages_owner_date_idx ON personal_pages(owner_id, kind, date);
    `);
  },
  (db) => {
    // C1 (2026-07-28 adversarial review of the spec-drift batch): the public
    // daily/weekly report was printing EVERY member's fills - 「标的 NVDA；方向
    // 买入；数量 300；参考价格 …」 - into a body every member reads, because
    // execution_reports (created back in MIGRATIONS[0]) had no owner dimension
    // for any reader to filter on. Rows are written by broker-executor after
    // one specific member's proposal fills, so the owner is known at write
    // time and was simply being thrown away.
    //
    // ADD COLUMN, not a table rebuild (same precedent as v6's removed_at and
    // v13's research_tasks columns): nothing pre-existing changes shape, so a
    // plain step suffices - no needsForeignKeysOff.
    //
    // - NULLABLE with no default, deliberately. SQLite additionally REQUIRES a
    //   NULL default for an added column carrying a REFERENCES clause, but the
    //   product reason comes first: every row that already exists predates
    //   per-member accounts (the shared paper account placed them), so there
    //   is no honest owner to backfill. Picking one - "the only member", "the
    //   first member", "the member who owns the newest snapshot" - would
    //   fabricate an attribution the data does not support, and would ALSO be
    //   an exposure: a row wrongly stamped for member two becomes readable by
    //   member two on their own page.
    // - The BACKFILL DECISION is therefore: leave history unattributed (NULL),
    //   and make every owner-scoped reader treat NULL as "belongs to nobody,
    //   publishable to nobody". apps/openclaw-config/scripts/scheduled-report.
    //   mjs's selectExecutionReports filters `owner_id = ?`, so a NULL row
    //   reaches neither the public body nor any member's personal page; its
    //   EXISTENCE is disclosed by count (countUnattributedExecutionReports) so
    //   the exclusion is visible rather than silent.
    // - REFERENCES members(id): an owner id that is not a member could never
    //   be shown to anybody and would only ever be a leak waiting to happen,
    //   the same argument v16's personal_pages.owner_id FK makes.
    //
    // Defensive existence check, same precedent as the v11/v12/v13 steps
    // above: several of THIS file's own migration tests wind `user_version`
    // back to an earlier number while leaving table shapes at their latest,
    // so the step can legitimately meet an execution_reports that already
    // carries the column. A real v16 database never does. Re-running an ALTER
    // there would abort the whole migration with "duplicate column name", so
    // an already-present column is treated as "nothing to add", not an error.
    // The same check covers the other legacy-fixture shape v13 documented: a
    // hand-built v6/v7 fixture that never physically created execution_reports
    // even though MIGRATIONS[0] does in every real database. A missing table
    // is created directly in its final (v17) shape - equivalent to "there is
    // nothing to alter" - rather than aborting the chain.
    const columns = db.prepare(`PRAGMA table_info(execution_reports)`).all() as Array<{ name: unknown }>;
    if (columns.length === 0) {
      db.exec(`
        CREATE TABLE execution_reports (
          id TEXT PRIMARY KEY,
          category TEXT NOT NULL,
          title TEXT NOT NULL,
          body TEXT NOT NULL,
          metadata TEXT NOT NULL,
          created_at TEXT NOT NULL,
          owner_id TEXT REFERENCES members(id)
        );
      `);
    } else if (!columns.some((column) => String(column.name) === "owner_id")) {
      db.exec(`ALTER TABLE execution_reports ADD COLUMN owner_id TEXT REFERENCES members(id);`);
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS execution_reports_owner_created_idx
        ON execution_reports(owner_id, created_at);
    `);
  },
  // v18 (Task 14, 2026-07-28 spec-drift plan): drop stock_analysis_runs.pdf_path.
  //
  // The PDF is retired (2026-07-12 requirements §0.4 "PDF 已退役"), so
  // stock-analysis.mjs no longer renders one and has no path to write here.
  // The column is `NOT NULL`, so leaving it would force the writer to invent a
  // value - and every candidate is a lie: '' claims an artifact with an empty
  // name, and the old `<label>.pdf` string names a file that will never exist
  // again. Dropping the column is the only option that keeps the row honest.
  //
  // No backfill decision to make: this drops a column, it does not add one.
  // History keeps every field that still means something (id/created_at/
  // symbols/markdown_path/delivery); what is lost is a path to files that are
  // themselves being retired. The one consumer that ever read a path -
  // stock-analysis-freshness.mjs - reads `markdown_path`, never this column.
  //
  // ALTER TABLE ... DROP COLUMN, not a table rebuild: nothing references
  // stock_analysis_runs by foreign key, and SQLite has supported DROP COLUMN
  // since 3.35 (node:sqlite on Node 24 ships 3.53). So no needsForeignKeysOff.
  //
  // Defensive existence check, same precedent as the v11/v12/v13/v17 steps
  // above: this file's own migration tests wind `user_version` back to an
  // earlier number while leaving table shapes at their latest, so this step can
  // legitimately meet a stock_analysis_runs that has already lost the column. A
  // real v17 database never has. Re-running the ALTER there would abort the
  // whole migration with "no such column", so an already-absent column is
  // treated as "nothing to drop", not an error. A missing TABLE (the hand-built
  // legacy fixture shape v13 documented) is likewise nothing to alter.
  (db) => {
    const columns = db.prepare(`PRAGMA table_info(stock_analysis_runs)`).all() as Array<{ name: unknown }>;
    if (columns.some((column) => String(column.name) === "pdf_path")) {
      db.exec(`ALTER TABLE stock_analysis_runs DROP COLUMN pdf_path;`);
    }
  },
  (db) => {
    // v19 (2026-07-30, J4 follow-up): login_delivery_log - what became of each
    // login-code delivery ATTEMPT for a real, active member.
    //
    // WHY IT EXISTS: routes/login.ts records the throttle slot in
    // login_send_log BEFORE the send is attempted (deliberate - see
    // reserveSendSlot's comment there), so a burnt slot and a delivered code
    // are the same login_send_log row, and the anti-enumeration rule means the
    // member sees the same 「已发送」 page either way. Until this table, the
    // only trace of a failed delivery was a stderr line - nothing durable that
    // a health check could read after the fact. The doctor's
    // login-delivery-health check (apps/openclaw-config/scripts/
    // openclaw-runtime-doctor-core.mjs) compares recent login_send_log
    // reservations against these rows, with no Feishu involved.
    //
    // - member_id NULLABLE: the normal writer (routes/login.ts's deliverCode)
    //   always knows the member, but the crash path (the delivery job threw
    //   before or during the member lookup) records a best-effort row with the
    //   member unknown. No default backfill question arises - the table starts
    //   empty.
    // - email_hash: the SAME sha256(`email:<lowercased>`) as
    //   login_send_log.key_hash (hashThrottleKey below), never the plaintext
    //   address - so the two tables join on it and neither is a list of
    //   guessed emails.
    // - ok + reason: reason is the SANITIZED explanation the notifier returned
    //   (or a fixed token like 'no_feishu_open_id' / 'job_threw'); the code
    //   itself must never appear here, same rule as every log line in
    //   routes/login.ts.
    // - Rows are written only for attempts at ACTIVE members (plus the
    //   crash path above). Addresses that match no member and revoked members
    //   write nothing: that is traffic a stranger controls, and rows for it
    //   would let anyone bury the real signal (same reasoning as
    //   routes/login.ts's DELIVERY_ALARM).
    // - Pruned by LoginDeliveryLogRepository.prune on the same 24h horizon as
    //   login_send_log, at the same write sites.
    //
    // IF NOT EXISTS, same precedent as the v11/v12/v13/v17/v18 steps above:
    // several of THIS file's own migration tests wind `user_version` back to an
    // earlier number while leaving table shapes at their latest, so this step
    // can legitimately meet a login_delivery_log that already exists. A real
    // v18 database never has one.
    db.exec(`
      CREATE TABLE IF NOT EXISTS login_delivery_log (
        id TEXT PRIMARY KEY,
        member_id TEXT REFERENCES members(id),
        email_hash TEXT NOT NULL,
        ok INTEGER NOT NULL CHECK(ok IN (0, 1)),
        reason TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS login_delivery_log_email_idx ON login_delivery_log(email_hash, created_at);
      CREATE INDEX IF NOT EXISTS login_delivery_log_created_idx ON login_delivery_log(created_at);
    `);
  },
  (db) => {
    // v20: Longbridge order ids are account-local identifiers. Multi-account
    // reconciliation therefore keys lifecycle identity by (owner_id,
    // external_order_id), not external_order_id globally. Historical NULL
    // owners are preserved for attribution recovery and protected by a
    // partial unique index; every fresh repository write uses an explicit
    // owner scope.
    const tableExists = db
      .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'official_paper_order_lifecycle'`)
      .get();
    if (!tableExists) {
      db.exec(`
        CREATE TABLE official_paper_order_lifecycle (
          id TEXT PRIMARY KEY,
          ticket_id TEXT,
          external_order_id TEXT,
          provider TEXT NOT NULL,
          environment TEXT NOT NULL,
          account_mode TEXT NOT NULL,
          symbol TEXT NOT NULL,
          asset_class TEXT NOT NULL,
          side TEXT NOT NULL,
          quantity REAL NOT NULL,
          limit_price REAL,
          broker_status TEXT NOT NULL,
          local_status TEXT NOT NULL,
          lifecycle_stage TEXT NOT NULL,
          submitted_at TEXT NOT NULL,
          last_observed_at TEXT NOT NULL,
          raw TEXT NOT NULL,
          notes TEXT NOT NULL,
          owner_id TEXT DEFAULT '__shared__',
          UNIQUE(owner_id, external_order_id)
        );
        CREATE INDEX official_paper_order_lifecycle_status_idx
          ON official_paper_order_lifecycle(symbol, lifecycle_stage, last_observed_at);
        CREATE INDEX official_paper_order_lifecycle_owner_idx
          ON official_paper_order_lifecycle(owner_id, lifecycle_stage, submitted_at);
        CREATE UNIQUE INDEX official_paper_order_lifecycle_legacy_external_idx
          ON official_paper_order_lifecycle(external_order_id) WHERE owner_id IS NULL;
      `);
      return;
    }

    db.exec(`
      CREATE TABLE official_paper_order_lifecycle_v20 (
        id TEXT PRIMARY KEY,
        ticket_id TEXT,
        external_order_id TEXT,
        provider TEXT NOT NULL,
        environment TEXT NOT NULL,
        account_mode TEXT NOT NULL,
        symbol TEXT NOT NULL,
        asset_class TEXT NOT NULL,
        side TEXT NOT NULL,
        quantity REAL NOT NULL,
        limit_price REAL,
        broker_status TEXT NOT NULL,
        local_status TEXT NOT NULL,
        lifecycle_stage TEXT NOT NULL,
        submitted_at TEXT NOT NULL,
        last_observed_at TEXT NOT NULL,
        raw TEXT NOT NULL,
        notes TEXT NOT NULL,
        owner_id TEXT DEFAULT '__shared__',
        UNIQUE(owner_id, external_order_id)
      );
      INSERT INTO official_paper_order_lifecycle_v20
        (id, ticket_id, external_order_id, provider, environment, account_mode, symbol, asset_class,
         side, quantity, limit_price, broker_status, local_status, lifecycle_stage, submitted_at,
         last_observed_at, raw, notes, owner_id)
      SELECT
        id, ticket_id, external_order_id, provider, environment, account_mode, symbol, asset_class,
        side, quantity, limit_price, broker_status, local_status, lifecycle_stage, submitted_at,
        last_observed_at, raw, notes, owner_id
      FROM official_paper_order_lifecycle;
      DROP TABLE official_paper_order_lifecycle;
      ALTER TABLE official_paper_order_lifecycle_v20 RENAME TO official_paper_order_lifecycle;
      CREATE INDEX official_paper_order_lifecycle_status_idx
        ON official_paper_order_lifecycle(symbol, lifecycle_stage, last_observed_at);
      CREATE INDEX official_paper_order_lifecycle_owner_idx
        ON official_paper_order_lifecycle(owner_id, lifecycle_stage, submitted_at);
      CREATE UNIQUE INDEX official_paper_order_lifecycle_legacy_external_idx
        ON official_paper_order_lifecycle(external_order_id) WHERE owner_id IS NULL;
    `);
  },
  (db) => {
    // v21: shared news remains immutable circle evidence. These rows add the
    // owner-scoped decision layer and one structured daily brief per member.
    // Evaluation rows are deliberately retained even below the display
    // threshold so a later audit can explain why an event was archived.
    db.exec(`
      CREATE TABLE IF NOT EXISTS news_decision_evaluations (
        event_id TEXT NOT NULL REFERENCES news_events(id) ON DELETE CASCADE,
        owner_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
        relevance_score INTEGER NOT NULL CHECK(relevance_score BETWEEN 0 AND 100),
        materiality_score INTEGER NOT NULL CHECK(materiality_score BETWEEN 0 AND 100),
        direction TEXT NOT NULL CHECK(direction IN ('bullish','bearish','mixed','unclear')),
        confidence TEXT NOT NULL CHECK(confidence IN ('low','medium','high')),
        affected_symbols TEXT NOT NULL DEFAULT '[]',
        matched_reasons TEXT NOT NULL DEFAULT '[]',
        why_shown TEXT NOT NULL DEFAULT '',
        decision_hint TEXT NOT NULL CHECK(decision_hint IN ('action','watch','quiet')),
        engine_version TEXT NOT NULL,
        evaluated_at TEXT NOT NULL,
        PRIMARY KEY(event_id, owner_id)
      );
      CREATE INDEX IF NOT EXISTS news_decision_owner_rank_idx
        ON news_decision_evaluations(owner_id, relevance_score DESC, materiality_score DESC, evaluated_at DESC);

      CREATE TABLE IF NOT EXISTS decision_briefs (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
        market_date TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('action','watch','quiet')),
        headline TEXT NOT NULL,
        summary TEXT NOT NULL,
        confidence TEXT NOT NULL CHECK(confidence IN ('low','medium','high')),
        data_as_of TEXT,
        source_health_json TEXT NOT NULL DEFAULT '{}',
        degraded_reasons_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        UNIQUE(owner_id, market_date)
      );
      CREATE INDEX IF NOT EXISTS decision_briefs_owner_time_idx
        ON decision_briefs(owner_id, market_date DESC, created_at DESC);

      CREATE TABLE IF NOT EXISTS decision_brief_items (
        id TEXT PRIMARY KEY,
        brief_id TEXT NOT NULL REFERENCES decision_briefs(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK(kind IN ('event','risk','todo')),
        rank INTEGER NOT NULL CHECK(rank >= 0),
        title TEXT NOT NULL,
        why_shown TEXT NOT NULL DEFAULT '',
        affected_symbols_json TEXT NOT NULL DEFAULT '[]',
        direction TEXT CHECK(direction IS NULL OR direction IN ('bullish','bearish','mixed','unclear')),
        confidence TEXT NOT NULL CHECK(confidence IN ('low','medium','high')),
        action_hint TEXT NOT NULL DEFAULT '',
        evidence_refs_json TEXT NOT NULL DEFAULT '[]',
        UNIQUE(brief_id, kind, rank)
      );
      CREATE INDEX IF NOT EXISTS decision_brief_items_brief_idx
        ON decision_brief_items(brief_id, kind, rank);

      CREATE TABLE IF NOT EXISTS decision_brief_deliveries (
        id TEXT PRIMARY KEY,
        brief_id TEXT NOT NULL,
        owner_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
        market_date TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('generated','sent','skipped','failed')),
        message_id TEXT,
        reason TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS decision_brief_deliveries_owner_date_idx
        ON decision_brief_deliveries(owner_id, market_date, created_at DESC);
      CREATE INDEX IF NOT EXISTS decision_brief_deliveries_failure_idx
        ON decision_brief_deliveries(status, created_at DESC);
    `);
  },
  (db) => {
    // v22: editing a thesis creates a new version and keeps an explicit link
    // to the thesis it replaces. The old row and its append-only judgments
    // remain untouched; callers mark the old row superseded atomically when
    // they insert the replacement.
    const columns = db.prepare(`PRAGMA table_info(theses)`).all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "supersedes_id")) {
      db.exec(`ALTER TABLE theses ADD COLUMN supersedes_id TEXT REFERENCES theses(id);`);
    }
    db.exec(`CREATE INDEX IF NOT EXISTS theses_supersedes_idx ON theses(supersedes_id);`);
  }
];

export function migrate(db: DatabaseSync): void {
  let version = getSchemaVersion(db);
  while (version < MIGRATIONS.length) {
    const entry = MIGRATIONS[version];
    if (!entry) {
      throw new Error(`Missing migration step for schema version ${version}`);
    }
    const run = typeof entry === "function" ? entry : entry.run;
    const needsForeignKeysOff = typeof entry === "function" ? false : entry.needsForeignKeysOff;

    // PRAGMA foreign_keys is documented to be a no-op once a transaction is
    // open, so a step that needs it toggled (table-rebuild steps: DROP a
    // table other tables hold FK references to) must flip it HERE, outside
    // the BEGIN/COMMIT below - and flip it back after the transaction ends,
    // on both the success and failure paths, so a later step never
    // inherits a disabled pragma.
    if (needsForeignKeysOff) {
      db.exec("PRAGMA foreign_keys = OFF;");
    }
    try {
      db.exec("BEGIN");
      try {
        run(db);
        db.exec(`PRAGMA user_version = ${version + 1}`);
        db.exec("COMMIT");
      } catch (error) {
        // The ROLLBACK itself can fail (e.g. the step already ended the transaction, or the
        // connection is in a bad state) - if it throws here, that secondary failure must never
        // replace `error` (the actual root cause an operator needs to see and act on) in what
        // propagates out of migrate().
        try {
          db.exec("ROLLBACK");
        } catch {
          // Ignore: best-effort only, `error` below is what matters.
        }
        throw error;
      }
    } finally {
      if (needsForeignKeysOff) {
        db.exec("PRAGMA foreign_keys = ON;");
      }
    }
    version += 1;
  }
}

export class AuditLogRepository {
  constructor(private readonly db: DatabaseSync) {}

  write(category: string, action: string, payload: unknown): string {
    const id = createId("audit");
    this.db
      .prepare(`
        INSERT INTO audit_log (id, category, action, payload, created_at)
        VALUES (?, ?, ?, ?, ?)
      `)
      .run(id, category, action, toJson(payload), Date.now());
    return id;
  }
}

// v17 (C1): who the report belongs to. `ownerId` is carried here rather than
// on the `ExecutionReport` domain type because it is a storage-attribution
// fact, not part of the report's content - and because a row may legitimately
// have NO owner (see the v17 migration's backfill decision: history that
// predates per-member accounts stays unattributed instead of being assigned a
// fabricated owner).
//
// N2 (2026-07-28 verifier): the field is REQUIRED, not optional. It used to be
// `ownerId?: string | null`, and reconcile-official-paper-orders.mjs's writer
// simply never passed it - which typechecked, wrote NULL, and made a
// reconciled REAL fill invisible on its own owner's weekly §3.3 section (it
// surfaced only inside the anonymous "未按成员归属" count). An unstamped row is
// unattributable forever: nothing downstream can recover who placed the order.
// So "no owner" now has to be WRITTEN as `ownerId: null` - an explicit
// statement that this row belongs to nobody.
//
// G5 (2026-07-28 round 4) - correcting what this paragraph used to claim. It
// said "forgetting the field is a compile error instead of a silent orphan",
// which was true only for the TypeScript caller (broker-executor) that had
// never forgotten it. The caller that DID forget is a .mjs script in
// apps/openclaw-config, a directory no compiler read at all: it had no
// package.json and no tsconfig, so `pnpm typecheck` skipped it entirely. The
// required field could not have stopped that omission, and the comment saying
// otherwise is exactly the kind of claim that made the defect look fixed.
// What enforces it for that caller now is
// apps/openclaw-config/scripts/check-repository-writes.mjs (that directory's
// `pnpm typecheck`), which resolves this type at the .mjs call site and fails
// on a missing required property - see its header for what it does not cover.
export type OwnedExecutionReport = ExecutionReport & { ownerId: string | null };

export class ExecutionReportRepository {
  constructor(private readonly db: DatabaseSync) {}

  save(report: OwnedExecutionReport): void {
    this.db
      .prepare(`
        INSERT OR REPLACE INTO execution_reports
        (id, category, title, body, metadata, created_at, owner_id)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        report.id,
        report.category,
        report.title,
        report.body,
        toJson(report.metadata),
        report.createdAt,
        report.ownerId ?? null
      );
  }

  listRecent(limit = 50, categories?: ExecutionReport["category"][]): Array<ExecutionReport & { ownerId: string | null }> {
    const rows = categories && categories.length > 0
      ? (this.db
          .prepare(`
            SELECT * FROM execution_reports
            WHERE category IN (${categories.map(() => "?").join(", ")})
            ORDER BY created_at DESC
            LIMIT ?
          `)
          .all(...categories, limit) as Array<Record<string, unknown>>)
      : (this.db
          .prepare(`SELECT * FROM execution_reports ORDER BY created_at DESC LIMIT ?`)
          .all(limit) as Array<Record<string, unknown>>);

    return rows.map((row) => ({
      id: String(row.id),
      category: String(row.category) as ExecutionReport["category"],
      title: String(row.title),
      body: String(row.body),
      metadata: fromJson<Record<string, unknown>>(String(row.metadata)) as ExecutionReport["metadata"],
      createdAt: String(row.created_at),
      ownerId: row.owner_id === null || row.owner_id === undefined ? null : String(row.owner_id)
    }));
  }
}

export class OfficialPaperOrderLifecycleRepository {
  constructor(private readonly db: DatabaseSync) {}

  // Upsert by account-scoped external_order_id: structurally requires a REAL
  // external order id (part of the ON CONFLICT key below), so - unlike the domain type,
  // which widened externalOrderId to optional for the pre-broker-call
  // "submitting" row (see insertSubmitting below) - this method's own
  // parameter re-narrows it back to required.
  save(record: OfficialPaperOrderLifecycle & { externalOrderId: string }): void {
    this.db
      .prepare(`
        INSERT INTO official_paper_order_lifecycle
        (id, ticket_id, external_order_id, provider, environment, account_mode, symbol, asset_class,
         side, quantity, limit_price, broker_status, local_status, lifecycle_stage, submitted_at,
         last_observed_at, raw, notes, owner_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(owner_id, external_order_id) DO UPDATE SET
          -- Protect an already-assigned ticket_id: an existing non-null value
          -- WINS, and an incoming value only fills a currently-null one. The
          -- reverse direction (excluded first) was audit finding #2 - a later
          -- same-order upsert carrying a guessed/wrong ticket overwrote the
          -- authoritative one. Task 5 rerouted reconcile off this method, but
          -- it stays a public repository upsert, so the safe direction is
          -- pinned here (plan Global Constraint: 永不覆盖已有非空 ticket_id).
          ticket_id = COALESCE(official_paper_order_lifecycle.ticket_id, excluded.ticket_id),
          provider = excluded.provider,
          environment = excluded.environment,
          account_mode = excluded.account_mode,
          symbol = excluded.symbol,
          asset_class = excluded.asset_class,
          side = excluded.side,
          quantity = excluded.quantity,
          limit_price = COALESCE(excluded.limit_price, official_paper_order_lifecycle.limit_price),
          broker_status = excluded.broker_status,
          local_status = excluded.local_status,
          lifecycle_stage = excluded.lifecycle_stage,
          submitted_at = official_paper_order_lifecycle.submitted_at,
          last_observed_at = excluded.last_observed_at,
          raw = excluded.raw,
          notes = excluded.notes
      `)
      .run(
        record.id,
        record.ticketId ?? null,
        record.externalOrderId,
        record.provider,
        record.environment,
        record.accountMode,
        record.symbol,
        record.assetClass,
        record.side,
        record.quantity,
        record.limitPrice ?? null,
        record.brokerStatus,
        record.localStatus,
        record.lifecycleStage,
        record.submittedAt,
        record.lastObservedAt,
        toJson(record.raw ?? null),
        toJson(record.notes),
        record.ownerId ?? "__shared__"
      );
  }

  listRecent(limit = 50): OfficialPaperOrderLifecycle[] {
    const rows = this.db
      .prepare(`SELECT * FROM official_paper_order_lifecycle ORDER BY last_observed_at DESC LIMIT ?`)
      .all(limit) as Array<Record<string, unknown>>;

    return rows.map(mapOfficialPaperOrderLifecycle);
  }

  // ---- Phase 6 Task 4 additions (2026-07-15 plan): record-before-execute ----
  // These five methods are the ENTIRE surface broker-executor's /v1/tickets
  // handler needs for its new sequence; none of them touch `.save()` above
  // (still the finalized-real-order upsert path other callers may use). All
  // are keyed by `ticket_id`, not `external_order_id` - deliberately, since
  // the whole point is that a row can exist (and be looked up) before any
  // external_order_id is known.

  // Idempotency lookup (Global Constraint ③): the executor derives
  // `ticket_prop_<proposalId>` BEFORE touching the proposals table at all, and
  // checks this first - a hit means "already recorded, do not re-execute",
  // regardless of what the proposal's own status column says.
  getByTicketId(ticketId: string): OfficialPaperOrderLifecycle | null {
    const row = this.db
      .prepare(`SELECT * FROM official_paper_order_lifecycle WHERE ticket_id = ? LIMIT 1`)
      .get(ticketId) as Record<string, unknown> | undefined;

    return row ? mapOfficialPaperOrderLifecycle(row) : null;
  }

  // Global Constraint ⑤: INSERT the 'submitting' row BEFORE the broker call.
  // `id` is the ticket id itself (not `lb_order_<externalOrderId>` - that
  // scheme, still used by `.save()`, is unavailable here precisely because no
  // external_order_id exists yet), so it is also naturally the row this
  // method's siblings below re-fetch/update by ticket id.
  insertSubmitting(input: {
    ticketId: string;
    ownerId: string;
    symbol: string;
    assetClass: EquityAssetClass;
    side: OrderSide;
    quantity: number;
    limitPrice?: number;
    submittedAt: string;
  }): void {
    this.db
      .prepare(`
        INSERT INTO official_paper_order_lifecycle
        (id, ticket_id, external_order_id, provider, environment, account_mode, symbol, asset_class,
         side, quantity, limit_price, broker_status, local_status, lifecycle_stage, submitted_at,
         last_observed_at, raw, notes, owner_id)
        VALUES (?, ?, NULL, 'longbridge-paper', 'paper', 'paper', ?, ?, ?, ?, ?, 'pending_submission', 'pending', 'submitting', ?, ?, 'null', '[]', ?)
      `)
      .run(
        input.ticketId,
        input.ticketId,
        input.symbol,
        input.assetClass,
        input.side,
        input.quantity,
        input.limitPrice ?? null,
        input.submittedAt,
        input.submittedAt,
        input.ownerId
      );
  }

  // Global Constraint ⑥ (throw/timeout branch): the CLI call failed but the
  // order MAY have reached the broker - stage becomes 'submit_unconfirmed',
  // deliberately NOT 'rejected'/'failed' (Task 5's reconciliation is what
  // adjudicates it later against the broker's own order list).
  markSubmitUnconfirmed(ticketId: string, notes: string[], observedAt: string): void {
    const result = this.db
      .prepare(`
        UPDATE official_paper_order_lifecycle
        SET lifecycle_stage = 'submit_unconfirmed', local_status = 'pending',
            broker_status = 'unconfirmed', notes = ?, last_observed_at = ?
        WHERE ticket_id = ?
      `)
      .run(toJson(notes), observedAt, ticketId);

    if (Number(result.changes) === 0) {
      throw new Error(`No lifecycle row found for ticket ${ticketId} to mark submit_unconfirmed.`);
    }
  }

  // Global Constraint ⑦ (success branch): fills in what the broker call
  // revealed. Still matched by ticket_id (not external_order_id - that column
  // is exactly what this call is populating for the first time on this row).
  finalizeExecution(ticketId: string, input: {
    externalOrderId: string;
    brokerStatus: string;
    localStatus: ExecutionResultStatus;
    lifecycleStage: OfficialPaperOrderLifecycleStage;
    limitPrice?: number;
    raw?: JsonValue;
    notes: string[];
    observedAt: string;
  }): void {
    const result = this.db
      .prepare(`
        UPDATE official_paper_order_lifecycle
        SET external_order_id = ?, broker_status = ?, local_status = ?, lifecycle_stage = ?,
            limit_price = COALESCE(?, limit_price), raw = ?, notes = ?, last_observed_at = ?
        WHERE ticket_id = ?
      `)
      .run(
        input.externalOrderId,
        input.brokerStatus,
        input.localStatus,
        input.lifecycleStage,
        input.limitPrice ?? null,
        toJson(input.raw ?? null),
        toJson(input.notes),
        input.observedAt,
        ticketId
      );

    if (Number(result.changes) === 0) {
      throw new Error(`No lifecycle row found for ticket ${ticketId} to finalize.`);
    }
  }

  // Global Constraint ④ (budget gate, open-orders extension): the notional of
  // this owner's OWN still-open orders (stage IN submitting/accepted/pending -
  // i.e. not yet filled/cancelled/rejected/unconfirmed-resolved) - added to
  // the owner's current account exposure before the 10% budget check, so two
  // sequential 9.5% orders correctly trip the SECOND one instead of both
  // independently reading "under budget" against a stale account snapshot.
  // COALESCE(limit_price, 0): an order missing a limit price contributes zero
  // (there is no price to size notional from) rather than throwing - the
  // caller-side gate that requires a limit price before recording happens
  // upstream of this being called at all.
  sumOpenNotionalForOwner(ownerId: string, snapshotFetchedAt?: string): number {
    // "Open" = every non-terminal stage an order can occupy after it has been
    // sent but before it settles. This list MUST cover every stage
    // longbridge-paper.ts's mapBrokerStatusToStage / the reconcile mapper can
    // emit for a live order, or an order sitting in an uncovered stage becomes
    // invisible to the budget gate - which is exactly the double-commit window
    // audit finding #3 flags (a broker-side 'submitted'/'New' resting order is
    // neither in the account snapshot's market_value yet nor counted here).
    //   - submitting        : this executor's own record-before-execute insert
    //   - submitted          : broker acknowledged (New/WaitToNew/NotReported/...)
    //   - pending / accepted : partially filled / reconcile-observed working order
    //   - submit_unconfirmed : broker call errored/timed out - the order MAY
    //                          exist at the broker, so it is counted
    //                          conservatively (over-block beats double-commit).
    //   - unknown_broker_status : the broker-status mapper's fallback for an
    //                          unrecognized live status string - it is still
    //                          a resting order, just an unrecognized one, so
    //                          it is counted conservatively too (an unknown
    //                          status might be a live resting order); FIX 3
    //                          - previously missing from this list, which
    //                          reopened the exact audit finding #3
    //                          double-commit window this method exists to
    //                          close, just for a different unmapped status.
    // Terminal stages cancelled/rejected/expired/unknown are excluded. Filled
    // rows are counted only when first observed as filled at/after the
    // snapshot used by the caller. Reconcile deliberately preserves that
    // first-filled timestamp on later identical Filled observations; the next
    // snapshot therefore absorbs the fill exactly once instead of every poll
    // moving the row back into this conservative pre-refresh window.
    const rows = snapshotFetchedAt
      ? this.db.prepare(`
        SELECT quantity, limit_price
        FROM official_paper_order_lifecycle
        WHERE owner_id = ?
          AND (
            lifecycle_stage IN ('submitting', 'submitted', 'accepted', 'pending', 'submit_unconfirmed', 'unknown_broker_status')
            OR (lifecycle_stage = 'filled' AND COALESCE(last_observed_at, submitted_at) >= ?)
          )
      `).all(ownerId, snapshotFetchedAt) as Array<{ quantity: unknown; limit_price: unknown }>
      : this.db.prepare(`
        SELECT quantity, limit_price
        FROM official_paper_order_lifecycle
        WHERE owner_id = ?
          AND lifecycle_stage IN ('submitting', 'submitted', 'accepted', 'pending', 'submit_unconfirmed', 'unknown_broker_status')
      `)
      .all(ownerId) as Array<{ quantity: unknown; limit_price: unknown }>;

    let total = 0;
    for (const row of rows) {
      const quantity = Number(row.quantity);
      const price = Number(row.limit_price);
      // Reconciled broker/orphan orders do not pass through the proposal's
      // limit-price gate. If one is live but unpriced, treating it as $0 would
      // authorize more risk against an unknowable commitment. NaN is an
      // intentional untrusted sentinel: risk.ts rejects non-finite facts.
      if (!Number.isFinite(quantity) || quantity <= 0 || !Number.isFinite(price) || price <= 0) {
        return Number.NaN;
      }
      total += quantity * price;
      if (!Number.isFinite(total)) return Number.NaN;
    }
    return total;
  }

  // FIX 1 (2026-07 adversarial audit, order-splitting naked short): risk.ts's
  // paper-sell exemption is gated on the held quantity read from the latest
  // official_paper_snapshots row - which does NOT yet reflect the owner's own
  // RESTING sell orders. Without this deduction, hold 100 -> sell A 100
  // (exempt, resting) -> sell B 100 still reads held=100 -> also exempt ->
  // account net short 100 with zero risk flags. The caller (broker-executor's
  // ticket handler) subtracts this sum from the snapshot's held quantity
  // (floored at 0) before handing heldQuantityForSymbol to evaluateRisk.
  //
  // Same non-terminal stage set as sumOpenNotionalForOwner above, INCLUDING
  // 'unknown_broker_status' - an unrecognized live status may still be a
  // resting sell, so it is counted conservatively (over-block beats a naked
  // short). Symbol matching applies normalizeSymbol to BOTH sides (defense
  // in depth for FIX 2's bare-vs-Longbridge-suffixed symbol mismatch:
  // 'TSLA' and 'TSLA.US' are the same instrument), which is why the
  // per-symbol filter runs in TS rather than in the SQL WHERE clause.
  sumOpenSellQuantityForOwnerSymbol(ownerId: string, symbol: string, snapshotFetchedAt?: string): number {
    const targetSymbol = normalizeSymbol(symbol);
    const rows = snapshotFetchedAt
      ? this.db.prepare(`
        SELECT symbol, quantity
        FROM official_paper_order_lifecycle
        WHERE owner_id = ?
          AND side = 'sell'
          AND (
            lifecycle_stage IN ('submitting', 'submitted', 'accepted', 'pending', 'submit_unconfirmed', 'unknown_broker_status')
            OR (lifecycle_stage = 'filled' AND COALESCE(last_observed_at, submitted_at) >= ?)
          )
      `).all(ownerId, snapshotFetchedAt) as Array<{ symbol: unknown; quantity: unknown }>
      : this.db.prepare(`
        SELECT symbol, quantity
        FROM official_paper_order_lifecycle
        WHERE owner_id = ?
          AND side = 'sell'
          AND lifecycle_stage IN ('submitting', 'submitted', 'accepted', 'pending', 'submit_unconfirmed', 'unknown_broker_status')
      `)
      .all(ownerId) as Array<{ symbol: unknown; quantity: unknown }>;

    let sum = 0;
    for (const row of rows) {
      if (normalizeSymbol(String(row.symbol ?? "")) !== targetSymbol) {
        continue;
      }
      const quantity = Number(row.quantity);
      if (Number.isFinite(quantity) && quantity > 0) {
        sum += quantity;
      }
    }
    return sum;
  }

  // Server-side dailyNewRiskPercent/openIdeas inputs (plan: "metadata 风险参数
  // 不再信 body verbatim...服务端算（当日 lifecycle 计数）") - counts today's
  // lifecycle rows for this owner (any stage: a rejected/failed attempt still
  // used up part of today's risk budget) rather than trusting anything the
  // HTTP caller claims about how many ideas are already open today.
  countSubmittedTodayForOwner(ownerId: string, dayStartIso: string): number {
    const row = this.db
      .prepare(`
        SELECT COUNT(*) AS c
        FROM official_paper_order_lifecycle
        WHERE owner_id = ? AND submitted_at >= ?
      `)
      .get(ownerId, dayStartIso) as { c: number } | undefined;

    return Number(row?.c ?? 0);
  }
}

export interface NotificationTarget {
  channel: string;
  targetType: "open_id" | "chat_id";
  targetId: string;
  source: string;
  updatedAt: number;
}

export class NotificationTargetRepository {
  constructor(private readonly db: DatabaseSync) {}

  save(target: NotificationTarget): void {
    this.db
      .prepare(`
        INSERT INTO notification_targets (channel, target_type, target_id, source, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(channel) DO UPDATE SET
          target_type = excluded.target_type,
          target_id = excluded.target_id,
          source = excluded.source,
          updated_at = excluded.updated_at
      `)
      .run(target.channel, target.targetType, target.targetId, target.source, target.updatedAt);
  }

  get(channel: string): NotificationTarget | null {
    const row = this.db
      .prepare(`SELECT * FROM notification_targets WHERE channel = ? LIMIT 1`)
      .get(channel) as Record<string, unknown> | undefined;

    if (!row) {
      return null;
    }

    return {
      channel: String(row.channel),
      targetType: String(row.target_type) as NotificationTarget["targetType"],
      targetId: String(row.target_id),
      source: String(row.source),
      updatedAt: Number(row.updated_at)
    };
  }
}

export class MemberRepository {
  constructor(private readonly db: DatabaseSync) {}

  upsert(m: Member): void {
    this.db
      .prepare(`
        INSERT INTO members
        (id, email, feishu_open_id, display_name, risk_tags, stock_tags, show_performance, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          email = excluded.email,
          feishu_open_id = excluded.feishu_open_id,
          display_name = excluded.display_name,
          risk_tags = excluded.risk_tags,
          stock_tags = excluded.stock_tags,
          show_performance = excluded.show_performance,
          status = excluded.status
      `)
      .run(
        m.id,
        m.email,
        m.feishuOpenId ?? null,
        m.displayName,
        toJson(m.riskTags),
        toJson(m.stockTags),
        m.showPerformance ? 1 : 0,
        m.status,
        m.createdAt
      );
  }

  getByEmail(email: string): Member | null {
    const row = this.db
      .prepare(`SELECT * FROM members WHERE email = ? LIMIT 1`)
      .get(email) as Record<string, unknown> | undefined;

    return row ? mapMember(row) : null;
  }

  getByFeishuOpenId(openId: string): Member | null {
    const row = this.db
      .prepare(`SELECT * FROM members WHERE feishu_open_id = ? LIMIT 1`)
      .get(openId) as Record<string, unknown> | undefined;

    return row ? mapMember(row) : null;
  }

  // Task 3.2 (identity + member management CLI) addition: neither of the
  // above lookups is keyed by id, but the CLI's `revoke` command needs to
  // fetch-then-preserve-other-fields before round-tripping through `upsert`
  // (upsert overwrites every column, so a partial object would silently drop
  // the other fields). Not a schema/DDL change - `members.id` is already the
  // PRIMARY KEY - just a read this repository didn't previously expose.
  getById(id: string): Member | null {
    const row = this.db
      .prepare(`SELECT * FROM members WHERE id = ? LIMIT 1`)
      .get(id) as Record<string, unknown> | undefined;

    return row ? mapMember(row) : null;
  }

  listActive(): Member[] {
    const rows = this.db
      .prepare(`SELECT * FROM members WHERE status = 'active' ORDER BY created_at ASC`)
      .all() as Array<Record<string, unknown>>;

    return rows.map(mapMember);
  }

  // Task 3.2 addition: the member-management CLI's `list` command is an
  // admin-facing view - it must show revoked members too (otherwise
  // confirming a `revoke` actually took effect requires reaching for raw
  // SQL), unlike `listActive`, which is the "who can this resolve to"
  // production-path read used by identity resolution / rule ownership checks.
  listAll(): Member[] {
    const rows = this.db
      .prepare(`SELECT * FROM members ORDER BY created_at ASC`)
      .all() as Array<Record<string, unknown>>;

    return rows.map(mapMember);
  }
}

export class ApiTokenRepository {
  constructor(private readonly db: DatabaseSync) {}

  issue(memberId: string, label: string): { id: string; token: string } {
    const id = createId("token");
    const token = randomBytes(32).toString("base64url");
    const tokenHash = hashToken(token);

    this.db
      .prepare(`
        INSERT INTO api_tokens (id, member_id, token_hash, label, revoked_at, created_at)
        VALUES (?, ?, ?, ?, NULL, ?)
      `)
      .run(id, memberId, tokenHash, label, nowIso());

    return { id, token };
  }

  verify(token: string): Member | null {
    const tokenHash = hashToken(token);
    const row = this.db
      .prepare(`
        SELECT members.*
        FROM api_tokens
        JOIN members ON members.id = api_tokens.member_id
        WHERE api_tokens.token_hash = ?
          AND api_tokens.revoked_at IS NULL
          AND members.status = 'active'
        LIMIT 1
      `)
      .get(tokenHash) as Record<string, unknown> | undefined;

    return row ? mapMember(row) : null;
  }

  // Task 3.2 addition: the return value (previously void) lets callers - the
  // member-management CLI's `token revoke` in particular - tell "revoked a
  // real token" apart from "no row matched this id" (`changes === 0`)
  // without a separate existence-check query. No existing caller inspected
  // the old void return, so this widening is backward compatible.
  revoke(tokenId: string): { changes: number | bigint } {
    const result = this.db
      .prepare(`UPDATE api_tokens SET revoked_at = ? WHERE id = ?`)
      .run(nowIso(), tokenId);
    return { changes: result.changes };
  }
}

// ---------------------------------------------------------------------------
// Email-code login (v15): one-time codes + send throttling
// ---------------------------------------------------------------------------
//
// The storage half of apps/platform-app's self-hosted login (routes/login.ts).
// POLICY LIVES IN THE ROUTE, NOT HERE: code length/TTL, how many codes per
// window, the cooldown between sends, and every user-visible Chinese string
// are the route's business. This layer owns exactly three invariants:
//   1. the plaintext code is never written anywhere (buildLoginCodeHash),
//   2. a code is single-use, expiring, and attempt-limited (verify), and
//   3. throttle keys are stored hashed, never as plaintext emails/IPs.

/** Wrong guesses tolerated before a code is invalidated outright. */
export const LOGIN_CODE_MAX_ATTEMPTS = 5;

/** scrypt output length, bytes. */
const LOGIN_CODE_KEY_LENGTH = 32;

/**
 * Cryptographically-uniform 6-digit numeric code (`randomInt`, not
 * `Math.random`, and not `randomBytes % 1e6` - which would bias the low
 * values). Zero-padded, so "000042" is a legitimate code and the string form
 * is always exactly 6 characters.
 */
export function generateLoginCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

function scryptLoginCode(code: string, salt: Buffer): Buffer {
  return scryptSync(code, salt, LOGIN_CODE_KEY_LENGTH);
}

/**
 * Hashes a login code for storage as `scrypt:<saltB64url>:<keyB64url>`. See
 * the v15 migration comment for why this is scrypt-with-salt and not this
 * file's sha256 `hashToken` (a 6-digit code carries ~20 bits of entropy).
 */
export function buildLoginCodeHash(code: string): string {
  const salt = randomBytes(16);
  return `scrypt:${salt.toString("base64url")}:${scryptLoginCode(code, salt).toString("base64url")}`;
}

/**
 * Constant-time check of a candidate code against a stored hash. Returns
 * false (never throws) for a malformed/foreign hash format. The comparison
 * itself is `timingSafeEqual` so a near-miss code cannot be distinguished
 * from a wildly wrong one by response timing.
 */
export function loginCodeHashMatches(storedHash: string, code: string): boolean {
  const parts = storedHash.split(":");
  if (parts.length !== 3 || parts[0] !== "scrypt") {
    return false;
  }
  const [, saltB64, keyB64] = parts as [string, string, string];
  try {
    const expected = Buffer.from(keyB64, "base64url");
    if (expected.length !== LOGIN_CODE_KEY_LENGTH) {
      return false;
    }
    const actual = scryptLoginCode(code, Buffer.from(saltB64, "base64url"));
    return timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

export interface LoginCode {
  id: string;
  memberId: string;
  expiresAt: string;
  attempts: number;
  consumedAt?: string;
  invalidatedAt?: string;
  createdAt: string;
}

/**
 * Why a verification failed. The ROUTE deliberately collapses every one of
 * these into a single generic Chinese message - they exist for tests, audit
 * reasoning and (sanitized) logs, never to be shown to the person typing the
 * code, since telling an attacker "expired" vs "wrong" vs "no code at all"
 * leaks whether a code was ever sent to that member.
 */
export type LoginCodeFailureReason = "no_active_code" | "expired" | "too_many_attempts" | "mismatch";

export type LoginCodeVerifyResult =
  | { ok: true; code: LoginCode }
  | { ok: false; reason: LoginCodeFailureReason };

function mapLoginCode(row: Record<string, unknown>): LoginCode {
  return {
    id: String(row.id),
    memberId: String(row.member_id),
    expiresAt: String(row.expires_at),
    attempts: Number(row.attempts),
    ...(row.consumed_at ? { consumedAt: String(row.consumed_at) } : {}),
    ...(row.invalidated_at ? { invalidatedAt: String(row.invalidated_at) } : {}),
    createdAt: String(row.created_at)
  };
}

export class LoginCodeRepository {
  constructor(private readonly db: DatabaseSync) {}

  /**
   * Stores a freshly-generated code for `memberId`, first invalidating any
   * code that member still had outstanding - so a member never has two live
   * codes at once and re-requesting a code cannot be used to widen the guess
   * surface (5 attempts per code, not 5 per code times N live codes).
   *
   * `expiresAt` is caller-supplied (ProposalRepository's precedent): the TTL
   * policy belongs to the route, this layer only enforces whatever expiry it
   * was handed.
   */
  issue(input: { memberId: string; code: string; expiresAt: string; now?: string }): LoginCode {
    const now = input.now ?? nowIso();
    this.invalidateOutstanding(input.memberId, now);

    const id = createId("login_code");
    this.db
      .prepare(`
        INSERT INTO login_codes (id, member_id, code_hash, expires_at, attempts, consumed_at, invalidated_at, created_at)
        VALUES (?, ?, ?, ?, 0, NULL, NULL, ?)
      `)
      .run(id, input.memberId, buildLoginCodeHash(input.code), input.expiresAt, now);

    return this.getById(id) as LoginCode;
  }

  /**
   * Checks `code` against this member's single live code and, on success,
   * consumes it (single-use). Every failure path is also a state change where
   * it matters: an expired code is tombstoned, and the wrong-guess counter is
   * incremented - reaching LOGIN_CODE_MAX_ATTEMPTS invalidates the code
   * outright, so a later guess (even the CORRECT one) can no longer redeem it.
   */
  verify(input: { memberId: string; code: string; now?: string }): LoginCodeVerifyResult {
    const now = input.now ?? nowIso();
    const row = this.db
      .prepare(`
        SELECT * FROM login_codes
        WHERE member_id = ? AND consumed_at IS NULL AND invalidated_at IS NULL
        ORDER BY created_at DESC, rowid DESC
        LIMIT 1
      `)
      .get(input.memberId) as Record<string, unknown> | undefined;

    if (!row) {
      return { ok: false, reason: "no_active_code" };
    }

    const id = String(row.id);
    if (Date.parse(String(row.expires_at)) <= Date.parse(now)) {
      this.invalidateById(id, now);
      return { ok: false, reason: "expired" };
    }

    const attempts = Number(row.attempts);
    if (attempts >= LOGIN_CODE_MAX_ATTEMPTS) {
      // Defense in depth: the counter path below already invalidates on the
      // final wrong guess, so this is only reachable if a row was written by
      // something else (or an older build) without tombstoning.
      this.invalidateById(id, now);
      return { ok: false, reason: "too_many_attempts" };
    }

    if (!loginCodeHashMatches(String(row.code_hash), input.code)) {
      const nextAttempts = attempts + 1;
      if (nextAttempts >= LOGIN_CODE_MAX_ATTEMPTS) {
        this.db
          .prepare(`UPDATE login_codes SET attempts = ?, invalidated_at = ? WHERE id = ?`)
          .run(nextAttempts, now, id);
        return { ok: false, reason: "too_many_attempts" };
      }
      this.db.prepare(`UPDATE login_codes SET attempts = ? WHERE id = ?`).run(nextAttempts, id);
      return { ok: false, reason: "mismatch" };
    }

    this.db.prepare(`UPDATE login_codes SET consumed_at = ? WHERE id = ?`).run(now, id);
    return { ok: true, code: this.getById(id) as LoginCode };
  }

  getById(id: string): LoginCode | null {
    const row = this.db.prepare(`SELECT * FROM login_codes WHERE id = ? LIMIT 1`).get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? mapLoginCode(row) : null;
  }

  /** Tombstones every still-live code for a member (used on re-issue, and by
   * a future "sign me out everywhere"). */
  invalidateOutstanding(memberId: string, now: string = nowIso()): void {
    this.db
      .prepare(`
        UPDATE login_codes SET invalidated_at = ?
        WHERE member_id = ? AND consumed_at IS NULL AND invalidated_at IS NULL
      `)
      .run(now, memberId);
  }

  /** Deletes rows created before `before` (housekeeping - a consumed or
   * expired code has no reason to linger). */
  prune(before: string): void {
    this.db.prepare(`DELETE FROM login_codes WHERE created_at < ?`).run(before);
  }

  private invalidateById(id: string, now: string): void {
    this.db.prepare(`UPDATE login_codes SET invalidated_at = ? WHERE id = ?`).run(now, id);
  }
}

export type LoginThrottleScope = "email" | "ip";

/**
 * The send-throttle ledger. Deliberately dumb: it records attempts and
 * answers "how many since X" / "when was the last one" - the actual limits
 * (N per window, minimum gap between sends) live in routes/login.ts.
 *
 * Keys are lower-cased and stored as a sha256 of `<scope>:<key>` so the table
 * never becomes a list of email addresses somebody guessed at the login form.
 */
export class LoginThrottleRepository {
  constructor(private readonly db: DatabaseSync) {}

  record(scope: LoginThrottleScope, key: string, now: string = nowIso()): void {
    this.db
      .prepare(`INSERT INTO login_send_log (id, scope, key_hash, created_at) VALUES (?, ?, ?, ?)`)
      .run(createId("login_send"), scope, hashThrottleKey(scope, key), now);
  }

  countSince(scope: LoginThrottleScope, key: string, since: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS count FROM login_send_log WHERE scope = ? AND key_hash = ? AND created_at >= ?`)
      .get(scope, hashThrottleKey(scope, key), since) as { count: number };
    return Number(row.count);
  }

  lastSentAt(scope: LoginThrottleScope, key: string): string | null {
    const row = this.db
      .prepare(`SELECT created_at FROM login_send_log WHERE scope = ? AND key_hash = ? ORDER BY created_at DESC LIMIT 1`)
      .get(scope, hashThrottleKey(scope, key)) as { created_at: string } | undefined;
    return row ? String(row.created_at) : null;
  }

  prune(before: string): void {
    this.db.prepare(`DELETE FROM login_send_log WHERE created_at < ?`).run(before);
  }
}

function hashThrottleKey(scope: LoginThrottleScope, key: string): string {
  return hashToken(`${scope}:${key.trim().toLowerCase()}`);
}

/** One login_delivery_log row, mapped. See the v19 migration comment for what
 * each field means and why member_id can be null. */
export interface LoginDeliveryOutcome {
  id: string;
  memberId: string | null;
  emailHash: string;
  ok: boolean;
  reason: string | null;
  createdAt: string;
}

/** Defensive cap on the stored failure reason: the writer only ever passes
 * sanitized text, but a runaway upstream error message must not turn a health
 * ledger into a log dump. */
const LOGIN_DELIVERY_REASON_MAX_CHARS = 300;

/**
 * The delivery-outcome ledger for the email-code login (v19 migration above):
 * one row per delivery ATTEMPT at an active member, success or failure.
 * Written by routes/login.ts's background send; read (read-only, by raw SQL)
 * by the doctor's login-delivery-health check, which joins it against
 * login_send_log via the shared email hash - `emailHashFor` IS
 * hashThrottleKey('email', ...), exposed so the writer cannot drift from the
 * ledger it must join against.
 */
export class LoginDeliveryLogRepository {
  constructor(private readonly db: DatabaseSync) {}

  static emailHashFor(email: string): string {
    return hashThrottleKey("email", email);
  }

  record(input: { memberId: string | null; email: string; ok: boolean; reason?: string; now?: string }): void {
    const reason = input.reason?.slice(0, LOGIN_DELIVERY_REASON_MAX_CHARS) ?? null;
    this.db
      .prepare(`
        INSERT INTO login_delivery_log (id, member_id, email_hash, ok, reason, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      .run(
        createId("login_delivery"),
        input.memberId,
        LoginDeliveryLogRepository.emailHashFor(input.email),
        input.ok ? 1 : 0,
        reason,
        input.now ?? nowIso()
      );
  }

  listSince(since: string): LoginDeliveryOutcome[] {
    const rows = this.db
      .prepare(`SELECT * FROM login_delivery_log WHERE created_at >= ? ORDER BY created_at ASC`)
      .all(since) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      memberId: row.member_id === null || row.member_id === undefined ? null : String(row.member_id),
      emailHash: String(row.email_hash),
      ok: Number(row.ok) === 1,
      reason: row.reason === null || row.reason === undefined ? null : String(row.reason),
      createdAt: String(row.created_at)
    }));
  }

  prune(before: string): void {
    this.db.prepare(`DELETE FROM login_delivery_log WHERE created_at < ?`).run(before);
  }
}

// Input to ProposalRepository.create(): every Proposal field EXCEPT the ones
// the repository itself computes (id, approvalToken via createId; status
// always starts 'pending'; consumedAt/decidedAt/decidedBy/ticketId/outcome/
// cardMessageId all start unset - they are only ever written by the later
// state-transition methods below; createdAt via nowIso()). expiresAt is
// deliberately NOT omitted - the plan requires it as a caller-supplied,
// required field ("expires_at required"): Task 1 does not own the +24h
// computation policy (that lands with the CLI in Task 3), it only enforces
// that some expiry is always present. evidence/disciplineReport are widened
// back to optional (defaulting to `[]`) since most callers building a
// proposal from scratch have neither yet.
export type NewProposal = Omit<
  Proposal,
  | "id"
  | "status"
  | "approvalToken"
  | "consumedAt"
  | "decidedAt"
  | "decidedBy"
  | "ticketId"
  | "outcome"
  | "cardMessageId"
  | "createdAt"
  | "evidence"
  | "disciplineReport"
> & {
  evidence?: Proposal["evidence"];
  disciplineReport?: Proposal["disciplineReport"];
};

export type ProposalDecision = "approved" | "approved_half" | "rejected" | "expired";

export interface ConsumeApprovalInput {
  decision: ProposalDecision;
  decidedBy: string;
  decidedAt: string;
}

export interface ConsumeApprovalResult {
  consumed: boolean;
  proposal?: Proposal;
}

// Maps a consumeApproval `decision` to the `proposals.status` value it writes.
// Written as an explicit switch (not treated as an identity function even
// though today decision and status values happen to read the same) so a
// future divergence between the two vocabularies fails to compile instead of
// silently writing the wrong status.
function decisionToStatus(decision: ProposalDecision): ProposalStatus {
  switch (decision) {
    case "approved":
      return "approved";
    case "approved_half":
      return "approved_half";
    case "rejected":
      return "rejected";
    case "expired":
      return "expired";
    default: {
      const exhaustive: never = decision;
      throw new Error(`Unknown proposal decision: ${String(exhaustive)}`);
    }
  }
}

export class ProposalRepository {
  constructor(private readonly db: DatabaseSync) {}

  create(input: NewProposal): Proposal {
    if (!input.expiresAt) {
      throw new Error("Proposal.expiresAt is required.");
    }

    const id = createId("proposal");
    const approvalToken = createId("approval");
    const createdAt = nowIso();
    const evidence = input.evidence ?? [];
    const disciplineReport = input.disciplineReport ?? [];

    this.db
      .prepare(`
        INSERT INTO proposals
        (id, owner_id, symbol, side, quantity, order_type, limit_price, reason, evidence, strategy_ref,
         discipline_report, invalidation, stop_loss, budget_impact, confidence, status, approval_token,
         consumed_at, decided_at, decided_by, ticket_id, outcome, card_message_id, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?)
      `)
      .run(
        id,
        input.ownerId,
        input.symbol,
        input.side,
        input.quantity,
        input.orderType,
        input.limitPrice ?? null,
        input.reason,
        toJson(evidence),
        input.strategyRef ?? null,
        toJson(disciplineReport),
        input.invalidation ?? null,
        input.stopLoss ?? null,
        input.budgetImpact ?? null,
        input.confidence ?? null,
        approvalToken,
        createdAt,
        input.expiresAt
      );

    return {
      id,
      ownerId: input.ownerId,
      symbol: input.symbol,
      side: input.side,
      quantity: input.quantity,
      orderType: input.orderType,
      ...(input.limitPrice !== undefined ? { limitPrice: input.limitPrice } : {}),
      reason: input.reason,
      evidence,
      ...(input.strategyRef !== undefined ? { strategyRef: input.strategyRef } : {}),
      disciplineReport,
      ...(input.invalidation !== undefined ? { invalidation: input.invalidation } : {}),
      ...(input.stopLoss !== undefined ? { stopLoss: input.stopLoss } : {}),
      ...(input.budgetImpact !== undefined ? { budgetImpact: input.budgetImpact } : {}),
      ...(input.confidence !== undefined ? { confidence: input.confidence } : {}),
      status: "pending",
      approvalToken,
      createdAt,
      expiresAt: input.expiresAt
    };
  }

  getById(id: string): Proposal | null {
    const row = this.db
      .prepare(`SELECT * FROM proposals WHERE id = ? LIMIT 1`)
      .get(id) as Record<string, unknown> | undefined;

    return row ? mapProposal(row) : null;
  }

  getByToken(token: string): Proposal | null {
    const row = this.db
      .prepare(`SELECT * FROM proposals WHERE approval_token = ? LIMIT 1`)
      .get(token) as Record<string, unknown> | undefined;

    return row ? mapProposal(row) : null;
  }

  // THE single atomic status-transition channel (plan Global Constraint:
  // "approval_token 原子消费...唯一的状态跃迁通道") - approval-button clicks, the
  // CLI's approve/approve-half/reject, and the expiry sweep all route through
  // this one method, never write `status`/`consumed_at` directly. The UPDATE's
  // WHERE clause (`approval_token = ? AND consumed_at IS NULL`) is the whole
  // concurrency guarantee: SQLite executes one write at a time, so of any
  // number of callers racing to consume the same token, exactly one UPDATE
  // will find consumed_at still NULL and flip it (changes === 1); every other
  // racing caller's UPDATE matches zero rows (changes === 0) and gets
  // `{consumed:false}` back - a duplicate-consumption attempt, not an error.
  consumeApproval(token: string, input: ConsumeApprovalInput): ConsumeApprovalResult {
    const status = decisionToStatus(input.decision);
    const result = this.db
      .prepare(`
        UPDATE proposals
        SET status = ?, consumed_at = ?, decided_at = ?, decided_by = ?
        WHERE approval_token = ? AND consumed_at IS NULL
      `)
      .run(status, input.decidedAt, input.decidedAt, input.decidedBy, token);

    if (Number(result.changes) !== 1) {
      return { consumed: false };
    }

    const proposal = this.getByToken(token);
    return proposal ? { consumed: true, proposal } : { consumed: true };
  }

  // Idempotent: re-calling with the SAME ticketId after a proposal is already
  // marked executed with that ticketId is a no-op (the UPDATE just rewrites
  // the same values) - this matters because the broker-executor's
  // record-before-execute retry path (Task 4) may call this more than once
  // for the same successful execution. A DIFFERENT ticketId on an
  // already-executed proposal is refused loudly: a proposal is "one ticket at
  // most" (plan: "幂等键=proposal id（一提案至多一单）"), so silently
  // overwriting would hide a double-execution bug rather than surface it.
  markExecuted(id: string, ticketId: string): void {
    const existing = this.getById(id);
    if (!existing) {
      throw new Error(`Proposal ${id} not found.`);
    }
    if (existing.ticketId !== undefined && existing.ticketId !== ticketId) {
      throw new Error(
        `Proposal ${id} already executed with ticket ${existing.ticketId}; refusing to overwrite with ${ticketId}.`
      );
    }

    // outcome = NULL: on the reconcile un-stick path this proposal was
    // previously markFailed (outcome = '执行未确认（submit_unconfirmed）：...')
    // and is now proven executed - leaving that stale failure text would
    // permanently render "executed + failure reason" on the platform proposal
    // page. Harmless on the normal success path, where outcome is already
    // NULL; the un-stick execution report documents the correction itself.
    this.db
      .prepare(`UPDATE proposals SET status = 'executed', ticket_id = ?, outcome = NULL WHERE id = ?`)
      .run(ticketId, id);
  }

  markFailed(id: string, reason: string): void {
    const result = this.db
      .prepare(`UPDATE proposals SET status = 'failed', outcome = ? WHERE id = ?`)
      .run(reason, id);

    if (Number(result.changes) === 0) {
      throw new Error(`Proposal ${id} not found.`);
    }
  }

  // `nowIso` here is a caller-supplied comparison timestamp (the sweep's
  // "now"), not this module's `nowIso()` clock helper - it shadows that
  // import within this method's body only, which is safe because this
  // method never needs to call the clock itself.
  listPendingExpired(nowIso: string): Proposal[] {
    const rows = this.db
      .prepare(`SELECT * FROM proposals WHERE status = 'pending' AND expires_at <= ? ORDER BY expires_at ASC`)
      .all(nowIso) as Array<Record<string, unknown>>;

    return rows.map(mapProposal);
  }

  // THE 减半批准 rule, in one place. The 07-15 plan's Global Constraint fixes
  // it as `Math.max(1, Math.floor(quantity/2))` - explicitly including the
  // documented qty=1 case, which halves to 1 rather than to 0. It lives on
  // the repository (not in each caller) because there are now TWO deciders:
  // the CLI's `approve-half` (apps/openclaw-config/scripts/proposals.mjs)
  // and a Feishu button click (apps/platform-app/src/routes/
  // feishu-callback.ts). From this point on the row's `quantity` means "what
  // will actually be sent to the executor", not "originally requested"; the
  // pre-halving number stays recoverable from the audit_log row written at
  // creation time.
  applyHalfQuantity(id: string): number {
    const existing = this.getById(id);
    if (!existing) {
      throw new Error(`Proposal ${id} not found.`);
    }
    const halved = Math.max(1, Math.floor(existing.quantity / 2));
    this.db.prepare(`UPDATE proposals SET quantity = ? WHERE id = ?`).run(halved, id);
    return halved;
  }

  updateCardMessageId(id: string, messageId: string): void {
    const result = this.db
      .prepare(`UPDATE proposals SET card_message_id = ? WHERE id = ?`)
      .run(messageId, id);

    if (Number(result.changes) === 0) {
      throw new Error(`Proposal ${id} not found.`);
    }
  }

  // Phase 6 Task 3 (proposals.mjs's `list` command) addition - NOT a DDL
  // change (the plan's "DDL 冻结" only freezes the proposals TABLE shape,
  // already declared complete by Task 1; this is a plain read method on top
  // of it, same category as the pre-existing getById/getByToken/
  // listPendingExpired above). Added here rather than as raw SQL inside
  // proposals.mjs because every other CLI in this codebase (members.mjs's own
  // header comment) keeps SQL out of the CLI layer and routes it through a
  // repository instead.
  listByOwner(ownerId: string, status?: ProposalStatus): Proposal[] {
    const rows = status
      ? (this.db
          .prepare(`SELECT * FROM proposals WHERE owner_id = ? AND status = ? ORDER BY created_at DESC`)
          .all(ownerId, status) as Array<Record<string, unknown>>)
      : (this.db
          .prepare(`SELECT * FROM proposals WHERE owner_id = ? ORDER BY created_at DESC`)
          .all(ownerId) as Array<Record<string, unknown>>);

    return rows.map(mapProposal);
  }
}

export interface CircuitBreakerState {
  ownerId: string;
  pausedUntil: string;
  reason: string;
  weeklyLossPct?: number;
  trippedAt: string;
}

export interface TripCircuitBreakerInput {
  pausedUntil: string;
  reason: string;
  weeklyLossPct?: number;
}

export class CircuitBreakerRepository {
  constructor(private readonly db: DatabaseSync) {}

  getState(ownerId: string): CircuitBreakerState | null {
    const row = this.db
      .prepare(`SELECT * FROM circuit_breaker_state WHERE owner_id = ? LIMIT 1`)
      .get(ownerId) as Record<string, unknown> | undefined;

    return row ? mapCircuitBreakerState(row) : null;
  }

  // Upsert: one row per owner (owner_id is the PRIMARY KEY), so re-tripping
  // an already-paused owner (e.g. a later, worse weekly-loss reading) simply
  // replaces the prior pause window/reason/trippedAt rather than erroring.
  trip(ownerId: string, input: TripCircuitBreakerInput): void {
    const trippedAt = nowIso();
    this.db
      .prepare(`
        INSERT INTO circuit_breaker_state (owner_id, paused_until, reason, weekly_loss_pct, tripped_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(owner_id) DO UPDATE SET
          paused_until = excluded.paused_until,
          reason = excluded.reason,
          weekly_loss_pct = excluded.weekly_loss_pct,
          tripped_at = excluded.tripped_at
      `)
      .run(ownerId, input.pausedUntil, input.reason, input.weeklyLossPct ?? null, trippedAt);
  }

  // Deletes a stale (already-expired) pause row outright, rather than
  // leaving it around with a past paused_until - isPaused's own
  // `paused_until > now` check would already treat an expired row as "not
  // paused", but a stale row left in place would misreport the OWNER's last
  // trip reason/timestamp indefinitely to anything reading getState()
  // directly (e.g. a platform "last circuit trip" history view).
  clearIfExpired(ownerId: string, now: string): boolean {
    const result = this.db
      .prepare(`DELETE FROM circuit_breaker_state WHERE owner_id = ? AND paused_until <= ?`)
      .run(ownerId, now);

    return Number(result.changes) > 0;
  }

  isPaused(ownerId: string, now: string): boolean {
    const row = this.db
      .prepare(`SELECT 1 FROM circuit_breaker_state WHERE owner_id = ? AND paused_until > ? LIMIT 1`)
      .get(ownerId, now);

    return row !== undefined;
  }
}

// ---------------------------------------------------------------------------
// US/Eastern trading-day UTC boundary (Phase 8 Task 1, 2026-07-16 plan)
//
// Mirrors apps/openclaw-config/scripts/trading-schedule.mjs's PRIVATE
// (unexported) `nyUtcOffsetMinutes`/`nyMidnightUtcIso` helpers verbatim, rather
// than importing them: that script lives under apps/openclaw-config, and
// packages/shared-types is a dependency OF apps (not the reverse) - importing
// across that boundary would invert the dependency graph. trading-
// schedule.test.ts already pins the DST-crossing behavior this depends on
// (an EDT Monday: 00:00 America/New_York == 04:00Z, and an EST Monday: ==
// 05:00Z), and its PARITY_FUNCTION_NAMES check extracts both functions' text
// from this file and from the .mjs and compares them normalized, so editing
// either copy alone fails that suite.
//
// G5 (2026-07-28 round 4) corrected two things this paragraph used to say: it
// named `shiftDateLabel` as one of the mirrored helpers (this file has never
// had a copy of it - only the two named above), and it said drift "should be
// caught by keeping the two files' comments cross-referenced", which is not a
// mechanism. The executable parity check named above is.
//
// The boundary math: a `tradingDay` is a 'YYYY-MM-DD' US/Eastern CALENDAR
// date (e.g. from trading-schedule.mjs's `currentUsEasternTradingDay`).
// `usEasternTradingDayUtcRange` turns that label into the half-open UTC
// instant range [dayStart, nextDayStart) - dayStart is 00:00:00
// America/New_York on that date, nextDayStart is 00:00:00 America/New_York
// on the FOLLOWING calendar date. A row's `created_at` (an ISO-8601 UTC
// string, e.g. from `nowIso()`) "belongs to" that trading day iff
// `dayStart <= created_at < nextDayStart` - since both bounds and every
// `created_at` share the exact same fixed-width
// `YYYY-MM-DDTHH:mm:ss.sssZ` format, plain lexicographic string comparison
// (used directly in the SQL below) already matches chronological order with
// no need to parse either side back into a Date.
const NEW_YORK_TIMEZONE = "America/New_York";

function nyUtcOffsetMinutes(anchorDate: Date): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: NEW_YORK_TIMEZONE,
    timeZoneName: "shortOffset"
  }).formatToParts(anchorDate);
  const offsetLabel = parts.find((part) => part.type === "timeZoneName")?.value ?? "GMT+0";
  const match = /GMT([+-])(\d+)(?::(\d+))?/.exec(offsetLabel);
  if (!match) {
    return 0;
  }
  const sign = match[1] === "-" ? -1 : 1;
  const hours = Number(match[2]);
  const minutes = Number(match[3] ?? 0);
  return sign * (hours * 60 + minutes);
}

// UTC instant for 00:00:00 America/New_York on `dateLabel` ('YYYY-MM-DD').
//
// FIX 4 (DST off-by-one): this used to sample the NY UTC offset at NOON UTC
// of the target date - but local midnight (00:00) can be on the OTHER side
// of a DST transition than noon is. E.g. 2026-03-08 (spring forward at 2am
// EST -> 3am EDT, i.e. 07:00Z): local 00:00 that day is still EST (-5) =
// 05:00Z, but noon UTC (12:00Z, already past the 07:00Z transition) samples
// EDT (-4), wrongly producing 04:00Z. Fixed by sampling the offset at (an
// approximation of) the LOCAL-MIDNIGHT instant itself instead: first guess
// using the offset read at "00:00 UTC" (never more than ~14h from the true
// answer, so it lands on the correct side of the transition in all but a
// vanishingly narrow sliver), then re-read the offset AT that first-guess
// instant and recompute if it disagrees - this second pass corrects the rare
// case where the initial guess itself crossed the transition boundary.
function nyMidnightUtcIso(dateLabel: string): string {
  const utcMillisIfOffsetWereZero = Date.parse(`${dateLabel}T00:00:00Z`);
  const firstGuessOffsetMinutes = nyUtcOffsetMinutes(new Date(utcMillisIfOffsetWereZero));
  const firstGuessMs = utcMillisIfOffsetWereZero - firstGuessOffsetMinutes * 60000;
  const refinedOffsetMinutes = nyUtcOffsetMinutes(new Date(firstGuessMs));
  const finalMs = refinedOffsetMinutes === firstGuessOffsetMinutes
    ? firstGuessMs
    : utcMillisIfOffsetWereZero - refinedOffsetMinutes * 60000;
  return new Date(finalMs).toISOString();
}

// Next calendar date label, anchored at noon UTC before shifting - the same
// anchoring trick trading-schedule.mjs's `shiftDateLabel` uses, so this stays
// correct across any DST boundary (America/New_York is at most -5h from UTC,
// so a noon-UTC anchor never lands on the "wrong" calendar day in that zone).
function nextDateLabel(dateLabel: string): string {
  const anchor = new Date(`${dateLabel}T12:00:00Z`);
  anchor.setUTCDate(anchor.getUTCDate() + 1);
  const y = anchor.getUTCFullYear();
  const m = String(anchor.getUTCMonth() + 1).padStart(2, "0");
  const d = String(anchor.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function usEasternTradingDayUtcRange(tradingDay: string): { dayStart: string; nextDayStart: string } {
  return {
    dayStart: nyMidnightUtcIso(tradingDay),
    nextDayStart: nyMidnightUtcIso(nextDateLabel(tradingDay))
  };
}

// Input to ResearchTaskRepository.createIfWithinQuota(). `dailyLimit`
// defaults to 10 (plan Global Constraint: "配额每人每日 ≤10 次") - callers (the
// submit API, Task 3) are expected to omit it in production and only override
// it in tests that need to exercise the boundary without inserting 10 rows.
export interface CreateResearchTaskInput {
  ownerId: string;
  question: string;
  tradingDay: string;
  dailyLimit?: number;
}

export type CreateResearchTaskResult =
  | { ok: true; task: ResearchTask }
  | { ok: false; reason: "quota_exceeded"; used: number; limit: number };

// Input to ResearchTaskRepository.setResult() - the pipeline's (Task 2)
// terminal write. `status` is caller-supplied rather than hardcoded because
// the pipeline can finish in any of three terminal states (done/degraded/
// failed, per the plan's "runResearchPipeline...返回 {status:
// 'done'|'degraded'|'failed', ...}") - this method does not itself decide
// which.
export interface SetResearchTaskResultInput {
  status: ResearchTaskStatus;
  resultJson?: ResearchResult;
  confidence?: ResearchConfidence;
  title?: string;
  finishedAt: string;
  // Per-run search budget consumed (spec §0.4 "单次调研预算"): the pipeline
  // already returns `budgetSpent`; persisting it into the existing v3
  // `budget_spent` column (default 0) closes the loop so the trace shows the
  // real cost. Omitted → left unchanged (default 0), not zeroed.
  budgetSpent?: number;
}

export class ResearchTaskRepository {
  constructor(private readonly db: DatabaseSync) {}

  // Count of `ownerId`'s research_tasks rows whose created_at falls inside
  // `tradingDay`'s US/Eastern day boundary (see usEasternTradingDayUtcRange
  // above) - the read half of the daily-quota gate. Exposed standalone (not
  // just inlined into createIfWithinQuota) since Task 3's submit API needs
  // the SAME count to compose its 429 message ("今日研究配额已用完（used/limit）").
  countTodayForOwner(ownerId: string, tradingDay: string): number {
    const { dayStart, nextDayStart } = usEasternTradingDayUtcRange(tradingDay);
    const row = this.db
      .prepare(`
        SELECT COUNT(*) AS c FROM research_tasks
        WHERE owner_id = ? AND created_at >= ? AND created_at < ?
      `)
      .get(ownerId, dayStart, nextDayStart) as { c: number } | undefined;

    return Number(row?.c ?? 0);
  }

  // Atomic quota gate (plan: "单事务 BEGIN IMMEDIATE...原子防并发超配额"). BEGIN
  // IMMEDIATE (not a bare/deferred BEGIN) acquires SQLite's RESERVED lock
  // up front, so of any number of callers racing to submit a research task
  // for the same owner/tradingDay, exactly one at a time can be mid-
  // transaction between its count-read and its insert - any other racing
  // caller blocks on ITS OWN "BEGIN IMMEDIATE" until the first commits (or
  // rolls back), then re-reads the now-incremented count itself. A bare
  // (deferred) BEGIN would let two concurrent callers both read count=9
  // (limit 10) before either writes, and both insert - overshooting the
  // quota by exactly the race this transaction exists to close. Mirrors
  // deleteRule's/persistCycle's own BEGIN IMMEDIATE TRANSACTION / COMMIT /
  // ROLLBACK shape (market-alerts-store.mjs) - the closest existing
  // precedent for a hand-rolled multi-statement transaction in this
  // codebase.
  createIfWithinQuota(input: CreateResearchTaskInput): CreateResearchTaskResult {
    const dailyLimit = input.dailyLimit ?? 10;

    this.db.exec("BEGIN IMMEDIATE TRANSACTION");
    try {
      const used = this.countTodayForOwner(input.ownerId, input.tradingDay);
      if (used >= dailyLimit) {
        // Not an error path - a normal "no" answer - so this ROLLBACK is a
        // plain call, not wrapped the way the catch below wraps its own
        // (best-effort, error-recovery) rollback.
        this.db.exec("ROLLBACK");
        return { ok: false, reason: "quota_exceeded", used, limit: dailyLimit };
      }

      const id = createId("research");
      const createdAt = nowIso();

      this.db
        .prepare(`
          INSERT INTO research_tasks
          (id, owner_id, question, status, steps, budget_spent, result_path, visibility, created_at, finished_at)
          VALUES (?, ?, ?, 'queued', '[]', 0, NULL, 'private', ?, NULL)
        `)
        .run(id, input.ownerId, input.question, createdAt);

      this.db.exec("COMMIT");

      return {
        ok: true,
        task: {
          id,
          ownerId: input.ownerId,
          question: input.question,
          status: "queued",
          steps: [],
          budgetSpent: 0,
          visibility: "private",
          createdAt
        }
      };
    } catch (error) {
      // The ROLLBACK itself can fail (e.g. the connection is already out of a transaction) - that
      // secondary failure must never replace `error`, the real cause the caller needs to see.
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore: best-effort only, `error` below is what matters.
      }
      throw error;
    }
  }

  // Atomically claims ONE queued row (oldest first) and flips it to
  // 'running', returning the claimed task - or null if no queued row exists
  // (or another caller already claimed the only one). The nested subquery
  // inside the UPDATE's WHERE clause runs as part of evaluating that SINGLE
  // statement, so - like createIfWithinQuota's transaction above - two
  // callers racing to claim the same one queued row cannot both succeed:
  // SQLite serializes statement execution on one connection, and across
  // connections the write lock this UPDATE takes for its duration makes the
  // "pick the oldest queued id" subquery and the "flip it, but only if it's
  // STILL queued" guard atomic together. `RETURNING *` (SQLite's UPDATE...
  // RETURNING, verified against this project's node:sqlite build) hands back
  // the exact row this statement changed, without a separate SELECT that
  // would have to somehow distinguish "the row I just claimed" from any
  // OTHER row already sitting at status='running' from a previous claim.
  //
  // `nowIsoValue` (named to avoid shadowing this module's own imported
  // `nowIso()` clock helper) is accepted per the plan's literal
  // `claimNextQueued(db, nowIso)` signature but currently unused - v13's
  // frozen DDL adds no claimed_at/started_at column for this method to write
  // it into. Kept in the signature so a later task can add one without an
  // interface break.
  claimNextQueued(nowIsoValue: string): ResearchTask | null {
    void nowIsoValue;
    const row = this.db
      .prepare(`
        UPDATE research_tasks
        SET status = 'running'
        WHERE id = (
          SELECT id FROM research_tasks WHERE status = 'queued' ORDER BY created_at ASC LIMIT 1
        )
        AND status = 'queued'
        RETURNING *
      `)
      .get() as Record<string, unknown> | undefined;

    return row ? mapResearchTask(row) : null;
  }

  // Pushes `step` onto the `steps` JSON array (NOT NULL DEFAULT '[]') -
  // read-modify-write, same JS-level JSON handling this file already uses
  // everywhere else (toJson/fromJson) rather than reaching for SQLite's
  // JSON1 functions, which nothing else in this codebase relies on. Callable
  // only from the single in-process worker (Task 3) that owns a given task's
  // step stream, so no concurrent-append race exists to guard against here.
  appendStep(id: string, step: JsonValue): void {
    const row = this.db
      .prepare(`SELECT steps FROM research_tasks WHERE id = ?`)
      .get(id) as { steps: string } | undefined;

    if (!row) {
      throw new Error(`Research task ${id} not found.`);
    }

    const steps = fromJson<JsonValue[]>(row.steps) ?? [];
    steps.push(step);

    this.db.prepare(`UPDATE research_tasks SET steps = ? WHERE id = ?`).run(toJson(steps), id);
  }

  // Terminal write: status + result_json/confidence/title + finished_at.
  // `resultJson`/`confidence`/`title` are individually optional (a 'failed'
  // task, e.g. the pipeline's operational-intent rejection, may have none of
  // them) - each writes a real SQL NULL when omitted, never the JSON string
  // "null" (toJson's usual behavior), so PRAGMA table_info / a plain SELECT
  // sees an actual NULL for "no result yet", matching v13's nullable ADD
  // COLUMN shape.
  setResult(id: string, input: SetResearchTaskResultInput): void {
    const result = this.db
      .prepare(`
        UPDATE research_tasks
        SET status = ?, result_json = ?, confidence = ?, title = ?, finished_at = ?,
            budget_spent = COALESCE(?, budget_spent)
        WHERE id = ?
      `)
      .run(
        input.status,
        input.resultJson !== undefined ? toJson(input.resultJson) : null,
        input.confidence ?? null,
        input.title ?? null,
        input.finishedAt,
        input.budgetSpent ?? null,
        id
      );

    if (Number(result.changes) === 0) {
      throw new Error(`Research task ${id} not found.`);
    }
  }

  getById(id: string): ResearchTask | null {
    const row = this.db
      .prepare(`SELECT * FROM research_tasks WHERE id = ? LIMIT 1`)
      .get(id) as Record<string, unknown> | undefined;

    return row ? mapResearchTask(row) : null;
  }

  listForOwner(ownerId: string, options?: { status?: ResearchTaskStatus }): ResearchTask[] {
    const rows = options?.status
      ? (this.db
          .prepare(`SELECT * FROM research_tasks WHERE owner_id = ? AND status = ? ORDER BY created_at DESC`)
          .all(ownerId, options.status) as Array<Record<string, unknown>>)
      : (this.db
          .prepare(`SELECT * FROM research_tasks WHERE owner_id = ? ORDER BY created_at DESC`)
          .all(ownerId) as Array<Record<string, unknown>>);

    return rows.map(mapResearchTask);
  }

  // Boot-time recovery read (plan: "worker 是...启动时重拾未完成行") - Task 3's
  // worker calls this once at startup to find orphaned 'running' rows (a
  // process restart interrupted them mid-pipeline) alongside any still-
  // 'queued' rows, so it can reset the orphans back to 'queued' and resume
  // the queue instead of losing them silently.
  listRunningOrQueued(): ResearchTask[] {
    const rows = this.db
      .prepare(`SELECT * FROM research_tasks WHERE status IN ('queued', 'running') ORDER BY created_at ASC`)
      .all() as Array<Record<string, unknown>>;

    return rows.map(mapResearchTask);
  }

  // private -> public only, owner-gated, idempotent once already public.
  // Mirrors theses'/strategy_cards' own private-authoring/public-promotion
  // split (two-tier platform visibility, Phase 7) - unlike those, research_tasks
  // only has the two-tier private/public split the plan calls for here (no
  // 'system' middle tier), so this method's entire job is the one
  // private->public transition.
  promoteVisibility(id: string, ownerId: string): ResearchTask {
    const existing = this.getById(id);
    if (!existing) {
      throw new Error(`Research task ${id} not found.`);
    }
    if (existing.ownerId !== ownerId) {
      throw new Error(`Research task ${id} is not owned by ${ownerId}; refusing to promote visibility.`);
    }
    if (existing.visibility === "public") {
      return existing;
    }

    this.db.prepare(`UPDATE research_tasks SET visibility = 'public' WHERE id = ?`).run(id);
    return { ...existing, visibility: "public" };
  }
}

// Input to MonthlyReviewRepository.upsertDraft() - Task 3's `reviews
// generate` CLI (and any re-run of the monthly cron for the same period)
// is the production caller. `resultJson` is optional - a draft row may exist
// before the review engine has produced a result (undefined writes a real
// SQL NULL, never the JSON string "null" - same toJson-avoidance convention
// ResearchTaskRepository.setResult's resultJson uses above).
export interface UpsertMonthlyReviewDraftInput {
  ownerId: string;
  period: string;
  resultJson?: MonthlyReviewResult;
}

export interface MonthlyReviewConfirmResult {
  review: MonthlyReview;
  transitioned: boolean;
}

export class MonthlyReviewRepository {
  constructor(private readonly db: DatabaseSync) {}

  // Upsert keyed on UNIQUE(owner_id, period) - a same-owner/same-period
  // re-generate (e.g. a re-run of the monthly cron, or the CLI's `generate`
  // called twice for the same period before confirmation) overwrites the
  // prior DRAFT's result_json/updated_at in place, rather than erroring or
  // accumulating a second row (which the UNIQUE constraint would refuse
  // anyway).
  //
  // Deliberate choice, documented per this task's brief ("已 confirmed →
  // 拒或另存，选一并文档化"): once a review has been CONFIRMED, a later
  // upsertDraft for the SAME (ownerId, period) is REJECTED (throws), never
  // silently overwritten. Rationale: confirm() is this phase's one
  // human-approval gate (plan Global Constraint: "改进建议 only，变更须本人确认，
  // draft→confirmed 人工确认门") - a confirmed review is the archived record
  // of what the owner actually signed off on. Letting a later re-generate
  // silently replace a confirmed review's result_json would let the SYSTEM
  // overwrite a human decision after the fact, exactly the failure mode the
  // draft/confirmed split exists to prevent. The alternative floated by the
  // brief ("or save separately", i.e. version the row / open a second draft
  // for the same period) was rejected because this task's OWN frozen DDL
  // declares UNIQUE(owner_id, period) - "two rows for the same period" is
  // structurally impossible without a schema change, which this phase's
  // "此外 DDL 冻结" constraint forbids. Throwing loudly (a confirmed review
  // must be regenerated under a NEW period, or left alone) is the only
  // option compatible with the frozen schema; callers that want a genuinely
  // fresh look at an already-confirmed month need a human decision, not a
  // silent overwrite.
  upsertDraft(input: UpsertMonthlyReviewDraftInput): MonthlyReview {
    const existing = this.getByOwnerPeriod(input.ownerId, input.period);
    if (existing && existing.status === "confirmed") {
      throw new Error(
        `Monthly review for owner ${input.ownerId}, period ${input.period} is already confirmed; refusing to overwrite with a new draft.`
      );
    }

    const now = nowIso();
    const resultJson = input.resultJson !== undefined ? toJson(input.resultJson) : null;

    const write = this.db
      .prepare(`
        INSERT INTO monthly_reviews (id, owner_id, period, result_json, status, confirmed_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'draft', NULL, ?, ?)
        ON CONFLICT(owner_id, period) DO UPDATE SET
          result_json = excluded.result_json,
          updated_at = excluded.updated_at
        WHERE monthly_reviews.status = 'draft'
      `)
      .run(createId("monthly_review"), input.ownerId, input.period, resultJson, now, now);

    // Re-fetch rather than hand-construct the return value: on the
    // ON-CONFLICT path, SQLite keeps the EXISTING row's id/created_at (the
    // freshly-generated id/now bound above are simply never written for a
    // conflicting row, since the DO UPDATE SET clause above does not list
    // them) - a re-fetch is the only way to report back the id/createdAt
    // that actually persisted, mirroring ProposalRepository.consumeApproval's
    // own re-fetch-after-write precedent above.
    const reloaded = this.getByOwnerPeriod(input.ownerId, input.period);
    if (!reloaded) {
      throw new Error(
        `Monthly review upsert for owner ${input.ownerId}, period ${input.period} failed unexpectedly (row missing immediately after write).`
      );
    }
    // The pre-read above gives callers a clear early error, but it is not the
    // concurrency gate: another process may confirm the row after that read.
    // The ON CONFLICT ... WHERE status='draft' clause is the atomic guard. A
    // zero-change conflict means the row became confirmed in that window, so
    // return neither stale input nor a misleading success result.
    if (Number(write.changes) === 0 && reloaded.status === "confirmed") {
      throw new Error(
        `Monthly review for owner ${input.ownerId}, period ${input.period} is already confirmed; refusing to overwrite with a new draft.`
      );
    }
    return reloaded;
  }

  // draft -> confirmed, one-way (see MonthlyReviewStatus's own doc comment
  // in domain.ts - there is no confirmed -> draft path anywhere in this
  // phase). Non-owner callers are refused (owner-gate, same pattern as
  // ResearchTaskRepository.promoteVisibility above); an ALREADY-confirmed
  // review is an idempotent no-op (a duplicate confirm click - CLI or
  // Feishu - must not throw or re-stamp confirmed_at a second time).
  // The conditional UPDATE is also the cross-process side-effect lease:
  // exactly one caller receives transitioned=true and may mirror/notify.
  confirmTransition(id: string, ownerId: string): MonthlyReviewConfirmResult {
    const confirmedAt = nowIso();
    const transition = this.db
      .prepare(`
        UPDATE monthly_reviews
        SET status = 'confirmed', confirmed_at = ?, updated_at = ?
        WHERE id = ? AND owner_id = ? AND status = 'draft'
      `)
      .run(confirmedAt, confirmedAt, id, ownerId);

    const reloaded = this.getById(id);
    if (!reloaded) {
      throw new Error(`Monthly review ${id} not found.`);
    }
    if (reloaded.ownerId !== ownerId) {
      throw new Error(`Monthly review ${id} is not owned by ${ownerId}; refusing to confirm.`);
    }

    return { review: reloaded, transitioned: Number(transition.changes) === 1 };
  }

  confirm(id: string, ownerId: string): MonthlyReview {
    return this.confirmTransition(id, ownerId).review;
  }

  getById(id: string): MonthlyReview | null {
    const row = this.db
      .prepare(`SELECT * FROM monthly_reviews WHERE id = ? LIMIT 1`)
      .get(id) as Record<string, unknown> | undefined;

    return row ? mapMonthlyReview(row) : null;
  }

  getByOwnerPeriod(ownerId: string, period: string): MonthlyReview | null {
    const row = this.db
      .prepare(`SELECT * FROM monthly_reviews WHERE owner_id = ? AND period = ? LIMIT 1`)
      .get(ownerId, period) as Record<string, unknown> | undefined;

    return row ? mapMonthlyReview(row) : null;
  }

  listForOwner(ownerId: string): MonthlyReview[] {
    const rows = this.db
      .prepare(`SELECT * FROM monthly_reviews WHERE owner_id = ? ORDER BY period DESC`)
      .all(ownerId) as Array<Record<string, unknown>>;

    return rows.map(mapMonthlyReview);
  }
}

function mapMonthlyReview(row: Record<string, unknown>): MonthlyReview {
  return {
    id: String(row.id),
    ownerId: String(row.owner_id),
    period: String(row.period),
    ...(row.result_json !== null && row.result_json !== undefined
      ? { resultJson: fromJson<MonthlyReviewResult>(String(row.result_json)) as MonthlyReviewResult }
      : {}),
    status: String(row.status) as MonthlyReviewStatus,
    ...(row.confirmed_at !== null && row.confirmed_at !== undefined ? { confirmedAt: String(row.confirmed_at) } : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  };
}

function mapResearchTask(row: Record<string, unknown>): ResearchTask {
  return {
    id: String(row.id),
    ownerId: String(row.owner_id),
    question: String(row.question),
    status: String(row.status) as ResearchTaskStatus,
    steps: fromJson<JsonValue[]>(String(row.steps)) ?? [],
    budgetSpent: Number(row.budget_spent),
    ...(row.result_path !== null && row.result_path !== undefined ? { resultPath: String(row.result_path) } : {}),
    ...(row.result_json !== null && row.result_json !== undefined
      ? { resultJson: fromJson<ResearchResult>(String(row.result_json)) as ResearchResult }
      : {}),
    ...(row.confidence !== null && row.confidence !== undefined
      ? { confidence: String(row.confidence) as ResearchConfidence }
      : {}),
    ...(row.title !== null && row.title !== undefined ? { title: String(row.title) } : {}),
    visibility: String(row.visibility) as ResearchTask["visibility"],
    createdAt: String(row.created_at),
    ...(row.finished_at !== null && row.finished_at !== undefined ? { finishedAt: String(row.finished_at) } : {})
  };
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function mapMember(row: Record<string, unknown>): Member {
  return {
    id: String(row.id),
    email: String(row.email),
    ...(row.feishu_open_id ? { feishuOpenId: String(row.feishu_open_id) } : {}),
    displayName: String(row.display_name),
    riskTags: fromJson<string[]>(String(row.risk_tags)),
    stockTags: fromJson<string[]>(String(row.stock_tags)),
    showPerformance: Number(row.show_performance) === 1,
    status: String(row.status) as Member["status"],
    createdAt: String(row.created_at)
  };
}

function mapOfficialPaperOrderLifecycle(row: Record<string, unknown>): OfficialPaperOrderLifecycle {
  const limitPrice = row.limit_price === null || row.limit_price === undefined
    ? undefined
    : Number(row.limit_price);

  const lifecycle: OfficialPaperOrderLifecycle = {
    id: String(row.id),
    ...(row.ticket_id ? { ticketId: String(row.ticket_id) } : {}),
    // Phase 6 Task 4: external_order_id is now nullable at the DB layer (v11
    // migration) - a bare `String(row.external_order_id)` would previously
    // have stringified SQLite NULL to the literal text "null", silently
    // corrupting a record-before-execute row's externalOrderId instead of
    // leaving it unset.
    ...(row.external_order_id ? { externalOrderId: String(row.external_order_id) } : {}),
    provider: "longbridge-paper",
    environment: "paper",
    accountMode: "paper",
    symbol: String(row.symbol),
    assetClass: String(row.asset_class) as OfficialPaperOrderLifecycle["assetClass"],
    side: String(row.side) as OfficialPaperOrderLifecycle["side"],
    quantity: Number(row.quantity),
    brokerStatus: String(row.broker_status),
    localStatus: String(row.local_status) as OfficialPaperOrderLifecycle["localStatus"],
    lifecycleStage: String(row.lifecycle_stage) as OfficialPaperOrderLifecycle["lifecycleStage"],
    submittedAt: String(row.submitted_at),
    lastObservedAt: String(row.last_observed_at),
    raw: fromJson(String(row.raw)),
    notes: fromJson<string[]>(String(row.notes)),
    ...(row.owner_id ? { ownerId: String(row.owner_id) } : {})
  };

  if (limitPrice !== undefined && Number.isFinite(limitPrice)) {
    lifecycle.limitPrice = limitPrice;
  }

  return lifecycle;
}

function mapProposal(row: Record<string, unknown>): Proposal {
  return {
    id: String(row.id),
    ownerId: String(row.owner_id),
    symbol: String(row.symbol),
    side: String(row.side) as Proposal["side"],
    quantity: Number(row.quantity),
    orderType: String(row.order_type),
    ...(row.limit_price !== null && row.limit_price !== undefined ? { limitPrice: Number(row.limit_price) } : {}),
    reason: String(row.reason),
    evidence: fromJson<Proposal["evidence"]>(String(row.evidence)) ?? [],
    ...(row.strategy_ref ? { strategyRef: String(row.strategy_ref) } : {}),
    disciplineReport: fromJson<Proposal["disciplineReport"]>(String(row.discipline_report)) ?? [],
    ...(row.invalidation ? { invalidation: String(row.invalidation) } : {}),
    ...(row.stop_loss !== null && row.stop_loss !== undefined ? { stopLoss: Number(row.stop_loss) } : {}),
    ...(row.budget_impact !== null && row.budget_impact !== undefined ? { budgetImpact: Number(row.budget_impact) } : {}),
    ...(row.confidence ? { confidence: String(row.confidence) as ProposalConfidence } : {}),
    status: String(row.status) as Proposal["status"],
    ...(row.approval_token ? { approvalToken: String(row.approval_token) } : {}),
    ...(row.consumed_at ? { consumedAt: String(row.consumed_at) } : {}),
    ...(row.decided_at ? { decidedAt: String(row.decided_at) } : {}),
    ...(row.decided_by ? { decidedBy: String(row.decided_by) } : {}),
    ...(row.ticket_id ? { ticketId: String(row.ticket_id) } : {}),
    ...(row.outcome ? { outcome: String(row.outcome) } : {}),
    ...(row.card_message_id ? { cardMessageId: String(row.card_message_id) } : {}),
    createdAt: String(row.created_at),
    expiresAt: String(row.expires_at)
  };
}

function mapCircuitBreakerState(row: Record<string, unknown>): CircuitBreakerState {
  return {
    ownerId: String(row.owner_id),
    pausedUntil: String(row.paused_until),
    reason: String(row.reason),
    ...(row.weekly_loss_pct !== null && row.weekly_loss_pct !== undefined
      ? { weeklyLossPct: Number(row.weekly_loss_pct) }
      : {}),
    trippedAt: String(row.tripped_at)
  };
}
