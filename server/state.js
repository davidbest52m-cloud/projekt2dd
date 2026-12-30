'use strict';
/* Проверка и изменение игрового прогресса. Всё, что пришло от клиента, считается недоверенным. */
const C = require('./catalog');

const has = (o, k) => typeof k === 'string' && Object.prototype.hasOwnProperty.call(o, k);
const obj = v => v && typeof v === 'object' && !Array.isArray(v) ? v : {};
const arr = v => Array.isArray(v) ? v : [];
const clamp = (v, lo, hi, d = lo) => typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d;
const uniq = a => [...new Set(a)];
const round2 = v => Math.round(v * 100) / 100;

const okPart = t => { if (typeof t !== 'string') return false; const [k, p] = t.split(':'); return has(C.PARTS, k) && has(C.PARTS[k], p) && t === k + ':' + p; };
const okGear = t => { if (typeof t !== 'string') return false; const [g, id] = t.split(':'); return has(C.GEAR, g) && has(C.GEAR[g], id) && t === g + ':' + id; };
const START_GEAR = ['h:street', 's:street', 'b:street', 'f:street', 'h:cross', 's:red'];

/* только то, что покупается за деньги */
function cleanOwnership(s) {
  s = obj(s);
  return {
    own: uniq(['w01', ...arr(s.own).filter(v => has(C.VEHICLES, v))]),
    parts: uniq(arr(s.parts).filter(okPart)),
    bg: uniq(arr(s.bg).filter(i => Number.isInteger(i) && i >= 0 && i < C.BG_COUNT)),
    flip: s.flip === true,
    gear: uniq([...START_GEAR, ...arr(s.gear).filter(okGear)])
  };
}

