#!/usr/bin/env bash
# Run on GX Spark — API + agents (Ollama must be on localhost:11434)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

if [[ -f "$ROOT/.venv/bin/activate" ]]; then
  # shellcheck source=/dev/null
  source "$ROOT/.venv/bin/activate"
fi

# Support both layouts: neha/dispatchai/api/... or neha/api/... (flat rsync)
if [[ -f "$ROOT/dispatchai/api/main.py" ]]; then
  APP_ROOT="$ROOT/dispatchai"
elif [[ -f "$ROOT/api/main.py" ]]; then
  APP_ROOT="$ROOT"
else
  echo "✗ Cannot find api/main.py under $ROOT or $ROOT/dispatchai"
  exit 1
fi

export PYTHONPATH="${APP_ROOT}:${PYTHONPATH:-}"

echo "→ DispatchAI API on http://0.0.0.0:8000"
echo "   App root: $APP_ROOT"
echo "   Tailscale/LAN: use this machine's IP (e.g. 100.106.71.59:8000) from your Mac"
echo "   Mac dashboard: npm run dev (with frontend/.env → Spark URL)"
echo ""

cd "$APP_ROOT"
exec python -m uvicorn api.main:app --host 0.0.0.0 --port 8000
