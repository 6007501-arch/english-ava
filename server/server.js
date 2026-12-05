'use strict';
// AI Lang: прокси к Anthropic / OpenAI / ElevenLabs с входом по паролю. Без npm-зависимостей.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { loadEnv, writeAtomic, readJson, readMap, own, validLogin, verifyPassword, hashPassword } = require('./common');

const CFG = loadEnv();
const USERS_FILE = path.join(CFG.DATA_DIR, 'users.json');
const SESSIONS_FILE = path.join(CFG.DATA_DIR, 'sessions.json');
const INVITES_FILE = path.join(CFG.DATA_DIR, 'invites.json');
const COOKIE = 'ailang_sid';
const MAX_AGE = 180 * 24 * 3600;

const STATIC = {
  'index.html': 'text/html; charset=utf-8',
  'english_ava.html': 'text/html; charset=utf-8',
  'login.html': 'text/html; charset=utf-8',
  'register.html': 'text/html; charset=utf-8',
  'admin.html': 'text/html; charset=utf-8',
  'manifest.json': 'application/manifest+json; charset=utf-8',
  'sw.js': 'application/javascript; charset=utf-8',
  'icon-192.png': 'image/png',
  'icon-512.png': 'image/png',
  'ava_avatar.jpg': 'image/jpeg',
};
const VOICES = new Set(['browser', 'eleven']);
const LEARN = new Set(['en', 'ru']);
const EXPLAIN = new Set(['ru', 'en', 'zh']);
const COURSE_PAIRS = new Set(['en:ru', 'ru:en', 'ru:zh']);
const courseOk = (l, e) => COURSE_PAIRS.has(l + ':' + e);
const courseOf = (u) => ({ learnLang: LEARN.has(u.learnLang) ? u.learnLang : 'en', explainLang: EXPLAIN.has(u.explainLang) ? u.explainLang : 'ru' });
const MODELS = new Set(['claude-sonnet-5-5', 'claude-haiku-5-5']);

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const log = (login, p, status, cost) =>
  console.log(new Date().toISOString() + ' ' + (login || '-') + ' ' + p + ' ' + status + (cost ? ' $' + cost.toFixed(5) : ''));

// ---- стоимость и учёт расходов (USD) ----
const USAGE_FILE = path.join(CFG.DATA_DIR, 'usage.json');
const PRICES = {
  'claude-sonnet-5-5': { in: 2, out: 10, cacheWrite: 2.5, cacheRead: 0.10 },
  'claude-haiku-5-5': { in: 0.10, out: 0.50, cacheWrite: 0.125, cacheRead: 0.01 },
};
try { if (CFG.PRICES_JSON) Object.assign(PRICES, JSON.parse(CFG.PRICES_JSON)); } catch (e) { console.error('PRICES_JSON: неверный JSON, используются цены по умолчанию'); }
const usageDb = readMap(USAGE_FILE);
function addUsage(res, login, service, usd, estimated) {
  if (!(usd > 0)) return;
  res.cost = (res.cost || 0) + usd;
  const u = own(usageDb, login) ? usageDb[login] : (usageDb[login] = { total: 0, requests: 0, byMonth: {}, byService: {} });
  const ym = new Date().toISOString().slice(0, 7);
  u.total += usd; u.requests += 1;
  const mo = u.byMonth[ym] || (u.byMonth[ym] = { usd: 0, requests: 0 });
  mo.usd += usd; mo.requests += 1;
  const sv = u.byService[service] || (u.byService[service] = { usd: 0, requests: 0 });
  sv.usd += usd; sv.requests += 1;
  if (estimated) sv.estimated = (sv.estimated || 0) + 1;
  try { writeAtomic(USAGE_FILE, JSON.stringify(usageDb, null, 2)); } catch (e) { console.error('usage write failed'); }
}
const spentOf = (login) => (own(usageDb, login) ? usageDb[login].total : 0);
const spentMonth = (login) => (own(usageDb, login) ? ((usageDb[login].byMonth[new Date().toISOString().slice(0, 7)] || {}).usd || 0) : 0);
function claudeCost(model, usage) {
  const p = PRICES[model]; if (!p || !usage) return 0;
  const n = (k) => (Number.isFinite(usage[k]) ? usage[k] : 0);
  return (n('input_tokens') * p.in + n('output_tokens') * p.out + n('cache_creation_input_tokens') * p.cacheWrite + n('cache_read_input_tokens') * p.cacheRead) / 1e6;
}
// Резервирование под лимит: параллельные запросы не могут вместе превысить limitUsd
const reserved = new Map(); // login -> Set<{est, t}>
function reserve(res, login, est) {
  const users = getUsers();
  const u = own(users, login) ? users[login] : null;
  if (!u || typeof u.limitUsd !== 'number') return 0; // без лимита — не резервируем
  const set = reserved.get(login) || new Set();
  let sum = 0; for (const x of set) sum += x.est;
  const spent = spentOf(login);
  if (spent + sum + est > u.limitUsd) { send(res, 402, { error: 'limit', spent, limit: u.limitUsd }); return 402; }
  if (set.size >= 2) { send(res, 429, { error: 'busy' }); return 429; }
  const item = { est, t: Date.now(), login };
  set.add(item); reserved.set(login, set);
  res.resv = item;
  return 0;
}
function dropResv(item) {
  const set = reserved.get(item.login);
  if (set) { set.delete(item); if (!set.size) reserved.delete(item.login); }
}
function release(res) { // идемпотентно
  if (!res.resv) return;
  dropResv(res.resv);
  res.resv = null;
}
setInterval(() => { // резерв живёт не дольше 3 минут
  const cut = Date.now() - 3 * 60 * 1000;
  for (const set of [...reserved.values()]) for (const x of [...set]) if (x.t < cut) dropResv(x);
}, 30 * 1000).unref();