function cleanPaint(v) {
  const c = {}; v = obj(v);
  for (const k of ['pl', 'ac', 'fork', 'bg', 'sw']) if (Number.isInteger(v[k]) && v[k] >= 0 && v[k] <= 6) c[k] = v[k];
  for (const k of ['bar', 'grip', 'seat', 'rimc', 'spr', 'frm']) if (typeof v[k] === 'string' && /^#[0-9a-fA-F]{6}$/.test(v[k])) c[k] = v[k];
  return c;
}

/* настройки и всё бесплатное; экипированным может быть только купленное */
function cleanSettings(s, o) {
  s = obj(s);
  const eq = {}, gearEq = {}, custom = {}, controls = {};
  for (const [veh, slots] of Object.entries(obj(s.eq))) {
    if (!has(C.VEHICLES, veh)) continue;
    const e = {};
    for (const [k, p] of Object.entries(obj(slots))) if (o.parts.includes(k + ':' + p)) e[k] = p;
    eq[veh] = e;
  }
  const defaults = { h: 'cross', s: 'red', t: 'none', b: 'none', f: 'none' };
  for (const g of Object.keys(C.GEAR)) {
    const id = obj(s.gearEq)[g];
    gearEq[g] = has(C.GEAR[g], id) && (C.GEAR[g][id] === 0 || o.gear.includes(g + ':' + id)) ? id : defaults[g];
  }
  for (const [veh, v] of Object.entries(obj(s.custom))) {
    if (!has(C.VEHICLES, veh)) continue;
    const c = cleanPaint(v);
    if (c.bg !== undefined && !o.bg.includes(c.bg)) delete c.bg;
    if (c.sw === 1 && !o.flip) delete c.sw;
    custom[veh] = c;
  }
  for (const [k, v] of Object.entries(obj(s.controls)).slice(0, 40)) {
    if (/^[A-Za-z0-9_]{1,20}$/.test(k) && v) controls[k] = { x: clamp(v.x, -45, 45, 0), y: clamp(v.y, -45, 45, 0) };
  }
  const m = obj(s.music);
  return {
    eq, gearEq, custom, controls,
    veh: o.own.includes(s.veh) ? s.veh : 'w01',
    map: C.MAPS.includes(s.map) ? s.map : 'city',
    time: C.TIMES.includes(s.time) ? s.time : 'auto',
    zoom: clamp(s.zoom, 0.6, 1.5, 1),
    music: { on: m.on !== false, vol: clamp(m.vol, 0, 1, 0.6), track: Math.floor(clamp(m.track, 0, 2, 0)), game: Math.floor(clamp(m.game, 0, 2, 1)) },
    cart: arr(s.cart).slice(0, 40).filter(c => c && typeof c === 'object' && JSON.stringify(c).length < 600)
  };
}

const dayKey = t => { const d = new Date(t); return d.getUTCFullYear() + '-' + (d.getUTCMonth() + 1) + '-' + d.getUTCDate(); };
function cleanDaily(d) {
  d = obj(d);
  if (typeof d.key !== 'string' || !/^\d{4}-\d{1,2}-\d{1,2}$/.test(d.key)) return null;
  const ids = uniq(arr(d.ids).filter(k => has(C.TASKS, k))).slice(0, 3);
  const p = {}, done = {};
  for (const k of ids) { p[k] = clamp(obj(d.p)[k], 0, 1000, 0); if (obj(d.done)[k]) done[k] = 1; }
  return { key: d.key, ids, p, done };
}
const dayNumber = key => { const [y, m, d] = key.split('-').map(Number); return Date.UTC(y, m - 1, d) / 864e5; };

const cleanStats = s => ({
  earned: clamp(obj(s).earned, 0, 1e12, 0),
  tricks: Math.floor(clamp(obj(s).tricks, 0, 1e9, 0)),
  best: clamp(obj(s).best, 0, 1e7, 0)
});

function freshState() {
  const o = cleanOwnership({});
  return { money: 0, ...o, settings: cleanSettings({}, o), stats: cleanStats({}), daily: null, paidTasks: [] };
}

/* разовый перенос прогресса, накопленного до появления аккаунтов */
function importLegacy(client, moneyCap) {
  const o = cleanOwnership(client);
  const daily = cleanDaily(obj(client).daily);
  return {
    money: round2(clamp(obj(client).money, 0, moneyCap, 0)),
    ...o,
    settings: cleanSettings(obj(client).settings, o),
    stats: cleanStats(obj(client).stats),
    daily,
    paidTasks: daily ? Object.keys(daily.done).map(k => daily.key + ':' + k) : []
  };
}

/* что стоит то, чего ещё нет на сервере */
function priceOfNew(server, want) {
  let cost = 0; const added = [];
  for (const v of want.own) if (!server.own.includes(v)) { cost += C.VEHICLES[v]; added.push('veh:' + v); }
  for (const t of want.parts) if (!server.parts.includes(t)) { const [k, p] = t.split(':'); cost += C.PARTS[k][p]; added.push(t); }
  for (const i of want.bg) if (!server.bg.includes(i)) { cost += C.BG_PRICE; added.push('bg:' + i); }
  if (want.flip && !server.flip) { cost += C.FLIP_PRICE; added.push('flip'); }
  for (const t of want.gear) if (!server.gear.includes(t)) { const [g, id] = t.split(':'); cost += C.GEAR[g][id]; added.push('g:' + t); }
  return { cost, added };
}

/* Применяет присланное клиентом состояние к серверному. Баланс клиента не читается вообще:
   деньги растут только на прирост «заработано», ограниченный прошедшим временем. */
function applySync(server, client, { seconds, rate, tester, now = Date.now() }) {
  const next = structuredClone(server);
  const stats = cleanStats(obj(client).stats);
  const allowedSeconds = Math.min(900, Math.max(0, seconds));

  let allowance = allowedSeconds * rate + 100;
  const daily = cleanDaily(obj(client).daily);
  if (daily && Math.abs(dayNumber(daily.key) - dayNumber(dayKey(now))) <= 1) {
    for (const k of Object.keys(daily.done)) {
      const tag = daily.key + ':' + k;
      const paidToday = next.paidTasks.filter(t => t.startsWith(daily.key + ':')).length;
      if (!next.paidTasks.includes(tag) && paidToday < 3) { next.paidTasks.push(tag); allowance += C.TASKS[k]; }
    }
    next.paidTasks = next.paidTasks.slice(-30);
    /* старый день не должен затирать более новый */
    if (!next.daily || dayNumber(daily.key) >= dayNumber(next.daily.key)) {
      if (next.daily && next.daily.key === daily.key) {
        for (const k of daily.ids) { daily.p[k] = Math.max(daily.p[k], next.daily.p[k] || 0); if (next.daily.done[k]) daily.done[k] = 1; }
      }
      next.daily = daily;
    }
  }

  const gained = Math.min(Math.max(0, stats.earned - next.stats.earned), allowance);
  next.money = round2(next.money + gained);
  next.stats = {
    earned: round2(next.stats.earned + gained),
    tricks: Math.max(next.stats.tricks, Math.min(stats.tricks, next.stats.tricks + Math.ceil(allowedSeconds * 5) + 10)),
    best: Math.max(next.stats.best, Math.min(stats.best, next.stats.best + allowedSeconds * 80 + 100))
  };

  const want = cleanOwnership(client);
  const { cost, added } = priceOfNew(next, want);
  let rejected = [];
  if (added.length) {
    if (!tester && cost > next.money + 1e-6) rejected = added;
    else {
      if (!tester) next.money = round2(next.money - cost);
      for (const k of ['own', 'parts', 'bg', 'gear']) next[k] = uniq([...next[k], ...want[k]]);
      next.flip = next.flip || want.flip;
    }
  }
  next.settings = cleanSettings(obj(client).settings, tester ? everything() : next);
  return { state: next, rejected };
}

/* тестеру можно надеть и поставить любой предмет */
const everything = () => ({
  own: Object.keys(C.VEHICLES),
  parts: Object.entries(C.PARTS).flatMap(([k, v]) => Object.keys(v).map(p => k + ':' + p)),
  bg: Array.from({ length: C.BG_COUNT }, (_, i) => i), flip: true,
  gear: Object.entries(C.GEAR).flatMap(([g, v]) => Object.keys(v).map(i => g + ':' + i))
});

/* то, что отдаётся клиенту */
const publicState = s => { const { paidTasks, ...rest } = s; return rest; };

module.exports = { freshState, importLegacy, applySync, publicState, cleanSettings, cleanPaint, cleanOwnership };
