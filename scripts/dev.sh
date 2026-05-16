#!/usr/bin/env bash
# Start DispatchAI API + dashboard with one command.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

# Python venv (optional)
if [[ -f "$ROOT/.venv/bin/activate" ]]; then
  # shellcheck source=/dev/null
  source "$ROOT/.venv/bin/activate"
elif [[ -f "$ROOT/dispatchai/../.venv/bin/activate" ]]; then
  source "$ROOT/dispatchai/../.venv/bin/activate"
fi

PYTHON="${PYTHON:-python3}"

if [[ ! -d "$ROOT/frontend/node_modules" ]]; then
  echo "→ Installing frontend dependencies…"
  (cd "$ROOT/frontend" && npm install)
fi

API_PID=""
UI_PID=""

cleanup() {
  echo ""
  echo "→ Shutting down…"
  [[ -n "$API_PID" ]] && kill "$API_PID" 2>/dev/null || true
  [[ -n "$UI_PID" ]] && kill "$UI_PID" 2>/dev/null || true
  wait 2>/dev/null || true
}
trap cleanup EXIT INT TERM

echo "→ API      http://localhost:8000"
echo "→ Dashboard http://localhost:5173"
echo "   Use Start Call / Stop Call in the UI, then feed audio with mic or simulator."
echo ""

(cd "$ROOT/dispatchai" && "$PYTHON" -m uvicorn api.main:app --host 0.0.0.0 --port 8000) &
API_PID=$!

echo "→ Waiting for API…"
for _ in $(seq 1 30); do
  if curl -sf "http://127.0.0.1:8000/health" >/dev/null 2>&1; then
    echo "→ API ready"
    break
  fi
  sleep 0.5
done

(cd "$ROOT/frontend" && npm run dev -- --host 127.0.0.1) &
UI_PID=$!

wait
