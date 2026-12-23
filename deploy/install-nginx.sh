#!/usr/bin/env bash
# Добавляет или обновляет проксирование /projects/aggregom в конфиге nginx для inal.tuaev.ru.
# Запускать с правами root на сервере.
set -euo pipefail

TARGET="${NGINX_TARGET:-/etc/nginx/sites-available/inal.tuaev.ru}"

if [ "$(id -u)" != "0" ]; then
  echo "Нужны права root: sudo $0" >&2
  exit 1
fi

if [ ! -f "$TARGET" ]; then
  echo "Не найден конфиг: $TARGET" >&2
  exit 1
fi

RESULT="$(python3 - "$TARGET" <<'PY'
import re
import shutil
import sys
from datetime import datetime
from pathlib import Path

path = Path(sys.argv[1])
text = path.read_text()
marker = "location /projects/aggregom/"

location_block = """    location /projects/aggregom/ {
        proxy_pass http://127.0.0.1:3011/;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 300s;
        proxy_buffering off;
        proxy_cache off;
        chunked_transfer_encoding on;
    }"""

block = """    location = /projects/aggregom {
        return 301 /projects/aggregom/;
    }

""" + location_block

pattern = re.compile(r"    location /projects/aggregom/ \{[^}]*\}")
match = pattern.search(text)

if match:
    current = match.group(0)
    needed = [
        "proxy_buffering off;",
        "proxy_cache off;",
        "chunked_transfer_encoding on;",
        "proxy_read_timeout 300s;",
    ]
    if all(item in current for item in needed):
        print("unchanged")
        raise SystemExit(0)
    updated = text[: match.start()] + location_block + text[match.end() :]
else:
    needle = "    location / {"
    if needle not in text:
        raise SystemExit("Не найден блок location / в конфиге")
    updated = text.replace(needle, block + "\n\n" + needle, 1)

backup = path.with_name(path.name + ".bak-" + datetime.now().strftime("%Y%m%d%H%M%S"))
shutil.copy2(path, backup)
path.write_text(updated)
print("updated")
PY
)"

if [ "$RESULT" = "updated" ]; then
  echo "Конфиг $TARGET обновлён (резервная копия рядом)"
else
  echo "Правило уже настроено в $TARGET"
fi

nginx -t
systemctl reload nginx
echo "Готово: https://inal.tuaev.ru/projects/aggregom/"
