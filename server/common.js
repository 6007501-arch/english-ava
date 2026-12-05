'use strict';
// Общие функции: env, хранилище пользователей/сессий. Без зависимостей.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function loadEnv() {
  const file = process.env.ENV_FILE || '/opt/ailang/.env';
  const env = {};
  try {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (!m || line.trim().startsWith('#')) continue;
      let v = m[2];
      if (/^(".*"|'.*')$/.test(v)) v = v.slice(1, -1);
      env[m[1]] = v;
    }
  } catch (e) { /* нет файла — работаем с process.env */ }
  const get = (k, d) => env[k] || process.env[k] || d;
  return {
    ANTHROPIC_API_KEY: get('ANTHROPIC_API_KEY', ''),
    OPENAI_API_KEY: get('OPENAI_API_KEY', ''),
    ELEVENLABS_API_KEY: get('ELEVENLABS_API_KEY', ''),
    PORT: parseInt(get('PORT', '3240'), 10),
    DATA_DIR: get('DATA_DIR', '/opt/ailang/data'),
    STATIC_DIR: get('STATIC_DIR', path.resolve(__dirname, '..')),
  };
}

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch (e) {}
}

function readJson(file, def) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return def; }
}

function hashPassword(password, saltHex) {
  const salt = saltHex ? Buffer.from(saltHex, 'hex') : crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return { salt: salt.toString('hex'), hash: hash.toString('hex') };
}

function verifyPassword(password, user) {
  const h = crypto.scryptSync(password, Buffer.from(user.salt, 'hex'), 64);
  const want = Buffer.from(user.hash, 'hex');
  return h.length === want.length && crypto.timingSafeEqual(h, want);
}

module.exports = { loadEnv, writeAtomic, readJson, hashPassword, verifyPassword };
