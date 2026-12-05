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

const [cmd, rawLogin] = process.argv.slice(2);
const login = (rawLogin || '').trim().toLowerCase();
const users = load();
if (cmd === 'list') {
  const names = Object.keys(users);
  if (!names.length) console.log('(пользователей нет)');
  for (const n of names) console.log(n + (users[n].disabled ? '  [отключён]' : '') + (users[n].admin ? '  [админ]' : '') + '  создан ' + users[n].created);
} else if (['add', 'passwd', 'disable', 'enable', 'delete', 'admin', 'unadmin'].includes(cmd)) {
  if (!validLogin(login)) die('Укажите логин (a-z, 0-9, . _ -, 2-40 символов)');
  if (cmd === 'add') {
    if (own(users, login)) die('Ошибка: логин «' + login + '» уже есть');
    const pw = genPassword();
    users[login] = Object.assign(hashPassword(pw), { created: new Date().toISOString(), disabled: false });
    save(users);
    console.log('Пользователь: ' + login + '\nПароль (показан один раз): ' + pw);
  } else {
    if (!own(users, login)) die('Ошибка: логина «' + login + '» нет');
    if (cmd === 'admin' || cmd === 'unadmin') {
      if (cmd === 'admin') users[login].admin = true; else delete users[login].admin;
      save(users);
      console.log(login + (cmd === 'admin' ? ' теперь админ' : ' больше не админ'));
    } else if (cmd === 'delete') {
      delete users[login];
      save(users); dropSessions(login);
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
  die('Использование: node server/users.js add|passwd|disable|enable|delete|admin|unadmin <login> | list');
}