// ---- сессии ----
let sessions = Object.create(null); // sha256(token) -> {login, created}; перечитывается при изменении файла (users.js гасит сессии)
let sessionsMtime = -1;
function fileMtime() { try { return fs.statSync(SESSIONS_FILE).mtimeMs; } catch (e) { return 0; } }
function refreshSessions() {
  const m = fileMtime();
  if (m !== sessionsMtime) { sessions = readMap(SESSIONS_FILE); sessionsMtime = m; }
}
function saveSessions() { writeAtomic(SESSIONS_FILE, JSON.stringify(sessions)); sessionsMtime = fileMtime(); }
function purgeSessions() {
  refreshSessions();
  const now = Date.now(); let ch = false;
  for (const k of Object.keys(sessions)) {
    if (!sessions[k] || now - sessions[k].created > MAX_AGE * 1000) { delete sessions[k]; ch = true; }
  }
  if (ch) saveSessions();
}
function purgeInvites() {
  const inv = getInvites(); const cut = Date.now() - 30 * 86400000; let ch = false;
  for (const k of Object.keys(inv)) {
    const i = inv[k];
    if ((i.usedBy && (i.usedAt || 0) < cut) || (!i.usedBy && i.expires < cut)) { delete inv[k]; ch = true; }
  }
  if (ch) saveInvites(inv);
}
function getUsers() { return readMap(USERS_FILE); }
function saveUsers(u) { writeAtomic(USERS_FILE, JSON.stringify(u, null, 2)); }
function getInvites() { return readMap(INVITES_FILE); }
function saveInvites(i) { writeAtomic(INVITES_FILE, JSON.stringify(i, null, 2)); }
function createSession(login) {
  const token = crypto.randomBytes(32).toString('hex');
  refreshSessions();
  sessions[sha256(token)] = { login, created: Date.now() };
  saveSessions();
  return token;
}
function dropUserSessions(login, exceptHash) {
  refreshSessions();
  for (const k of Object.keys(sessions)) if (sessions[k].login === login && k !== exceptHash) delete sessions[k];
  saveSessions();
}
const lastTouch = new Map();
function touchSeen(login) {
  const now = Date.now();
  if (now - (lastTouch.get(login) || 0) < 3600 * 1000) return;
  lastTouch.set(login, now);
  const users = getUsers();
  if (!own(users, login)) return;
  const prev = Date.parse(users[login].lastSeen || 0) || 0;
  if (now - prev < 3600 * 1000) return;
  users[login].lastSeen = new Date(now).toISOString();
  saveUsers(users);
}
function parseCookie(req) {
  const h = req.headers.cookie || '';
  for (const part of h.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === COOKIE) return part.slice(i + 1).trim();
  }
  return '';
}
function currentSession(req) {
  const tok = parseCookie(req);
  if (!tok) return null;
  refreshSessions();
  const sk = sha256(tok);
  const s = own(sessions, sk) ? sessions[sk] : null;
  if (!s) return null;
  if (Date.now() - s.created > MAX_AGE * 1000) return null;
  const users = getUsers();
  const u = own(users, s.login) ? users[s.login] : null;
  if (!u || u.disabled) return null;
  touchSeen(s.login);
  return { login: s.login, hash: sha256(tok), admin: u.admin === true };
}

// ---- лимиты ----
const failed = new Map(); // ip -> [timestamps]
function clientIp(req) {
  const ra = req.socket.remoteAddress || '';
  const local = ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1';
  if (local && req.headers['x-real-ip']) return String(req.headers['x-real-ip']).trim();
  return ra;
}
function failCount(ip) {
  const now = Date.now();
  const a = (failed.get(ip) || []).filter((t) => now - t < 15 * 60 * 1000);
  failed.set(ip, a);
  return a.length;
}
const usage = new Map(); // login -> {min:[ts], dayStart, day}
function rateOk(login) {
  const now = Date.now();
  let u = usage.get(login);
  if (!u) { u = { min: [], dayStart: now, day: 0 }; usage.set(login, u); }
  u.min = u.min.filter((t) => now - t < 60000);
  if (now - u.dayStart >= 86400000) { u.dayStart = now; u.day = 0; }
  if (u.min.length >= 40 || u.day >= 2000) return false;
  u.min.push(now); u.day++;
  return true;
}
setInterval(() => {
  const now = Date.now();
  for (const [ip, a] of failed) if (!a.some((t) => now - t < 15 * 60 * 1000)) failed.delete(ip);
}, 10 * 60 * 1000).unref();

