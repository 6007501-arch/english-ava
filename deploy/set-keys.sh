#!/usr/bin/env bash
# Кладёт API-ключи AI Lang в /opt/ailang/.env на сервере (права 600).
# Запуск на дев-машине:  bash ~/projects/english-ava/deploy/set-keys.sh
# Ключи вводятся скрыто, не попадают ни в историю терминала, ни в git, ни в чат.
# Пустой ввод = оставить прежнее значение. Повторный запуск безопасен.
set -euo pipefail
SSH="ssh -i $HOME/.ssh/beautiful_rest_do_ed25519 -o BatchMode=yes root@146.190.98.57"

ask() { local v; read -r -s -p "$1 (Enter — не менять): " v; echo >&2; printf '%s' "$v" | tr -d '[:space:]'; }

A=$(ask "Ключ Anthropic (sk-ant-...)")
O=$(ask "Ключ OpenAI (sk-...)")
E=$(ask "Ключ ElevenLabs")

if [ -z "$A$O$E" ]; then echo "Ничего не введено — ничего не изменено."; exit 0; fi

# Передаём через stdin, а не аргументами — ключи не видны в списке процессов.
printf 'ANTHROPIC_API_KEY=%s\nOPENAI_API_KEY=%s\nELEVENLABS_API_KEY=%s\n' "$A" "$O" "$E" | $SSH '
set -e
F=/opt/ailang/.env
umask 077
[ -f "$F" ] || : > "$F"
cp "$F" "$F.tmp"
while IFS== read -r k v; do
  [ -n "$v" ] || continue
  if grep -q "^$k=" "$F.tmp"; then
    grep -v "^$k=" "$F.tmp" > "$F.tmp2"; mv "$F.tmp2" "$F.tmp"
  fi
  printf "%s=%s\n" "$k" "$v" >> "$F.tmp"
done
chown ailang:ailang "$F.tmp"; chmod 600 "$F.tmp"; mv "$F.tmp" "$F"
sudo -H -u ailang pm2 reload ailang --update-env >/dev/null 2>&1 || true
for k in ANTHROPIC_API_KEY OPENAI_API_KEY ELEVENLABS_API_KEY; do
  if grep -q "^$k=..*" "$F"; then echo "  $k: есть"; else echo "  $k: НЕТ"; fi
done
'
echo "ГОТОВО $(date "+%d.%m.%Y %H:%M") — ключи на сервере. Напишите в штаб: «ключи AI Lang положил»."
