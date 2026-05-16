#!/usr/bin/env bash
set -euo pipefail

# DispatchAI local live-mode environment for ASUS Spark.
# Usage:
#   1) Open a shell with vars loaded:
#      source scripts/live_mode_env.sh
#   2) Run a command with vars loaded:
#      scripts/live_mode_env.sh uvicorn api.main:app --host 0.0.0.0 --port 8000

# Force local model runtime
export NIM_STUB_MODE="${NIM_STUB_MODE:-false}"
export NIM_NANO_URL="${NIM_NANO_URL:-http://localhost:11434/v1}"
export NIM_SUPER_URL="${NIM_SUPER_URL:-http://localhost:11434/v1}"
export NIM_NANO_MODEL="${NIM_NANO_MODEL:-nemotron3:33b}"
export NIM_SUPER_MODEL="${NIM_SUPER_MODEL:-nemotron3:33b}"

# Live-performance defaults
export NIM_MAX_TOKENS="${NIM_MAX_TOKENS:-128}"
export NIM_TIMEOUT_SECONDS="${NIM_TIMEOUT_SECONDS:-12}"
export TRANSCRIPTION_PASSTHROUGH="${TRANSCRIPTION_PASSTHROUGH:-true}"
export TRIAGE_MIN_INTERVAL_SECONDS="${TRIAGE_MIN_INTERVAL_SECONDS:-1.0}"
export LOCATION_MIN_INTERVAL_SECONDS="${LOCATION_MIN_INTERVAL_SECONDS:-1.2}"

# Prevent cloud fallback if .env has NVIDIA_API_KEY
export NVIDIA_API_KEY=""

echo "[dispatchai] Live mode env loaded:"
echo "  NIM_NANO_URL=$NIM_NANO_URL"
echo "  NIM_SUPER_URL=$NIM_SUPER_URL"
echo "  NIM_NANO_MODEL=$NIM_NANO_MODEL"
echo "  NIM_SUPER_MODEL=$NIM_SUPER_MODEL"
echo "  NIM_MAX_TOKENS=$NIM_MAX_TOKENS"
echo "  TRANSCRIPTION_PASSTHROUGH=$TRANSCRIPTION_PASSTHROUGH"

if [[ "${1:-}" != "" ]]; then
  exec "$@"
fi
