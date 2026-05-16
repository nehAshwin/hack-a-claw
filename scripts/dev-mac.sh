#!/usr/bin/env bash
# Mac — dashboard only; API runs on GX Spark
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

SPARK_URL="${DISPATCH_API_URL:-http://100.106.71.59:8000}"
ENV_FILE="$ROOT/frontend/.env"

if [[ ! -f "$ENV_FILE" ]]; then
  echo "VITE_DISPATCH_API_URL=$SPARK_URL" > "$ENV_FILE"
  echo "→ Created $ENV_FILE → $SPARK_URL"
fi

if [[ ! -d "$ROOT/frontend/node_modules" ]]; then
  echo "→ Installing frontend dependencies…"
  (cd "$ROOT/frontend" && npm install)
fi

# shellcheck source=/dev/null
source "$ENV_FILE" 2>/dev/null || true
API="${VITE_DISPATCH_API_URL:-$SPARK_URL}"

echo "→ Dashboard http://localhost:5173"
echo "→ API (Spark) $API"
echo "   On Spark, run: npm run server   (or ./scripts/spark-server.sh)"
echo ""

if ! curl -sf "${API}/health" >/dev/null 2>&1; then
  echo "⚠ Cannot reach API at $API — start the server on Spark first."
fi

cd "$ROOT/frontend"
exec npm run dev -- --host 127.0.0.1