// ---- вспомогательное ----
function send(res, status, obj, headers) {
  const body = JSON.stringify(obj);
  res.writeHead(status, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  }, headers || {}));
  res.end(body);
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', (c) => {
      n += c.length;
      if (n > limit) { chunks.length = 0; req.pause(); req.removeAllListeners('data'); reject(Object.assign(new Error('too large'), { status: 413 })); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
function bodyFail(res, e) {
  if (e && e.status === 413) {
    send(res, 413, { error: 'too_large' }, { Connection: 'close' });
    res.on('finish', () => { try { res.req.destroy(); } catch (x) {} });
    return 413;
  }
  send(res, 400, { error: 'bad_request' });
  return 400;
}
// Ответ провайдера: 2xx как есть; ошибки — без сырого тела и без возможных ключей
function scrub(t) {
  return String(t || '').replace(/sk-[A-Za-z0-9_\-]+/g, '***').replace(/[A-Za-z0-9_\-]{32,}/g, '***').slice(0, 200);
}
function providerReply(res, r, txt, service) {
  if (r.ok) {
    res.writeHead(r.status, { 'Content-Type': r.headers.get('content-type') || 'application/json', 'Cache-Control': 'no-store' });
    res.end(txt);
    return r.status;
  }
  if (r.status === 401 || r.status === 403) {
    send(res, 502, { error: 'upstream_auth', service });
    return 502;
  }
  let msg = '';
  try {
    const j = JSON.parse(txt);
    const e = j.error;
    msg = (e && (e.type || e.code)) || (j.detail && (j.detail.status || j.detail.type)) || (typeof e === 'string' ? e : '') || '';
  } catch (x) {}
  send(res, r.status, { error: 'upstream', status: r.status, message: scrub(msg) || 'error' });
  return r.status;
}
function setCookie(token, maxAge) {
  return COOKIE + '=' + token + '; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=' + maxAge;
}

// ---- обработчики ----
async function handleLogin(req, res, ctx) {
  const ip = 'login:' + clientIp(req);
  if (failCount(ip) >= 10) return [429, send(res, 429, { error: 'too_many_attempts' })][0];
  let body;
  try { body = JSON.parse((await readBody(req, 4096)).toString('utf8')); } catch (e) {
    if (e && e.status === 413) return bodyFail(res, e);
    body = null;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    failCount(ip); failed.get(ip).push(Date.now());
    send(res, 400, { error: 'bad_request' });
    return 400;
  }
  const login = String(body.login || '').trim().toLowerCase();
  const password = String(body.password || '');
  const users0 = getUsers();
  const u = own(users0, login) ? users0[login] : null;
  let ok = false;
  if (u && typeof u.salt === 'string') {
    try { ok = verifyPassword(password, u) && !u.disabled; } catch (e) { ok = false; }
  } else {
    // выравниваем время ответа
    try { verifyPassword(password, { salt: '00'.repeat(16), hash: '00'.repeat(64) }); } catch (e) {}
  }
  if (!ok) {
    failCount(ip);
    failed.get(ip).push(Date.now());
    ctx.login = login;
    return [401, send(res, 401, { error: 'credentials' })][0];
  }
  const token = createSession(login);
  ctx.login = login;
  send(res, 200, { login }, { 'Set-Cookie': setCookie(token, MAX_AGE) });
  return 200;
}

// чтение тела ответа провайдера; при обрыве клиентом списываем оценку, как при обрыве на fetch
async function providerText(r, res, service, est) {
  try { return await r.text(); } catch (e) {
    if (res.ac.signal.aborted || (e && e.name === 'TimeoutError')) addUsage(res, res.acct, service, est, true);
    send(res, 502, { error: 'upstream' });
    return null;
  }
}

async function proxyClaude(req, res, sess) {
  let body;
  try { body = JSON.parse((await readBody(req, 200 * 1024)).toString('utf8')); } catch (e) {
    return bodyFail(res, e);
  }
  if (!body || typeof body !== 'object' || !MODELS.has(body.model) || !Array.isArray(body.messages)) {
    return send(res, 400, { error: 'bad_request' }), 400;
  }
  const out = { model: body.model, messages: body.messages };
  const mt = parseInt(body.max_tokens, 10);
  out.max_tokens = Math.min(mt > 0 ? mt : 1024, 2048);
  if (body.system !== undefined) out.system = body.system;
  if (typeof body.temperature === 'number') out.temperature = body.temperature;
  if (!CFG.ANTHROPIC_API_KEY) return send(res, 503, { error: 'not_configured' }), 503;
  const pr = PRICES[out.model];
  const est = (JSON.stringify(out).length / 3 * pr.in + out.max_tokens * pr.out) / 1e6;
  const rc = reserve(res, res.acct, est);
  if (rc) return rc;
  let r;
  try {
    r = await fetch(CFG.ANTHROPIC_BASE + '/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': CFG.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify(out),
      signal: AbortSignal.any([res.ac.signal, AbortSignal.timeout(110000)]),
    });
  } catch (e) {
    if (res.ac.signal.aborted) addUsage(res, res.acct, 'claude', est, true); // клиент оборвал: списываем оценку
    return send(res, 502, { error: 'upstream' }), 502;
  }
  const txt = await providerText(r, res, 'claude', est);
  if (txt === null) return 502;
  if (r.ok) { try { addUsage(res, res.acct, 'claude', claudeCost(out.model, JSON.parse(txt).usage)); } catch (e) {} }
  return providerReply(res, r, txt, 'anthropic');
}

// ---- разговоры (хранятся на сервере по учётке) ----
const CONV_DIR = path.join(CFG.DATA_DIR, 'conversations');
const CONV_FILE_MAX = 10 * 1024 * 1024;
const summarizing = new Set(); // login/id: сводка уже идёт
const convTooBig = (login, extra) => { try { return fs.statSync(convFile(login)).size + extra > CONV_FILE_MAX; } catch (e) { return false; } };
const CONV_MAX = 200, CONV_MSGS_MAX = 1000, CONV_TEXT_MAX = 4000;
const SUM_TRIGGER = 30, SUM_KEEP = 20;
const convFile = (login) => path.join(CONV_DIR, login + '.json');
const convLoad = (login) => readMap(convFile(login));
function convSave(login, map) {
  const ids = Object.keys(map);
  if (ids.length > CONV_MAX) { // сначала пустые, потом самые старые
    ids.sort((a, b) => (map[b].messages.length ? 1 : 0) - (map[a].messages.length ? 1 : 0) || map[b].updated - map[a].updated);
    for (const id of ids.slice(CONV_MAX)) delete map[id];
  }
  writeAtomic(convFile(login), JSON.stringify(map));
}
const CONV_ID_RE = /^[0-9a-f]{16}$/;
const CONV_ROUTE_RE = /^\/api\/conversations(?:\/([^/]+)(?:\/(messages|summarize))?)?$/;
function convDir() { try { fs.mkdirSync(CONV_DIR, { recursive: true, mode: 0o700 }); } catch (e) {} }

