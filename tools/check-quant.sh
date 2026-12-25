#!/usr/bin/env bash
# tools/check-quant.sh: lint and tests for quant/ (Python, uv).
#
# Runs, in this order, and stops at the first failure:
#   1. uv sync --frozen      installs exactly what quant/uv.lock records (network only when something is missing)
#   2. ruff check            lint
#   3. ruff format --check   formatting
#   4. pytest                the tests use synthetic prices and a fake webhook: no network, no real holdings,
#                            and the ledger they write is in a temporary directory
#
# Does NOT run: the price source, a Feishu push, or anything that reads ~/.config/alphaloop.
#
# Usage: tools/check-quant.sh        (from anywhere; takes no arguments)

set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../quant"

if ! command -v uv >/dev/null 2>&1; then
  echo "check-quant: uv is not on PATH; install it from https://docs.astral.sh/uv/" >&2
  exit 2
fi

step() { printf '\n==> %s\n' "$*"; }

step "uv sync --frozen ($(uv --version))"
uv sync --frozen

step "ruff check"
uv run --frozen ruff check .

step "ruff format --check"
uv run --frozen ruff format --check .

step "pytest"
uv run --frozen pytest -q

step "quant checks passed"
