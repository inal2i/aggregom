#!/usr/bin/env bash
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NODE_BIN="${NODE_BIN:-/opt/node/bin/node}"
PID_FILE="$APP_DIR/app.pid"

mkdir -p "$APP_DIR/data"

if [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
  exit 0
fi
if pgrep -f "$APP_DIR/server.js" >/dev/null 2>&1; then
  exit 0
fi

cd "$APP_DIR"
export PORT="${PORT:-3011}"
export HOST="${HOST:-0.0.0.0}"
export DATA_DIR="${DATA_DIR:-$APP_DIR/data}"
export NODE_ENV=production

nohup "$NODE_BIN" "$APP_DIR/server.js" >> "$APP_DIR/app.log" 2>&1 &
echo $! > "$PID_FILE"