async function proxySummarize(req, res, login, conv0Id) {
  if (!CFG.ANTHROPIC_API_KEY) return send(res, 503, { error: 'not_configured' }), 503;
  const map0 = convLoad(login);
  const c0 = own(map0, conv0Id) ? map0[conv0Id] : null;
  if (!c0) return send(res, 404, { error: 'not_found' }), 404;
  const from = c0.summarizedUpTo | 0, to = c0.messages.length - SUM_KEEP;
  if (c0.messages.length - from <= SUM_TRIGGER) return send(res, 200, { summarized: false, summary: c0.summary || '', summarizedUpTo: from }), 200;
  let tr = c0.messages.slice(from, to).map((m) => (m.role === 'user' ? 'Student: ' : 'Ava: ') + String(m.text).slice(0, 600)).join('\n');
  if (tr.length > 40000) tr = tr.slice(tr.length - 40000);
  const out = {
    model: 'claude-haiku-5-5', max_tokens: 400,
    system: c0.lang === 'ru'
      ? 'You summarize a conversation between Ava (a Russian teacher) and a beginner (A0-A1) student; Ava\'s lines may be JSON, use only the "ru" and "translation" fields. Write 5-8 short lines in English: what they talked about, facts about the student (name, job, family, interests), words and phrases already learned, and the student\'s typical mistakes. No markdown. Plain text only.'
      : 'You summarize a conversation between Ava (an English teacher) and a Russian-speaking Pre-Intermediate student. Write 5-8 short lines in English: what they talked about, facts about the student (name, job, family, interests), and the student\'s typical mistakes. No markdown. Plain text only.',
    messages: [{ role: 'user', content: (c0.summary ? 'Previous summary:\n' + c0.summary + '\n\nNew part of the conversation:\n' : 'Conversation:\n') + tr }],
  };
  const pr = PRICES[out.model];
  const est = (JSON.stringify(out).length / 3 * pr.in + out.max_tokens * pr.out) / 1e6;
  const rc = reserve(res, login, est);
  if (rc) return rc;
  let r;
  try {
    r = await fetch(CFG.ANTHROPIC_BASE + '/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': CFG.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify(out),
      signal: AbortSignal.any([res.ac.signal, AbortSignal.timeout(110000)]),
    });
  } catch (e) {
    if (res.ac.signal.aborted) addUsage(res, login, 'claude', est, true);
    return send(res, 502, { error: 'upstream' }), 502;
  }
  const txt = await providerText(r, res, 'claude', est);
  if (txt === null) return 502;
  if (!r.ok) return providerReply(res, r, txt, 'anthropic');
  let j = null; try { j = JSON.parse(txt); } catch (e) {}
  if (j) addUsage(res, login, 'claude', claudeCost(out.model, j.usage));
  let sum = '';
  if (j && Array.isArray(j.content)) for (const b of j.content) if (b && b.type === 'text' && typeof b.text === 'string') sum += b.text;
  sum = sum.trim().slice(0, 3000);
  if (!sum) return send(res, 502, { error: 'upstream' }), 502;
  const map = convLoad(login); // между await разговор мог измениться
  const c = own(map, conv0Id) ? map[conv0Id] : null;
  if (!c) return send(res, 404, { error: 'not_found' }), 404;
  if ((c.summarizedUpTo | 0) === from) { c.summary = sum; c.summarizedUpTo = to; convSave(login, map); }
  send(res, 200, { summarized: true, summary: c.summary, summarizedUpTo: c.summarizedUpTo });
  return 200;
}

async function handleConversations(req, res, login, pathname, m) {
  const id = m[1], sub = m[2];
  if (!id) {
    if (req.method === 'GET') {
      const map = convLoad(login);
      const list = Object.values(map).filter((c) => c.messages.length).sort((a, b) => b.updated - a.updated)
        .map((c) => ({ id: c.id, title: c.title, topic: c.topic, updated: c.updated, count: c.messages.length, lang: c.lang === 'ru' ? 'ru' : 'en' }));
      return send(res, 200, { conversations: list }), 200;
    }
    if (req.method === 'POST') {
      const b = await jsonBody(req, res, 4 * 1024, true);
      if (b === undefined) return 400;
      const topic = typeof b.topic === 'string' ? b.topic.replace(/\s+/g, ' ').trim().slice(0, 100) : '';
      if (!rateOk(login)) return send(res, 429, { error: 'rate' }), 429;
      if (convTooBig(login, 1024)) return send(res, 409, { error: 'full' }), 409;
      const lang = b.lang === 'ru' ? 'ru' : 'en';
      const now = Date.now();
      const map = convLoad(login);
      for (const k of Object.keys(map)) if (!map[k].messages.length && now - map[k].updated > 3600e3) delete map[k]; // брошенные пустые
      const c = { id: crypto.randomBytes(8).toString('hex'), title: topic || (lang === 'ru' ? 'Free conversation' : 'Свободный разговор'), topic, lang, created: now, updated: now, messages: [], summary: '', summarizedUpTo: 0 };
      map[c.id] = c; convSave(login, map);
      return send(res, 200, c), 200;
    }
    return send(res, 404, { error: 'not_found' }), 404;
  }
  if (!CONV_ID_RE.test(id)) return send(res, 404, { error: 'not_found' }), 404;
  if (sub === 'summarize' && req.method === 'POST') {
    if (!rateOk(login)) return send(res, 429, { error: 'rate' }), 429;
    const key = login + '/' + id;
    if (summarizing.has(key)) return send(res, 409, { error: 'busy' }), 409;
    summarizing.add(key);
    res.acct = login;
    try { return await proxySummarize(req, res, login, id); } finally { summarizing.delete(key); }
  }
  let b = null;
  if (sub === 'messages' && req.method === 'POST') { // тело читаем ДО загрузки файла: между convLoad и convSave нет await
    if (!rateOk(login)) return send(res, 429, { error: 'rate' }), 429;
    b = await jsonBody(req, res, 16 * 1024);
    if (b === undefined) return 400;
  }
  const map = convLoad(login);
  const c = own(map, id) ? map[id] : null;
  if (!c) return send(res, 404, { error: 'not_found' }), 404;
  if (!sub && req.method === 'GET') return send(res, 200, c), 200;
  if (!sub && req.method === 'DELETE') { delete map[id]; convSave(login, map); return send(res, 200, { ok: true }), 200; }
  if (sub === 'messages' && req.method === 'POST') {
    if ((b.role !== 'user' && b.role !== 'assistant') || typeof b.text !== 'string' || !b.text.trim()) return send(res, 400, { error: 'bad_request' }), 400;
    if (c.messages.length >= CONV_MSGS_MAX || convTooBig(login, CONV_TEXT_MAX + 200)) return send(res, 409, { error: 'full' }), 409;
    const now = Date.now();
    c.messages.push({ role: b.role, text: b.text.slice(0, CONV_TEXT_MAX), ts: now });
    c.updated = now;
    convSave(login, map);
    return send(res, 200, { count: c.messages.length }), 200;
  }
  return send(res, 404, { error: 'not_found' }), 404;
}

