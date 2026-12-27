#!/usr/bin/env bash
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PORT="${PORT:-3011}"

if curl -fsS --max-time 4 "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then
  exit 0
fi

if pgrep -f "$APP_DIR/server.js" >/dev/null 2>&1; then
  pgrep -f "$APP_DIR/server.js" | xargs -r kill 2>/dev/null || true
fi
sleep 1
"$APP_DIR/run.sh"
