'use strict';
// CLI: node server/users.js add|passwd|disable|enable|list [login]
const path = require('path');
const crypto = require('crypto');
const { loadEnv, writeAtomic, readJson, readMap, own, validLogin, hashPassword } = require('./common');

const CFG = loadEnv();
const USERS_FILE = path.join(CFG.DATA_DIR, 'users.json');
const SESSIONS_FILE = path.join(CFG.DATA_DIR, 'sessions.json');
const ALPHABET = 'abcdefghjkmnpqrstuvwxyzACDEFGHJKLMNPQRTUVWXY346789'; // без похожих: l I 1 O 0 o B 8 S 5 Z 2 i

function genPassword() {
  let s = '';
  for (let i = 0; i < 10; i++) s += ALPHABET[crypto.randomInt(ALPHABET.length)];
  return s;
}
const load = () => readMap(USERS_FILE);
const save = (u) => writeAtomic(USERS_FILE, JSON.stringify(u, null, 2));
function dropSessions(login) {
  const s = readMap(SESSIONS_FILE);
  for (const k of Object.keys(s)) if (s[k].login === login) delete s[k];
  writeAtomic(SESSIONS_FILE, JSON.stringify(s));
}
function die(m) { console.error(m); process.exit(1); }

const [cmd, rawLogin, limitArg, explainArg] = process.argv.slice(2);
const login = (rawLogin || '').trim().toLowerCase();
const users = load();
if (cmd === 'usage') {
  const usage = readMap(path.join(CFG.DATA_DIR, 'usage.json'));
  const ym = new Date().toISOString().slice(0, 7);
  const f = (x) => '$' + (x || 0).toFixed(4);
  console.log('логин'.padEnd(20) + 'всего'.padEnd(12) + 'этот месяц'.padEnd(12) + 'запросов'.padEnd(10) + 'лимит');
  for (const n of Object.keys(users)) {
    const u = own(usage, n) ? usage[n] : { total: 0, requests: 0, byMonth: {} };
    const lim = typeof users[n].limitUsd === 'number' ? '$' + users[n].limitUsd.toFixed(2) : 'нет';
    console.log(n.padEnd(20) + f(u.total).padEnd(12) + f((u.byMonth[ym] || {}).usd).padEnd(12) + String(u.requests).padEnd(10) + lim);
  }
} else if (cmd === 'list') {
  const names = Object.keys(users);
  if (!names.length) console.log('(пользователей нет)');
  for (const n of names) console.log(n + (users[n].disabled ? '  [отключён]' : '') + (users[n].admin ? '  [админ]' : '') + '  создан ' + users[n].created);
} else if (['add', 'passwd', 'disable', 'enable', 'delete', 'admin', 'unadmin', 'limit', 'course'].includes(cmd)) {
  if (!validLogin(login)) die('Укажите логин (a-z, 0-9, . _ -, 2-40 символов)');
  if (cmd === 'add') {
    if (own(users, login)) die('Ошибка: логин «' + login + '» уже есть');
    const pw = genPassword();
    users[login] = Object.assign(hashPassword(pw), { created: new Date().toISOString(), disabled: false });
    save(users);
    console.log('Пользователь: ' + login + '\nПароль (показан один раз): ' + pw);
  } else {
    if (!own(users, login)) die('Ошибка: логина «' + login + '» нет');
    if (cmd === 'course') {
      if (!['en:ru', 'ru:en', 'ru:zh'].includes(limitArg + ':' + explainArg)) die('Использование: course <login> en|ru <ru|en|zh>');
      users[login].learnLang = limitArg; users[login].explainLang = explainArg;
      save(users);
      console.log(login + ': курс ' + (limitArg === 'ru' ? 'русский' : 'английский') + ', объяснения ' + explainArg);
    } else if (cmd === 'limit') {
      if (limitArg === 'none') delete users[login].limitUsd;
      else {
        const v = Number(limitArg);
        if (limitArg === undefined || !Number.isFinite(v) || v < 0) die('Использование: limit <login> <usd|none>');
        users[login].limitUsd = v;
      }
      save(users);
      console.log(login + ': лимит ' + (limitArg === 'none' ? 'снят' : '$' + Number(limitArg).toFixed(2)));
    } else if (cmd === 'admin' || cmd === 'unadmin') {
      if (cmd === 'admin') users[login].admin = true; else delete users[login].admin;
      save(users);
      console.log(login + (cmd === 'admin' ? ' теперь админ' : ' больше не админ'));
    } else if (cmd === 'delete') {
      delete users[login];
      save(users); dropSessions(login);
      const uf = path.join(CFG.DATA_DIR, 'usage.json');
      const usg = readMap(uf);
      if (own(usg, login)) { delete usg[login]; writeAtomic(uf, JSON.stringify(usg, null, 2)); }
      try { require('fs').unlinkSync(path.join(CFG.DATA_DIR, 'conversations', login + '.json')); } catch (e) {}
      console.log(login + ' удалён');
    } else if (cmd === 'passwd') {
      const pw = genPassword();
      Object.assign(users[login], hashPassword(pw));
      save(users); dropSessions(login);
      console.log('Пользователь: ' + login + '\nНовый пароль (показан один раз): ' + pw + '\nСессии сброшены.');
    } else {
      users[login].disabled = cmd === 'disable';
      save(users);
      if (cmd === 'disable') dropSessions(login);
      console.log(login + (cmd === 'disable' ? ' отключён' : ' включён'));
    }
  }
} else {
  die('Использование: node server/users.js add|passwd|disable|enable|delete|admin|unadmin <login> | limit <login> <usd|none> | course <login> en|ru <ru|en|zh> | usage | list');
}
