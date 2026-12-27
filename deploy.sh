#!/usr/bin/env bash
# Деплой витрины автозапчастей на сервер.
# Адрес и пользователь задаются переменными окружения (в репозиторий не кладём).
set -euo pipefail

# Локальные значения по умолчанию (не в git): ~/.config/aggregom/deploy.env
# Перекрываются явным экспортом: REMOTE_USER=... APP_HOST=... ./deploy.sh
if [ -z "${REMOTE_USER:-}" ] || [ -z "${APP_HOST:-}" ]; then
  if [ -f "$HOME/.config/aggregom/deploy.env" ]; then
    set -a
    . "$HOME/.config/aggregom/deploy.env"
    set +a
  fi
fi

: "${REMOTE_USER:?Задайте REMOTE_USER (например: export REMOTE_USER=inca)}"
: "${APP_HOST:?Задайте APP_HOST (например: export APP_HOST=203.0.113.10)}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

APP_DIR="${APP_DIR:-/home/inca/aggregom}"
APP_PORT="${APP_PORT:-3011}"
SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=8)

info() { printf '[deploy] %s\n' "$1"; }
die() { printf '[deploy] ОШИБКА: %s\n' "$1" >&2; exit 1; }

info "Проверяю SSH до $REMOTE_USER@$APP_HOST"
if ! ssh "${SSH_OPTS[@]}" "${REMOTE_USER}@${APP_HOST}" true; then
  die "нет доступа по ключу к $REMOTE_USER@$APP_HOST"
fi

info "Синхронизирую файлы в $APP_DIR (config.json, data и логи не трогаю)"
rsync -az --delete \
  --exclude=.git --exclude=node_modules --exclude=data --exclude=.env \
  --exclude='*.log' --exclude='*.pid' --exclude=config.json --exclude=.DS_Store \
  ./ "${REMOTE_USER}@${APP_HOST}:${APP_DIR}/"

info "Проверяю наличие конфигурации на сервере"
ssh "${SSH_OPTS[@]}" "${REMOTE_USER}@${APP_HOST}" "test -f '$APP_DIR/config.json'" \
  || die "на сервере нет $APP_DIR/config.json"

info "Проверяю синтаксис server.js"
ssh "${SSH_OPTS[@]}" "${REMOTE_USER}@${APP_HOST}" "/opt/node/bin/node --check '$APP_DIR/server.js'"

info "Настраиваю автозапуск и перезапускаю приложение"
ssh "${SSH_OPTS[@]}" "${REMOTE_USER}@${APP_HOST}" "APP_DIR='$APP_DIR' PORT='$APP_PORT' bash -s" <<'REMOTE'
set -euo pipefail
chmod +x "$APP_DIR/run.sh" "$APP_DIR/check.sh"
mkdir -p "$APP_DIR/data"
CURRENT="$(crontab -l 2>/dev/null || true)"
FILTERED="$(printf '%s\n' "$CURRENT" | grep -vF "$APP_DIR" || true)"
TMP_CRON="$(mktemp)"
if [ -n "$FILTERED" ]; then
  printf '%s\n' "$FILTERED" > "$TMP_CRON"
fi
printf '@reboot %s/run.sh >> %s/cron.log 2>&1\n' "$APP_DIR" "$APP_DIR" >> "$TMP_CRON"
printf '* * * * * %s/check.sh >> %s/cron.log 2>&1\n' "$APP_DIR" "$APP_DIR" >> "$TMP_CRON"
crontab "$TMP_CRON"
rm -f "$TMP_CRON"
if [ -f "$APP_DIR/app.pid" ]; then
  kill "$(cat "$APP_DIR/app.pid")" 2>/dev/null || true
fi
# Останавливаем только процесс node с этим точным путём скрипта в аргументах.
pgrep -f "$APP_DIR/server.js" | xargs -r kill 2>/dev/null || true
sleep 1
"$APP_DIR/run.sh"
REMOTE

info "Жду, когда приложение поднимется"
READY=0
for i in $(seq 1 15); do
  if ssh "${SSH_OPTS[@]}" "${REMOTE_USER}@${APP_HOST}" "curl -fsS --max-time 3 http://127.0.0.1:${APP_PORT}/api/health >/dev/null 2>&1"; then
    READY=1
    break
  fi
  sleep 1
done

if [ "$READY" != "1" ]; then
  ssh "${SSH_OPTS[@]}" "${REMOTE_USER}@${APP_HOST}" "tail -n 40 '$APP_DIR/app.log' 2>/dev/null || true" >&2
  die "приложение не ответило на порту $APP_PORT"
fi

HTTP="$(ssh "${SSH_OPTS[@]}" "${REMOTE_USER}@${APP_HOST}" "curl -fsS --max-time 5 -o /dev/null -w '%{http_code}' http://127.0.0.1:${APP_PORT}/")"
info "Готово: local_http=$HTTP порт=$APP_PORT"