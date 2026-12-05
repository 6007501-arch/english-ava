# AI Lang — сервер

Сервер 146.190.98.57 (DigitalOcean, общий с сайтом Beautiful Rest). Адрес: https://ailang.beautiful-rest.com

## 1. Первичная настройка (один раз, руками, от root)

1. Пользователь и каталоги:
   ```
   useradd -r -m -d /home/ailang -s /usr/sbin/nologin ailang
   mkdir -p /opt/ailang/app /opt/ailang/data /var/www/acme
   chown -R ailang:ailang /opt/ailang
   touch /opt/ailang/.env && chown ailang:ailang /opt/ailang/.env && chmod 600 /opt/ailang/.env
   ```
   Нужны Node 22, pm2 (глобально), rsync.
2. Автозапуск pm2: `pm2 startup systemd -u ailang --hp /home/ailang` (выполнить напечатанную команду).
3. nginx, сначала только порт 80:
   ```
   cp deploy/nginx-ailang-http.conf /etc/nginx/sites-available/ailang
   ln -s /etc/nginx/sites-available/ailang /etc/nginx/sites-enabled/ailang
   nginx -t && systemctl reload nginx
   ```
4. Сертификат: `certbot certonly --webroot -w /var/www/acme -d ailang.beautiful-rest.com --deploy-hook "systemctl reload nginx"`
5. Полный конфиг: `cp deploy/nginx-ailang.conf /etc/nginx/sites-available/ailang && nginx -t && systemctl reload nginx`
   Только reload, никогда restart: на сервере живёт Beautiful Rest.
6. Первая выкладка и ключи — см. ниже.

## 2. Выкладка

С дев-машины: `cd ~/projects/english-ava && ./deploy.sh`. Копирует файлы, перезапускает pm2, проверяет, что `/api/me` отвечает 401. Повторять можно сколько угодно.

## 3. Ключи API

`bash ~/projects/english-ava/deploy/set-keys.sh` — спрашивает ключи скрыто, пишет в `/opt/ailang/.env` (600), перезагружает сервис. Пустой ввод — не менять.

## 4. Пользователи

Проще всего с дев-машины: `bash deploy/add-user.sh anton masha` — заводит (или выдаёт новый пароль) и печатает пароли только в терминале.


На сервере от root:
```
sudo -u ailang -H env ENV_FILE=/opt/ailang/.env node /opt/ailang/app/server/users.js add <логин>
... passwd <логин>     # новый пароль, сессии сбрасываются
... disable <логин>    # отключить (enable — вернуть)
... delete <логин>     # удалить
... list
```
Пароль печатается один раз.

## 4а. Админ и приглашения (этап 1.5)

- Назначить админа: `... users.js admin <логин>` (снять — `unadmin`). Поле `admin:true` в `users.json`.
- Админ видит в ⚙ кнопку «Пользователи» (страница `admin.html`): список, «Отключить/Включить», «Сбросить пароль», «Создать ссылку» для приглашения.
- Приглашение: одноразовая ссылка `https://<адрес>/register.html#t=<токен>` (токен в hash, в логи nginx не попадает). Действует 7 дней. На сервере хранится только sha256 токена (`/opt/ailang/data/invites.json`). Человек сам выбирает имя и пароль (от 8 символов) и сразу входит.
- Сброс пароля: старый пароль перестаёт работать, сессии гасятся, админ получает ссылку того же типа; по ней человек задаёт новый пароль.
- Смена своего пароля — в ⚙ → «Аккаунт»; остальные устройства разлогиниваются.
- Запасной путь без интерфейса: `deploy/add-user.sh <логины>`.

## 4б. Расходы и лимит (этап 1.6)

- Сервер считает стоимость каждого запроса в USD и копит по учётке в `/opt/ailang/data/usage.json` (всего, по месяцам, по сервисам). Файла нет — создаётся сам.
- Цены: Claude — по токенам из ответа (таблица `PRICES` в `server.js`, можно переопределить env `PRICES_JSON`); Whisper — `PRICE_WHISPER_PER_MIN` (0.006 $/мин, длительность из ответа, иначе оценка по размеру файла); озвучка — `PRICE_TTS_PER_1K_CHARS` (0.30). Ошибочные ответы провайдера не списываются. В журнале у запроса стоит `$стоимость`.
- Лимит — поле `limitUsd` в `users.json` на весь срок. Потрачено >= лимита: `402 {error:'limit'}` без обращения к провайдеру. Нет поля = без лимита (админ и старые учётки).
- Приглашение задаёт лимит новой учётке (по умолчанию $1) и голос по умолчанию (по умолчанию «Бесплатный»).
- Менять: страница «Пользователи» (кнопка «Изменить лимит», выбор голоса) или `users.js limit <логин> <usd|none>`. Сводка: `users.js usage`. Оценка «сколько реплик на $1»: `node /opt/ailang/app/server/estimate.js` (с теми же `ENV_FILE`/`DATA_DIR`).
- Голос: в настройках есть «Бесплатный голос (браузера)» — запросов `/api/tts` нет. Админ задаёт учётке `defaultVoice` (`browser`/`eleven`); применяется, пока человек на устройстве сам не выбрал голос. `/api/tts` остаётся разрешённым при любом значении — расход ограничивает лимит.
- Для локальной проверки: `ANTHROPIC_BASE`, `OPENAI_BASE`, `ELEVEN_BASE` подменяют адреса провайдеров (по умолчанию боевые).

## 5. Откат

Убрать сайт, не затрагивая Beautiful Rest:
```
sudo -u ailang -H pm2 delete ailang && sudo -u ailang -H pm2 save
rm /etc/nginx/sites-enabled/ailang
nginx -t && systemctl reload nginx
certbot delete --cert-name ailang.beautiful-rest.com
```
Вернуть прошлую версию приложения (deploy.sh оставить текущим): `git checkout <коммит> -- english_ava.html index.html login.html sw.js manifest.json server/ && ./deploy.sh`, затем `git checkout HEAD -- .` чтобы вернуть рабочую копию.

## Заметки
- Данные (пользователи, сессии) — `/opt/ailang/data`, при выкладке не трогаются.
- Старый адрес (GitHub Pages) показывает экран «AI Lang переехал» и переносит прогресс через `#import=`.

- `ALLOWED_ORIGIN` (в .env, по умолчанию `https://ailang.beautiful-rest.com`) — адрес сайта для защиты от чужих запросов. Если адрес сменится — поменять здесь, иначе все POST получат 403.