// multipart: допустимы только части file, model, language (имя в кавычках); model — ровно одна, whisper-1; language — не более одной, en|ru
function multipartModelOk(ct, body) {
  const bm = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(ct);
  if (!bm) return false;
  const parts = body.toString('latin1').split('--' + (bm[1] || bm[2]));
  let count = 0, ok = false, langs = 0, langOk = true;
  for (const p of parts) {
    const he = p.indexOf('\r\n\r\n');
    if (he < 0) continue;
    const nm = /^\s*content-disposition:[^\r\n]*;\s*name="([^"]*)"/im.exec(p.slice(0, he));
    if (!nm || !['file', 'model', 'language'].includes(nm[1])) return false;
    if (nm[1] === 'model') { count++; ok = p.slice(he + 4).replace(/\r\n$/, '') === 'whisper-1'; }
    if (nm[1] === 'language') { langs++; if (!LEARN.has(p.slice(he + 4).replace(/\r\n$/, ''))) langOk = false; }
  }
  return count === 1 && ok && langs <= 1 && langOk;
}

async function proxyStt(req, res) {
  const ct = req.headers['content-type'] || '';
  if (!/^multipart\/form-data/i.test(ct)) return send(res, 400, { error: 'bad_request' }), 400;
  let body;
  try { body = await readBody(req, 12 * 1024 * 1024); } catch (e) {
    return bodyFail(res, e);
  }
  if (!CFG.OPENAI_API_KEY) return send(res, 503, { error: 'not_configured' }), 503;
  if (!multipartModelOk(ct, body)) return send(res, 400, { error: 'bad_model' }), 400;
  const est = Math.max(1, Math.ceil(body.length / 2000)) * CFG.PRICE_WHISPER_PER_MIN / 60;
  const rc = reserve(res, res.acct, est);
  if (rc) return rc;
  let r;
  try {
    r = await fetch(CFG.OPENAI_BASE + '/v1/audio/transcriptions', {
      method: 'POST',
      headers: { 'Content-Type': ct, Authorization: 'Bearer ' + CFG.OPENAI_API_KEY },
      body,
      signal: AbortSignal.any([res.ac.signal, AbortSignal.timeout(110000)]),
    });
  } catch (e) {
    if (res.ac.signal.aborted) addUsage(res, res.acct, 'stt', est, true); // клиент оборвал: списываем оценку
    return send(res, 502, { error: 'upstream' }), 502;
  }
  const txt = await providerText(r, res, 'stt', est);
  if (txt === null) return 502;
  if (r.ok) {
    let secs = null;
    try { const j = JSON.parse(txt); if (j.usage && Number.isFinite(j.usage.seconds)) secs = j.usage.seconds; } catch (e) {}
    const est = secs === null;
    if (est) secs = body.length / 2000;
    addUsage(res, res.acct, 'stt', Math.max(1, Math.ceil(secs)) * CFG.PRICE_WHISPER_PER_MIN / 60, est);
  }
  return providerReply(res, r, txt, 'openai');
}

async function proxyTts(req, res, voiceId) {
  if (!/^[A-Za-z0-9]{10,40}$/.test(voiceId)) return send(res, 400, { error: 'bad_voice' }), 400;
  let body;
  try { body = JSON.parse((await readBody(req, 20 * 1024)).toString('utf8')); } catch (e) {
    return bodyFail(res, e);
  }
  if (!body || typeof body.text !== 'string' || !body.text.trim() || body.text.length > 1500) {
    return send(res, 400, { error: 'bad_request' }), 400;
  }
  const out = { text: body.text };
  // Только две модели; flash стоит вдвое дешевле (0.5 кредита за символ).
  const TTS_MODELS = { eleven_multilingual_v2: 1, eleven_flash_v2_5: 0.5 };
  out.model_id = Object.prototype.hasOwnProperty.call(TTS_MODELS, body.model_id) ? body.model_id : 'eleven_multilingual_v2';
  if (body.voice_settings && typeof body.voice_settings === 'object') out.voice_settings = body.voice_settings;
  if (!CFG.ELEVENLABS_API_KEY) return send(res, 503, { error: 'not_configured' }), 503;
  const est = out.text.length / 1000 * CFG.PRICE_TTS_PER_1K_CHARS * TTS_MODELS[out.model_id];
  const rc = reserve(res, res.acct, est);
  if (rc) return rc;
  let r;
  try {
    r = await fetch(CFG.ELEVEN_BASE + '/v1/text-to-speech/' + voiceId, {
      method: 'POST',
      headers: {
        'xi-api-key': CFG.ELEVENLABS_API_KEY,
        'Content-Type': 'application/json',
        Accept: 'audio/mpeg',
      },
      body: JSON.stringify(out),
      signal: AbortSignal.any([res.ac.signal, AbortSignal.timeout(110000)]),
    });
  } catch (e) {
    if (res.ac.signal.aborted) addUsage(res, res.acct, 'tts', est, true); // клиент оборвал: списываем оценку
    return send(res, 502, { error: 'upstream' }), 502;
  }
  if (!r.ok) return providerReply(res, r, await r.text().catch(() => ''), 'elevenlabs');
  res.writeHead(r.status, {
    'Content-Type': r.headers.get('content-type') || 'audio/mpeg',
    'Cache-Control': 'no-store',
  });
  if (!r.body) { res.end(); return r.status; }
  try {
    for await (const chunk of r.body) {
      if (res.destroyed) break;
      if (!res.write(chunk)) await new Promise((ok) => {
        const done = () => { res.removeListener('drain', done); res.removeListener('close', done); ok(); };
        res.once('drain', done); res.once('close', done);
      });
    }
  } catch (e) { /* обрыв */ }
  if (res.destroyed) res.ac.abort();
  res.end();
  addUsage(res, res.acct, 'tts', est, res.destroyed || res.ac.signal.aborted);
  return r.status;
}


