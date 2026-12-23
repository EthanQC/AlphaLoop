#!/usr/bin/env bash
# tools/check.sh: the checks that need no database, no browser and no running site.
#
# Runs, in this order, and stops at the first failure:
#   1. npm ci                          only when node_modules/ is missing
#   2. npm run typecheck               contracts, backend, api, worker, tests, modules, web
#   3. npm run build -w @aihot/web     the standalone tests read apps/web/build
#   4. npm run test:standalone         every tests/*.standalone.test.ts
#   5. tests/architecture.test.ts      the repository-shape guards, minus the two that query a database
#
# Does NOT run:
#   - npm test: the database-backed suite. It needs a PostgreSQL 17 server, pg_dump and pg_restore
#     of version 17 on PATH (tests/backup.test.ts runs them; without them 15 of its tests fail), and
#       DATABASE_URL=postgres://<user>:<password>@127.0.0.1:<port>/<name>_test npm test
#     (the name must end in _test or _ci; the database is created and migrated automatically).
#     The two architecture guards skipped in step 5 run only there.
#     docs/alphaloop/running.md shows how to get all of this on a machine that only has Docker.
#   - npm run test:web: needs Playwright browsers.
#   - node scripts/smoke.ts: needs a running site.
#   - docker build and docker compose.
#   - anything under legacy/, quant/ or knowledge/: these are not part of the npm workspace.
#
# Usage: tools/check.sh        (from anywhere; takes no arguments)

set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
# shellcheck source=tools/env.sh
. tools/env.sh

step() { printf '\n==> %s\n' "$*"; }

step "toolchain: node $(node --version), npm $(npm --version)"

if [ ! -d node_modules ]; then
  step "npm ci"
  npm ci --no-audit --no-fund
fi

step "npm run typecheck"
npm run typecheck

step "npm run build -w @aihot/web"
npm run build -w @aihot/web

step "npm run test:standalone"
npm run test:standalone

# Without a database two guards can only fail with ECONNREFUSED, so they are skipped by name here.
# If upstream renames them they will run, fail, and point back at this list.
step "architecture test (database-backed guards skipped)"
node --import ./tests/standalone.ts --test \
  --test-skip-pattern="every table and column is used by the code that reads and writes the database" \
  --test-skip-pattern="every active table declares a valid retention class" \
  tests/architecture.test.ts

step "all checks passed"
