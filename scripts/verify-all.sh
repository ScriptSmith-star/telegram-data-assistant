#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

PYTHON="${PYTHON:-}"
if [[ -z "$PYTHON" ]]; then
  if [[ -x "$ROOT/.venv/bin/python" ]]; then
    PYTHON="$ROOT/.venv/bin/python"
    RUFF="$ROOT/.venv/bin/ruff"
    MYPY="$ROOT/.venv/bin/mypy"
    PYTEST="$ROOT/.venv/bin/pytest"
  else
    PYTHON="$(command -v python3)"
    RUFF="ruff"
    MYPY="mypy"
    PYTEST="pytest"
  fi
else
  BIN_DIR="$(dirname "$PYTHON")"
  RUFF="$BIN_DIR/ruff"
  MYPY="$BIN_DIR/mypy"
  PYTEST="$BIN_DIR/pytest"
fi

echo "=== [1/5] Project 1: Telegram Data Assistant (TypeScript / Node.js) ==="
npm run typecheck
npm run lint
npm test
npm run smoke
npm run build
npm audit --audit-level=low

echo ""
echo "=== [2/5] Project 2: MarketPulse API (Python / FastAPI) ==="
(
  cd "$ROOT/projects/marketpulse-api"
  "$RUFF" check .
  "$MYPY" marketpulse tests
  PYTHONPATH=. "$PYTEST" -q
  "$PYTHON" scripts/demo.py > /dev/null
)

echo ""
echo "=== [3/5] Project 3: LedgerClean ETL (Python / CLI / SQLite) ==="
(
  cd "$ROOT/projects/ledgerclean-etl"
  "$RUFF" check .
  "$MYPY" ledgerclean tests
  PYTHONPATH=. "$PYTEST" -q
)

echo ""
echo "=== [4/5] Cross-Project Integration (ETL -> API -> Bot Simulator) ==="
"$PYTHON" scripts/integration-check.py

echo ""
echo "=== [5/5] Security & Hygiene Scanner ==="
"$PYTHON" scripts/security-check.py

echo ""
echo "ALL CHECKS PASSED."
