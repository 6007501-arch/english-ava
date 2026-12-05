#!/usr/bin/env bash
# Выкладка AI Lang на сервер. Повторяемый. Первичная настройка сервера (пользователь, nginx, certbot) — отдельно, руками.
set -euo pipefail
cd "$(dirname "$0")"
HOST=root@146.190.98.57
KEY=$HOME/.ssh/beautiful_rest_do_ed25519
DEST=/opt/ailang/app
SSH="ssh -i $KEY -o StrictHostKeyChecking=accept-new"

echo "== Копирую файлы на $HOST:$DEST"
rsync -az --delete -e "$SSH" \
  --include='/server/***' --include='/deploy/***' \
  --include='/english_ava.html' --include='/index.html' --include='/login.html' --include='/register.html' --include='/admin.html' \
  --include='/manifest.json' --include='/sw.js' --include='/icon-192.png' \
  --include='/icon-512.png' --include='/ava_avatar.jpg' \
  --exclude='*' ./ "$HOST:$DEST/"

echo "== Права и перезапуск"
$SSH "$HOST" "chown -R ailang:ailang $DEST && cd /opt/ailang && sudo -u ailang -H bash -lc 'pm2 startOrReload $DEST/deploy/ecosystem.config.js && pm2 save'"

echo "== Проверка"
sleep 2
CODE=$($SSH "$HOST" "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3240/api/me" || true)
if [ "$CODE" = "401" ]; then
  echo "ГОТОВО: сервис отвечает (401 без входа — это нормально). $(date '+%F %T')"
else
  echo "ОШИБКА: /api/me вернул '$CODE', ожидалось 401. Смотрите: sudo -u ailang pm2 logs ailang" >&2
  exit 1
fi
