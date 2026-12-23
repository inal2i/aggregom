#!/usr/bin/env bash
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PORT="${PORT:-3011}"

if curl -fsS --max-time 4 "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then
  exit 0
fi

if [ -f "$APP_DIR/app.pid" ]; then
  kill "$(cat "$APP_DIR/app.pid")" 2>/dev/null || true
fi
pkill -f "$APP_DIR/server.js" 2>/dev/null || true
sleep 1
"$APP_DIR/run.sh"