// ---- регистрация, приглашения, админка, пароль ----
function failIp(ip) { failCount(ip); failed.get(ip).push(Date.now()); }
async function jsonBody(req, res, limit, optional) {
  let raw;
  try { raw = (await readBody(req, limit)).toString('utf8'); } catch (e) { bodyFail(res, e); return undefined; }
  if (optional && !raw.trim()) return {};
  try {
    const b = JSON.parse(raw);
    if (b && typeof b === 'object' && !Array.isArray(b)) return b;
  } catch (e) {}
  send(res, 400, { error: 'bad_request' });
  return undefined;
}
function findInvite(token) {
  if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) return null;
  const invites = getInvites();
  const id = sha256(token);
  const inv = own(invites, id) ? invites[id] : null;
  if (!inv || inv.usedBy || inv.expires <= Date.now()) return null;
  return { invites, id, inv };
}
function newInvite(createdBy, days, note, resetFor, limitUsd, defaultVoice, course) {
  const token = crypto.randomBytes(32).toString('hex');
  const invites = getInvites();
  const now = Date.now();
  const rec = { created: now, expires: now + days * 86400000, createdBy, note: note || '' };
  if (resetFor) rec.resetFor = resetFor;
  if (typeof limitUsd === 'number') rec.limitUsd = limitUsd;
  if (VOICES.has(defaultVoice)) rec.defaultVoice = defaultVoice;
  if (course) { rec.learnLang = course.learnLang; rec.explainLang = course.explainLang; }
  invites[sha256(token)] = rec;
  saveInvites(invites);
  return token;
}
function inviteUrl(req, token) {
  let host = String(req.headers.host || '');
  if (!/^[A-Za-z0-9.\-]+(:\d+)?$/.test(host)) host = 'ailang.beautiful-rest.com';
  return 'https://' + host + '/register.html#t=' + token;
}
async function handleRegisterCheck(req, res) {
  const ip = 'reg:' + clientIp(req);
  if (failCount(ip) >= 10) return send(res, 429, { error: 'too_many_attempts' }), 429;
  const b = await jsonBody(req, res, 4096);
  if (!b) return 400;
  const f = findInvite(b.token);
  if (!f) { failIp(ip); return send(res, 400, { error: 'invite' }), 400; }
  send(res, 200, f.inv.resetFor ? { reset: true, login: f.inv.resetFor } : { reset: false });
  return 200;
}
async function handleRegister(req, res, ctx) {
  const ip = 'reg:' + clientIp(req);
  if (failCount(ip) >= 10) return send(res, 429, { error: 'too_many_attempts' }), 429;
  const b = await jsonBody(req, res, 4096);
  if (!b) { failIp(ip); return 400; }
  const f = findInvite(b.token);
  if (!f) { failIp(ip); return send(res, 400, { error: 'invite' }), 400; }
  const password = typeof b.password === 'string' ? b.password : '';
  if (password.length < 8 || password.length > 200) { failIp(ip); return send(res, 400, { error: 'weak_password' }), 400; }
  const users = getUsers();
  let login;
  if (f.inv.resetFor) {
    login = f.inv.resetFor;
    if (!own(users, login)) { failIp(ip); return send(res, 400, { error: 'invite' }), 400; }
    Object.assign(users[login], hashPassword(password));
  } else {
    login = String(b.login || '').trim().toLowerCase();
    if (!validLogin(login)) { failIp(ip); return send(res, 400, { error: 'bad_login' }), 400; }
    if (own(users, login)) { failIp(ip); return send(res, 409, { error: 'taken' }), 409; }
    users[login] = Object.assign(hashPassword(password), { created: new Date().toISOString(), disabled: false });
    if (typeof f.inv.limitUsd === 'number') users[login].limitUsd = f.inv.limitUsd;
    if (VOICES.has(f.inv.defaultVoice)) users[login].defaultVoice = f.inv.defaultVoice;
    if (LEARN.has(f.inv.learnLang)) users[login].learnLang = f.inv.learnLang;
    if (EXPLAIN.has(f.inv.explainLang)) users[login].explainLang = f.inv.explainLang;
  }
  saveUsers(users);
  f.inv.usedBy = login; f.inv.usedAt = Date.now();
  saveInvites(f.invites);
  if (f.inv.resetFor) dropUserSessions(login);
  const token = createSession(login);
  ctx.login = login;
  send(res, 200, { login }, { 'Set-Cookie': setCookie(token, MAX_AGE) });
  return 200;
}
async function handlePassword(req, res, sess) {
  const ip = 'pw:' + clientIp(req);
  if (failCount(ip) >= 10) return send(res, 429, { error: 'too_many_attempts' }), 429;
  const b = await jsonBody(req, res, 4096);
  if (!b) return 400;
  const users = getUsers();
  const u = own(users, sess.login) ? users[sess.login] : null;
  let ok = false;
  try { ok = !!u && typeof b.old === 'string' && verifyPassword(b.old, u); } catch (e) {}
  if (!ok) { failIp(ip); return send(res, 403, { error: 'wrong_old' }), 403; }
  if (typeof b.new !== 'string' || b.new.length < 8 || b.new.length > 200) return send(res, 400, { error: 'weak_password' }), 400;
  Object.assign(u, hashPassword(b.new));
  saveUsers(users);
  dropUserSessions(sess.login, sess.hash);
  send(res, 200, { ok: true });
  return 200;
}
function invitePublic(id, i) {
  const now = Date.now();
  return {
    id: id.slice(0, 16), note: i.note || '', created: i.created, expires: i.expires,
    limitUsd: typeof i.limitUsd === 'number' ? i.limitUsd : null, defaultVoice: i.defaultVoice || null, learnLang: courseOf(i).learnLang, explainLang: courseOf(i).explainLang, createdBy: i.createdBy, resetFor: i.resetFor || null, usedBy: i.usedBy || null, usedAt: i.usedAt || null,
    status: i.usedBy ? 'used' : (i.expires <= now ? 'expired' : 'active'),
  };
}
async function handleAdmin(req, res, sess, pathname) {
  if (!sess.admin) return send(res, 403, { error: 'forbidden' }), 403;
  const m = req.method;
  if (pathname === '/api/admin/invites' && m === 'POST') {
    const b = await jsonBody(req, res, 4096, true);
    if (!b) return 400;
    let days = 7;
    if (b.days !== undefined) {
      days = Number(b.days);
      if (!Number.isInteger(days) || days < 1 || days > 30) return send(res, 400, { error: 'bad_days' }), 400;
    }
    let note = '';
    if (b.note !== undefined) {
      if (typeof b.note !== 'string' || b.note.length > 60) return send(res, 400, { error: 'bad_note' }), 400;
      note = b.note.trim();
    }
    let limitUsd = 1;
    if (b.limitUsd !== undefined) {
      if (b.limitUsd === null) limitUsd = null;
      else if (typeof b.limitUsd === 'number' && b.limitUsd >= 0 && b.limitUsd <= 10000) limitUsd = b.limitUsd;
      else return send(res, 400, { error: 'bad_limit' }), 400;
    }
    let defaultVoice = 'browser';
    if (b.defaultVoice !== undefined) {
      if (!VOICES.has(b.defaultVoice)) return send(res, 400, { error: 'bad_voice' }), 400;
      defaultVoice = b.defaultVoice;
    }
    let course = null;
    if (b.learnLang !== undefined || b.explainLang !== undefined) {
      const l = b.learnLang === undefined ? 'en' : b.learnLang;
      const e = b.explainLang === undefined ? (l === 'ru' ? 'en' : 'ru') : b.explainLang;
      if (!courseOk(l, e)) return send(res, 400, { error: 'bad_course' }), 400;
      course = { learnLang: l, explainLang: e };
    }
    const token = newInvite(sess.login, days, note, null, limitUsd, defaultVoice, course);
    send(res, 200, { url: inviteUrl(req, token), days, limitUsd, defaultVoice, learnLang: course ? course.learnLang : 'en', explainLang: course ? course.explainLang : 'ru' });
    return 200;
  }
  if (pathname === '/api/admin/invites' && m === 'GET') {
    const inv = getInvites();
    const list = Object.keys(inv).map((k) => invitePublic(k, inv[k])).sort((a, b) => b.created - a.created);
    send(res, 200, { invites: list });
    return 200;
  }
  let mm = pathname.match(/^\/api\/admin\/invites\/([0-9a-f]{16})$/);
  if (mm && m === 'DELETE') {
    const inv = getInvites();
    const key = Object.keys(inv).find((k) => k.slice(0, 16) === mm[1]);
    if (!key) return send(res, 404, { error: 'not_found' }), 404;
    delete inv[key];
    saveInvites(inv);
    send(res, 200, { ok: true });
    return 200;
  }
  if (pathname === '/api/admin/users' && m === 'GET') {
    const users = getUsers();
    const list = Object.keys(users).map((l) => ({
      login: l, admin: users[l].admin === true, disabled: !!users[l].disabled,
      created: users[l].created || null, lastSeen: users[l].lastSeen || null,
      spentUsd: spentOf(l), spentMonthUsd: spentMonth(l), defaultVoice: VOICES.has(users[l].defaultVoice) ? users[l].defaultVoice : null, limitUsd: typeof users[l].limitUsd === 'number' ? users[l].limitUsd : null,
      learnLang: courseOf(users[l]).learnLang, explainLang: courseOf(users[l]).explainLang,
    }));
    send(res, 200, { users: list });
    return 200;
  }
  mm = pathname.match(/^\/api\/admin\/users\/([^/]+)\/(limit|voice|course)$/);
  if (mm && m === 'POST') {
    let login;
    try { login = decodeURIComponent(mm[1]); } catch (e) { return send(res, 400, { error: 'bad_request' }), 400; }
    const b = await jsonBody(req, res, 1024);
    if (!b) return 400;
    const users = getUsers();
    if (!own(users, login)) return send(res, 404, { error: 'not_found' }), 404;
    if (mm[2] === 'course') {
      if (!courseOk(b.learnLang, b.explainLang)) return send(res, 400, { error: 'bad_course' }), 400;
      users[login].learnLang = b.learnLang; users[login].explainLang = b.explainLang;
      saveUsers(users);
      send(res, 200, { ok: true, learnLang: b.learnLang, explainLang: b.explainLang });
      return 200;
    }
    if (mm[2] === 'voice') {
      if (b.defaultVoice === null) delete users[login].defaultVoice;
      else if (VOICES.has(b.defaultVoice)) users[login].defaultVoice = b.defaultVoice;
      else return send(res, 400, { error: 'bad_voice' }), 400;
      saveUsers(users);
      send(res, 200, { ok: true, defaultVoice: b.defaultVoice });
      return 200;
    }
    if (b.limitUsd === null) delete users[login].limitUsd;
    else if (typeof b.limitUsd === 'number' && b.limitUsd >= 0 && b.limitUsd <= 10000) users[login].limitUsd = b.limitUsd;
    else return send(res, 400, { error: 'bad_limit' }), 400;
    saveUsers(users);
    send(res, 200, { ok: true, limitUsd: b.limitUsd });
    return 200;
  }
  mm = pathname.match(/^\/api\/admin\/users\/([^/]+)\/(disable|enable|reset)$/);
  if (mm && m === 'POST') {
    let login;
    try { login = decodeURIComponent(mm[1]); } catch (e) { return send(res, 400, { error: 'bad_request' }), 400; }
    const act = mm[2];
    const users = getUsers();
    if (!own(users, login)) return send(res, 404, { error: 'not_found' }), 404;
    if ((act === 'disable' || act === 'reset') && login === sess.login) return send(res, 400, { error: 'self' }), 400;
    if (act === 'enable' || act === 'disable') {
      users[login].disabled = act === 'disable';
      saveUsers(users);
      if (act === 'disable') dropUserSessions(login);
      send(res, 200, { ok: true });
      return 200;
    }
    if (users[login].disabled) return send(res, 400, { error: 'disabled' }), 400;
    // reset: старый пароль больше не действует (подставляем случайный неизвестный), сессии гасим
    Object.assign(users[login], hashPassword(crypto.randomBytes(24).toString('hex')));
    saveUsers(users);
    dropUserSessions(login);
    const token = newInvite(sess.login, 7, '', login);
    send(res, 200, { url: inviteUrl(req, token), login, days: 7 });
    return 200;
  }
  send(res, 404, { error: 'not_found' });
  return 404;
}

