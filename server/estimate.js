'use strict';
// Оценка стоимости: node server/estimate.js  (читает DATA_DIR/usage.json)
const path = require('path');
const { loadEnv, readMap } = require('./common');
const CFG = loadEnv();
const usage = readMap(path.join(CFG.DATA_DIR, 'usage.json'));
const agg = {};
let total = 0;
for (const l of Object.keys(usage)) {
  total += usage[l].total || 0;
  const bs = usage[l].byService || {};
  for (const s of Object.keys(bs)) {
    const a = agg[s] || (agg[s] = { usd: 0, n: 0 });
    a.usd += bs[s].usd; a.n += bs[s].requests;
  }
}
if (!Object.keys(agg).length) { console.log('Данных пока нет (usage.json пуст или отсутствует).'); process.exit(0); }
console.log('Средняя стоимость запроса по сервисам:');
let reply = 0, full = true;
for (const s of ['claude', 'stt', 'tts']) {
  if (!agg[s]) { console.log('  ' + s.padEnd(7) + 'нет данных'); full = false; continue; }
  const avg = agg[s].usd / agg[s].n;
  reply += avg;
  console.log('  ' + s.padEnd(7) + '$' + avg.toFixed(5) + '  (запросов: ' + agg[s].n + ', всего $' + agg[s].usd.toFixed(4) + ')');
}
console.log('Всего потрачено: $' + total.toFixed(4));
if (reply > 0) {
  console.log('\nРеплика (1 claude + 1 stt + 1 tts)' + (full ? '' : ' — по имеющимся сервисам') + ': $' + reply.toFixed(5));
  console.log('На $1 приходится ≈ ' + Math.floor(1 / reply) + ' реплик');
  console.log('При ~4 репликах в минуту разговора это ≈ ' + (1 / reply / 4).toFixed(1) + ' мин на $1');
  if (Object.values(agg).reduce((a, x) => a + x.n, 0) < 30) console.log('(данных мало — оценка грубая)');
}
