'use strict';
// AI Lang: прокси к Anthropic / OpenAI / ElevenLabs с входом по паролю. Без npm-зависимостей.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { loadEnv, writeAtomic, readJson, verifyPassword } = require('./common');

const CFG = loadEnv();
const USERS_FILE = path.join(CFG.DATA_DIR, 'users.json');
const SESSIONS_FILE = path.join(CFG.DATA_DIR, 'sessions.json');
const COOKIE = 'ailang_sid';
const MAX_AGE = 180 * 24 * 3600;

const STATIC = {
  'index.html': 'text/html; charset=utf-8',
  'english_ava.html': 'text/html; charset=utf-8',
  'login.html': 'text/html; charset=utf-8',
  'manifest.json': 'application/manifest+json; charset=utf-8',
  'sw.js': 'application/javascript; charset=utf-8',
  'icon-192.png': 'image/png',
  'icon-512.png': 'image/png',
  'ava_avatar.jpg': 'image/jpeg',
};
const MODELS = new Set(['claude-sonnet-5-5', 'claude-haiku-5-5']);

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const log = (login, p, status) =>
  console.log(new Date().toISOString() + ' ' + (login || '-') + ' ' + p + ' ' + status);

// ---- сессии ----
let sessions = {}; // sha256(token) -> {login, created}; перечитывается при изменении файла (users.js гасит сессии)
let sessionsMtime = -1;
function fileMtime() { try { return fs.statSync(SESSIONS_FILE).mtimeMs; } catch (e) { return 0; } }
function refreshSessions() {
  const m = fileMtime();
  if (m !== sessionsMtime) { sessions = readJson(SESSIONS_FILE, {}); sessionsMtime = m; }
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
function getUsers() { return readJson(USERS_FILE, {}); }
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
  const s = sessions[sha256(tok)];
  if (!s) return null;
  if (Date.now() - s.created > MAX_AGE * 1000) return null;
  const u = getUsers()[s.login];
  if (!u || u.disabled) return null;
  return { login: s.login, hash: sha256(tok) };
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
  const ip = clientIp(req);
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
  const u = getUsers()[login];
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
  const token = crypto.randomBytes(32).toString('hex');
  refreshSessions();
  sessions[sha256(token)] = { login, created: Date.now() };
  saveSessions();
  ctx.login = login;
  send(res, 200, { login }, { 'Set-Cookie': setCookie(token, MAX_AGE) });
  return 200;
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
  let r;
  try {
    r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': CFG.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify(out),
      signal: AbortSignal.timeout(110000),
    });
  } catch (e) { return send(res, 502, { error: 'upstream' }), 502; }
  return providerReply(res, r, await r.text(), 'anthropic');
}

async function proxyStt(req, res) {
  const ct = req.headers['content-type'] || '';
  if (!/^multipart\/form-data/i.test(ct)) return send(res, 400, { error: 'bad_request' }), 400;
  let body;
  try { body = await readBody(req, 12 * 1024 * 1024); } catch (e) {
    return bodyFail(res, e);
  }
  if (!CFG.OPENAI_API_KEY) return send(res, 503, { error: 'not_configured' }), 503;
  let r;
  try {
    r = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: { 'Content-Type': ct, Authorization: 'Bearer ' + CFG.OPENAI_API_KEY },
      body,
      signal: AbortSignal.timeout(110000),
    });
  } catch (e) { return send(res, 502, { error: 'upstream' }), 502; }
  return providerReply(res, r, await r.text(), 'openai');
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
  if (typeof body.model_id === 'string' && /^[A-Za-z0-9_\-]{1,60}$/.test(body.model_id)) out.model_id = body.model_id;
  if (body.voice_settings && typeof body.voice_settings === 'object') out.voice_settings = body.voice_settings;
  if (!CFG.ELEVENLABS_API_KEY) return send(res, 503, { error: 'not_configured' }), 503;
  let r;
  try {
    r = await fetch('https://api.elevenlabs.io/v1/text-to-speech/' + voiceId, {
      method: 'POST',
      headers: {
        'xi-api-key': CFG.ELEVENLABS_API_KEY,
        'Content-Type': 'application/json',
        Accept: 'audio/mpeg',
      },
      body: JSON.stringify(out),
      signal: AbortSignal.timeout(110000),
    });
  } catch (e) { return send(res, 502, { error: 'upstream' }), 502; }
  if (!r.ok) return providerReply(res, r, await r.text().catch(() => ''), 'elevenlabs');
  res.writeHead(r.status, {
    'Content-Type': r.headers.get('content-type') || 'audio/mpeg',
    'Cache-Control': 'no-store',
  });
  if (!r.body) { res.end(); return r.status; }
  try {
    for await (const chunk of r.body) { if (!res.write(chunk)) await new Promise((ok) => res.once('drain', ok)); }
  } catch (e) { /* обрыв */ }
  res.end();
  return r.status;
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

const server = http.createServer(async (req, res) => {
  let pathname = '/';
  let login = null;
  let status = 500;
  try {
    pathname = new URL(req.url, 'http://x').pathname;
    if (!pathname.startsWith('/api/')) {
      status = serveStatic(req, res, pathname);
      return;
    }
    if (pathname === '/api/login' && req.method === 'POST') {
      const ctx = {};
      try { status = await handleLogin(req, res, ctx); } finally { login = ctx.login || null; }
      return;
    }
    const sess = currentSession(req);
    if (!sess) { status = 401; send(res, 401, { error: 'auth' }); return; }
    login = sess.login;
    if (pathname === '/api/me' && req.method === 'GET') { status = 200; send(res, 200, { login }); return; }
    if (pathname === '/api/logout' && req.method === 'POST') {
      refreshSessions(); delete sessions[sess.hash]; saveSessions();
      status = 200;
      send(res, 200, { ok: true }, { 'Set-Cookie': setCookie('', 0) });
      return;
    }
    const isProxy = pathname === '/api/claude' || pathname === '/api/stt' || pathname.startsWith('/api/tts/');
    if (!isProxy || req.method !== 'POST') { status = 404; send(res, 404, { error: 'not_found' }); return; }
    if (!rateOk(login)) { status = 429; send(res, 429, { error: 'rate' }); return; }
    if (pathname === '/api/claude') status = await proxyClaude(req, res, sess);
    else if (pathname === '/api/stt') status = await proxyStt(req, res);
    else status = await proxyTts(req, res, pathname.slice('/api/tts/'.length));
  } catch (e) {
    status = 500;
    if (!res.headersSent) send(res, 500, { error: 'server' }); else res.end();
  } finally {
    log(login, pathname, status);
  }
});

purgeSessions();
setInterval(purgeSessions, 24 * 3600 * 1000).unref();
server.listen(CFG.PORT, '127.0.0.1', () => console.log('ailang listening on 127.0.0.1:' + CFG.PORT));
