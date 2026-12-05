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
    ALLOWED_ORIGIN: get('ALLOWED_ORIGIN', 'https://ailang.beautiful-rest.com'),
    ANTHROPIC_BASE: get('ANTHROPIC_BASE', 'https://api.anthropic.com'),
    OPENAI_BASE: get('OPENAI_BASE', 'https://api.openai.com'),
    ELEVEN_BASE: get('ELEVEN_BASE', 'https://api.elevenlabs.io'),
    PRICES_JSON: get('PRICES_JSON', ''),
    PRICE_WHISPER_PER_MIN: parseFloat(get('PRICE_WHISPER_PER_MIN', '0.006')),
    PRICE_TTS_PER_1K_CHARS: parseFloat(get('PRICE_TTS_PER_1K_CHARS', '0.30')),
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

// JSON-объект без прототипа: логины вроде __proto__/constructor не задевают Object.prototype
function readMap(file) {
  const parsed = readJson(file, {});
  return Object.assign(Object.create(null), parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {});
}
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const RESERVED = new Set(['__proto__', 'constructor', 'prototype']);
const validLogin = (l) => /^[a-z0-9._-]{2,40}$/.test(l) && !RESERVED.has(l);

module.exports = { readMap, own, validLogin, loadEnv, writeAtomic, readJson, hashPassword, verifyPassword };
