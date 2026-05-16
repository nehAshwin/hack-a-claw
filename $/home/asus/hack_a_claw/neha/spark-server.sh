#!/usr/bin/env bash
# Run on GX Spark — API + agents (Ollama must be on localhost:11434)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

if [[ -f "$ROOT/.venv/bin/activate" ]]; then
  # shellcheck source=/dev/null
  source "$ROOT/.venv/bin/activate"
fi

export PYTHONPATH="${ROOT}/dispatchai:${PYTHONPATH:-}"

echo "→ DispatchAI API on http://0.0.0.0:8000"
echo "   Tailscale/LAN: use this machine's IP (e.g. 100.106.71.59:8000) from your Mac"
echo "   Mac dashboard: npm run dev (with frontend/.env → Spark URL)"
echo ""

cd "$ROOT/dispatchai"
exec python -m uvicorn api.main:app --host 0.0.0.0 --port 8000