function serveStatic(req, res, pathname) {
  let name = pathname === '/' ? 'index.html' : pathname.replace(/^\//, '');
  if (!Object.prototype.hasOwnProperty.call(STATIC, name) || (req.method !== 'GET' && req.method !== 'HEAD')) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return 404;
  }
  let data;
  try { data = fs.readFileSync(path.join(CFG.STATIC_DIR, name)); } catch (e) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return 404;
  }
  const h = { 'Content-Type': STATIC[name], 'Content-Length': data.length };
  if (name === 'sw.js' || name.endsWith('.html')) h['Cache-Control'] = 'no-cache';
  else h['Cache-Control'] = 'public, max-age=3600';
  res.writeHead(200, h);
  res.end(req.method === 'HEAD' ? undefined : data);
  return 200;
}

const JSON_ROUTES_RE = /^\/api\/(admin\/users\/[^/]+\/(limit|voice|course)|conversations(\/[^/]+\/(messages|summarize))?)$/;
const JSON_ROUTES = new Set(['/api/login', '/api/register', '/api/register/check', '/api/password', '/api/claude', '/api/admin/invites']);
// CSRF: Origin (если есть) должен совпадать; JSON-ручки требуют application/json
function guardWrite(req, res, pathname) {
  if (req.method === 'GET' || req.method === 'HEAD') return 0;
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== CFG.ALLOWED_ORIGIN) { send(res, 403, { error: 'origin' }); return 403; }
  if (req.method === 'POST' && (JSON_ROUTES.has(pathname) || JSON_ROUTES_RE.test(pathname) || pathname.startsWith('/api/tts/'))) {
    if (!/^application\/json\s*(;|$)/i.test(req.headers['content-type'] || '')) { send(res, 415, { error: 'content_type' }); return 415; }
  }
  return 0;
}
const server = http.createServer(async (req, res) => {
  let pathname = '/';
  let login = null;
  let status = 500;
  try {
    pathname = new URL(req.url, 'http://x').pathname;
    res.ac = new AbortController();
    res.on('close', () => { if (!res.writableFinished) res.ac.abort(); release(res); });
    if (!pathname.startsWith('/api/')) {
      status = serveStatic(req, res, pathname);
      return;
    }
    { const g = guardWrite(req, res, pathname); if (g) { status = g; return; } }
    if (pathname === '/api/login' && req.method === 'POST') {
      const ctx = {};
      try { status = await handleLogin(req, res, ctx); } finally { login = ctx.login || null; }
      return;
    }
    if (pathname === '/api/register' && req.method === 'POST') {
      const ctx = {};
      try { status = await handleRegister(req, res, ctx); } finally { login = ctx.login || null; }
      return;
    }
    if (pathname === '/api/register/check' && req.method === 'POST') { status = await handleRegisterCheck(req, res); return; }
    const sess = currentSession(req);
    if (!sess) { status = 401; send(res, 401, { error: 'auth' }); return; }
    login = sess.login;
    if (pathname === '/api/me' && req.method === 'GET') { status = 200; { const uu = getUsers()[login]; send(res, 200, { login, admin: sess.admin, spentUsd: spentOf(login), limitUsd: typeof uu.limitUsd === 'number' ? uu.limitUsd : null, defaultVoice: VOICES.has(uu.defaultVoice) ? uu.defaultVoice : null, learnLang: courseOf(uu).learnLang, explainLang: courseOf(uu).explainLang }); } return; }
    if (pathname === '/api/password' && req.method === 'POST') { status = await handlePassword(req, res, sess); return; }
    if (pathname.startsWith('/api/admin/')) { status = await handleAdmin(req, res, sess, pathname); return; }
    if (pathname === '/api/logout' && req.method === 'POST') {
      refreshSessions(); delete sessions[sess.hash]; saveSessions();
      status = 200;
      send(res, 200, { ok: true }, { 'Set-Cookie': setCookie('', 0) });
      return;
    }
    { const cm = CONV_ROUTE_RE.exec(pathname); if (cm) { convDir(); status = await handleConversations(req, res, login, pathname, cm); return; } }
    const isProxy = pathname === '/api/claude' || pathname === '/api/stt' || pathname.startsWith('/api/tts/');
    if (!isProxy || req.method !== 'POST') { status = 404; send(res, 404, { error: 'not_found' }); return; }
    if (!rateOk(login)) { status = 429; send(res, 429, { error: 'rate' }); return; }
    res.acct = login;
    if (pathname === '/api/claude') status = await proxyClaude(req, res, sess);
    else if (pathname === '/api/stt') status = await proxyStt(req, res);
    else status = await proxyTts(req, res, pathname.slice('/api/tts/'.length));
  } catch (e) {
    status = 500;
    if (!res.headersSent) send(res, 500, { error: 'server' }); else res.end();
  } finally {
    release(res);
    log(login, pathname, status, res.cost);
  }
});

purgeSessions(); purgeInvites();
setInterval(() => { purgeSessions(); purgeInvites(); }, 24 * 3600 * 1000).unref();
server.listen(CFG.PORT, '127.0.0.1', () => console.log('ailang listening on 127.0.0.1:' + CFG.PORT));
