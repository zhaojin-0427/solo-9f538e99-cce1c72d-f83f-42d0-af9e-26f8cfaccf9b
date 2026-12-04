#!/usr/bin/env bash
# Full self-test: fixtures + Node core/integration + Python backend.
set -euo pipefail

cd "$(dirname "$0")"

PYTHON="${PYTHON:-python3}"
VENV_PY=".venv/bin/python"
if [ -x "$VENV_PY" ]; then PY="$VENV_PY"; else PY="$PYTHON"; fi

echo "== 1/4 generating PNG fixtures =="
"$PY" -I tests/make_fixtures.py

echo "== 2/4 core logic (node) =="
node tests/core.test.mjs

echo "== 3/4 browser app integration (node + vm) =="
node tests/app.integration.test.mjs

echo "== 4/4 Flask backend =="
"$PY" -I tests/server_test.py

echo
echo "all self-tests passed"
