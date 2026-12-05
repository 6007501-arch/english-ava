#!/usr/bin/env bash
# Заводит учётки AI Lang и печатает пароли ТОЛЬКО в этом терминале (не в чат, не в git).
# Запуск на дев-машине:  bash ~/projects/english-ava/deploy/add-user.sh anton masha petya
# Если учётка уже есть — выдаёт ей новый пароль (старые входы сбрасываются).
set -euo pipefail
[ $# -ge 1 ] || { echo "Укажите логины латиницей, например: anton masha"; exit 1; }
SSH="ssh -i $HOME/.ssh/beautiful_rest_do_ed25519 -o BatchMode=yes root@146.190.98.57"
U="sudo -u ailang -H env ENV_FILE=/opt/ailang/.env DATA_DIR=/opt/ailang/data node /opt/ailang/app/server/users.js"
for L in "$@"; do
  if ! [[ "$L" =~ ^[A-Za-z0-9._-]{2,40}$ ]]; then echo "Пропущен «$L»: только латиница/цифры, 2–40 символов"; continue; fi
  echo "== $L"
  $SSH "cd / && { $U add '$L' 2>/dev/null || $U passwd '$L'; }"
done
echo
echo "Адрес: https://ailang.beautiful-rest.com — логин и пароль выше. Сохраните пароли (например, в заметки телефона)."
