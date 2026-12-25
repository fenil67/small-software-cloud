#!/usr/bin/env bash
# security-check.sh — run all three security checks locally (mirrors CI security job)
# Usage: bash scripts/security-check.sh
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

PASS=0
FAIL=0

run_check() {
  local name="$1"
  shift
  printf '\n\033[1;34m==> %s\033[0m\n' "$name"
  if "$@"; then
    printf '\033[1;32m✓ %s passed\033[0m\n' "$name"
    PASS=$((PASS + 1))
  else
    printf '\033[1;31m✗ %s FAILED\033[0m\n' "$name"
    FAIL=$((FAIL + 1))
  fi
}

# ── 1. Semgrep (ERROR-severity only) ─────────────────────────────────────────
if ! command -v semgrep &>/dev/null; then
  echo "semgrep not found — install with: pip install semgrep" >&2
  FAIL=$((FAIL + 1))
else
  run_check "Semgrep" semgrep scan \
    --config p/typescript \
    --config p/nodejsscan \
    --config p/expressjs \
    --config p/react \
    --config p/secrets \
    --config p/dockerfile \
    --severity ERROR \
    --error \
    --metrics=off
fi

# ── 2. Dependency audit ───────────────────────────────────────────────────────
# GHSA-jg5c-8mvg-5wph: pnpm 12.6.0 path traversal in global virtual store.
# Fix requires upgrading pnpm itself; not addressable via lockfile override.
# Accepted in docs/security/dependency-decisions.md — fix tracked as own task.
run_check "pnpm audit" pnpm audit --prod --audit-level=high --ignore GHSA-jg5c-8mvg-5wph

# ── 3. Gitleaks (full history) ────────────────────────────────────────────────
if ! command -v gitleaks &>/dev/null; then
  echo "gitleaks not found — install with: brew install gitleaks" >&2
  FAIL=$((FAIL + 1))
else
  run_check "Gitleaks" gitleaks detect \
    --source . \
    --log-opts="--all" \
    --config .gitleaks.toml \
    --redact
fi

# ── Summary ───────────────────────────────────────────────────────────────────
printf '\n\033[1m%d passed, %d failed\033[0m\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
