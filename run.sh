#!/usr/bin/env bash
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if ! command -v "${NODE_BIN:-/opt/node/bin/node}" >/dev/null 2>&1; then
  NODE_BIN="$(command -v node)"
fi
NODE_BIN="${NODE_BIN:-/opt/node/bin/node}"
PID_FILE="$APP_DIR/app.pid"
LOG_FILE="$APP_DIR/app.log"

mkdir -p "$APP_DIR/data"

# Ротация лога: при росте больше 64 МБ уводим в app.log.1 (один прошлый буфер).
if [ -f "$LOG_FILE" ] && [ "$(stat -c '%s' "$LOG_FILE" 2>/dev/null || stat -f '%z' "$LOG_FILE" 2>/dev/null)" -gt 67108864 ]; then
  mv -f "$LOG_FILE" "$APP_DIR/app.log.1"
fi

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

nohup "$NODE_BIN" "$APP_DIR/server.js" >> "$LOG_FILE" 2>&1 &
echo $! > "$PID_FILE"