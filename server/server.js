'use strict';
/* Сервер «Питбайк вилли»: Node.js + Socket.IO.
Синхронизация совпадает с проект1_с_перелистыванием.html.
Клиент отправляет состояние 20 раз/с, сервер сразу пересылает его остальным в комнате. */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');
const { createAccounts } = require('./accounts');
const { findGameFile } = require('./gamefile');

const PORT = process.env.PORT !== undefined ? +process.env.PORT : 3000;
const MAX_PLAYERS = 5;
const MAX_LISTED = 50;     /* сколько открытых комнат отдаём в список */
const MIN_STATE_MS = 15;   /* защита от спама; пакеты, пришедшие пачкой после задержки сети, не теряются зря */
const MAX_BACKLOG = 16;    /* если у игрока столько пакетов ещё не ушло, новые позиции ему пропускаем */
const envInt = (k, d) => { const v = parseInt(process.env[k], 10); return Number.isFinite(v) && v >= 0 ? v : d; };
const MAX_CONN_PER_IP = envInt('MAX_CONN_PER_IP', 10);
const MAX_ROOMS = envInt('MAX_ROOMS', 200);
const JOIN_FAIL_LIMIT = envInt('JOIN_FAIL_LIMIT', 10);
const JOIN_FAIL_WINDOW_MS = envInt('JOIN_FAIL_WINDOW_MS', 60000);
const TRUST_PROXY = process.env.TRUST_PROXY ? process.env.TRUST_PROXY === '1' : !!process.env.RENDER;
const GAME_FILE = findGameFile(__dirname, process.env.GAME_FILE);

const MAPS = new Set(['skate', 'city', 'forest', 'desert', 'snow']);
const VEHICLES = new Set(['old', 'kayo', 'sur', 'thor', 'rex', 'volt', 'g2', 'w01', 'w02', 'w04', 'bel', 'bl2', 'kf1', 'st1', 'st2', 'g4', 'kmax', 'f3pm', 'f3p', 'm4p']);
const PIT_TRICKS = new Set(['sit', 'one', 'stand', 'flam', 'cross', 'knick', 'noh', 'hand', 'dhand', 'saddle', 'seatbar']);
const SCOOTER_TRICKS = new Set(['sit', 'one', 'stand', 'flam', 'noh', 'hand', 'dhand']);
const SCOOTERS = new Set(['g2', 'kf1', 'st1', 'st2', 'g4', 'kmax', 'f3pm', 'f3p', 'm4p']);   /* все самокаты */
const GEAR_IDS = [
new Set(['cross', 'blue', 'road', 'retro', 'neon', 'gold', 'city', 'skate', 'velo', 'hard', 'pink', 'street']),
new Set(['red', 'blue', 'green', 'black', 'white', 'neon', 'gold', 'street']),
new Set(['none', 'white', 'black', 'red', 'blue', 'yellow', 'green']),
new Set(['none', 'jeans', 'black', 'khaki', 'red', 'white', 'street']),
new Set(['none', 'white', 'black', 'red', 'neon', 'gold', 'street'])
];
const GEAR_DEF = ['cross', 'red', 'none', 'none', 'none'];
const cleanGear = g => GEAR_DEF.map((d, i) => Array.isArray(g) && typeof g[i] === 'string' && GEAR_IDS[i].has(g[i]) ? g[i] : d);
const cleanPaint = pc => [0, 1, 2].map(i => Array.isArray(pc) && Number.isInteger(pc[i]) && pc[i] >= -1 && pc[i] <= 6 ? pc[i] : -1);
const NICK_RE = /^[\p{L}\p{N}_]{3,16}$/u;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LEN = 5;
const rooms = new Map();
/* аккаунты и прогресс в PostgreSQL; без DATABASE_URL модуль выключен и сервер работает как раньше */
const accounts = createAccounts({ clientIp: (headers, address) => ipFrom(headers, address) });

const server = http.createServer((req, res) => {
const url = (req.url || '/').split('?')[0];
if (url === '/health') {
res.writeHead(200, { 'Content-Type': 'application/json' });
return res.end(JSON.stringify({ ok: true, accounts: accounts.status(), rooms: rooms.size, players: [...rooms.values()].reduce((n, r) => n + r.players.size, 0) }));
}
if (url.startsWith('/api/')) return void accounts.handle(req, res, url);
if (url === '/favicon.ico') { res.writeHead(204); return res.end(); }
if (url === '/' || url === '/index.html') {
fs.readFile(GAME_FILE, (err, data) => {
if (err) { res.writeHead(404); return res.end('Game file not found: ' + GAME_FILE); }
res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
res.end(data);
});
return;
}
res.writeHead(404); res.end('Not found');
});

const io = new Server(server, { cors: { origin: '*' }, maxHttpBufferSize: 1e4 });
const num = (v, lo, hi) => typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : 0;
const normCode = c => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

function ipFrom(headers, address) {
if (TRUST_PROXY && headers['x-forwarded-for']) {
const p = String(headers['x-forwarded-for']).split(',');
return p[p.length - 1].trim();
}
return address;
}
const clientIp = socket => ipFrom(socket.handshake.headers, socket.handshake.address);

const connsByIp = new Map();
const failsByIp = new Map();

const joinBlocked = ip => {
const f = failsByIp.get(ip);
if (!f) return false;
if (Date.now() - f.t > JOIN_FAIL_WINDOW_MS) {
failsByIp.delete(ip);
return false;
}
return f.n >= JOIN_FAIL_LIMIT;
};

const noteJoinFail = ip => {
const f = failsByIp.get(ip);
if (!f || Date.now() - f.t > JOIN_FAIL_WINDOW_MS) {
failsByIp.set(ip, { n: 1, t: Date.now() });
} else {
f.n++;
}
};

setInterval(() => {
const now = Date.now();
for (const [ip, f] of failsByIp) {
if (now - f.t > JOIN_FAIL_WINDOW_MS) failsByIp.delete(ip);
}
}, 30000).unref();

io.use((socket, next) =>
(connsByIp.get(clientIp(socket)) || 0) >= MAX_CONN_PER_IP
? next(new Error('too_many_connections'))
: next()
);

function genCode() {
for (;;) {
let c = '';
for (let i = 0; i < CODE_LEN; i++) c += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
if (!rooms.has(c)) return c;
}
}

function validHello(h) {
if (!h || typeof h !== 'object' || typeof h.nick !== 'string' || !NICK_RE.test(h.nick)) return null;
return {
nick: h.nick,
vehicle: VEHICLES.has(h.vehicle) ? h.vehicle : 'old',
map: MAPS.has(h.map) ? h.map : 'city',
pid: typeof h.id === 'string' ? h.id.slice(0, 64) : ''
};
}

function roomInfo(room, evt) {
return {
code: room.code,
type: room.type,
map: room.map,
max: MAX_PLAYERS,
players: [...room.players.values()].map(p => ({
sid: p.sid,
nick: p.nick,
vehicle: p.vehicle
})),
evt: evt || null
};
}

function uniqueNick(room, nick) {
const used = new Set([...room.players.values()].map(p => p.nick));
if (!used.has(nick)) return nick;

for (let i = 2; i < 100; i++) {
const n = nick.slice(0, 16 - String(i).length - 1) + '_' + i;
if (!used.has(n)) return n;
}
return nick;
}

function leaveRoom(socket) {
const code = socket.data.room;
if (!code) return;

socket.data.room = null;
socket.leave(code);

const room = rooms.get(code);
if (!room) return;

const p = room.players.get(socket.id);
room.players.delete(socket.id);

if (room.players.size === 0) {
rooms.delete(code);
return;
}

io.to(code).emit('room:update', roomInfo(room, {
type: 'leave',
nick: p ? p.nick : ''
}));
}

function enterRoom(socket, room, hello) {
if (socket.data.room === room.code && room.players.has(socket.id)) {
return { ok: true, room: roomInfo(room) };
}

if (room.players.size >= MAX_PLAYERS) return { ok: false, error: 'full' };

leaveRoom(socket);

const nick = uniqueNick(room, hello.nick);

room.players.set(socket.id, {
sid: socket.id,
nick,
vehicle: hello.vehicle,
last: 0
});

socket.data.room = room.code;
socket.join(room.code);

const info = roomInfo(room, { type: 'join', nick });
socket.to(room.code).emit('room:update', info);

return { ok: true, room: info };
}

function newRoom(type, map) {
const room = {
code: genCode(),
type,
map,
players: new Map()
};
rooms.set(room.code, room);
return room;
}

/* ===== б/у рынок: объявления хранятся в файле и переживают перезапуск сервера ===== */
const MARKET_FILE = path.resolve(__dirname, process.env.MARKET_FILE || 'used-market.json');
const SELLABLE = new Set(['st1', 'st2', 'bl2', 'w02', 'bel', 'g2', 'kf1', 'g4', 'kmax', 'f3pm', 'f3p', 'm4p']);
const PART_IDS = { motor: /^m([1-9]|10)$/, batt: /^b[1-5]$/, ctrl: /^c[1-5]$/, star: /^s[1-5]$/, tire: /^t[1-5]$/ };
const MAX_PRICE = 1000000, MAX_PER_SELLER = 10, MAX_ACTIVE = 500, MAX_RECORDS = 5000;
const lots = new Map();

try {
for (const l of JSON.parse(fs.readFileSync(MARKET_FILE, 'utf8'))) lots.set(l.id, l);
} catch (e) {
/* файла ещё нет — это нормально; испорченный файл не затираем, а откладываем в сторону */
if (e.code !== 'ENOENT') {
console.error('Рынок: не удалось прочитать ' + MARKET_FILE + ': ' + e.message);
try { fs.renameSync(MARKET_FILE, MARKET_FILE + '.broken-' + Date.now()); } catch (_) {}
}
}

function saveLots() {
fs.writeFileSync(MARKET_FILE + '.tmp', JSON.stringify([...lots.values()]));
fs.renameSync(MARKET_FILE + '.tmp', MARKET_FILE);
}

function cleanSetup(m) {
const parts = {}, paint = {};
for (const [k, re] of Object.entries(PART_IDS)) {
const v = m.parts && m.parts[k];
if (typeof v === 'string' && re.test(v)) parts[k] = v;
}
for (const k of ['pl', 'ac', 'fork', 'bg', 'sw']) {
const v = m.paint && m.paint[k];
if (Number.isInteger(v) && v >= 0 && v <= 6) paint[k] = v;
}
for (const k of ['bar', 'grip', 'seat', 'rimc', 'spr', 'frm']) {
const v = m.paint && m.paint[k];
if (typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v)) paint[k] = v;
}
return { parts, paint };
}

const publicLot = (l, me) => ({ id: l.id, nick: l.nick, price: l.price, veh: l.veh, parts: l.parts, paint: l.paint, mine: l.seller === me });

const marketOps = {
list(m, me) {
const all = [...lots.values()];
return {
ok: true,
list: all.filter(l => l.status === 'on').sort((a, b) => b.t - a.t).slice(0, 60)
.concat(all.filter(l => l.status === 'on' && l.seller === me))
.filter((l, i, a) => a.indexOf(l) === i)
.map(l => publicLot(l, me)),
due: all.filter(l => l.status === 'sold' && l.seller === me && !l.paid)
.map(l => ({ id: l.id, price: l.price, veh: l.veh }))
};
},

sell(m, me) {
if (typeof m.id !== 'string' || !/^[a-z0-9]{8,40}$/.test(m.id)) return { ok: false, error: 'bad' };
const old = lots.get(m.id);
if (old) return old.seller === me ? { ok: true } : { ok: false, error: 'bad' };
if (typeof m.nick !== 'string' || !NICK_RE.test(m.nick)) return { ok: false, error: 'bad_nick' };
if (!SELLABLE.has(m.veh)) return { ok: false, error: 'bad' };
if (!Number.isInteger(m.price) || m.price < 1 || m.price > MAX_PRICE) return { ok: false, error: 'bad_price' };

const active = [...lots.values()].filter(l => l.status === 'on');
if (active.length >= MAX_ACTIVE || active.filter(l => l.seller === me).length >= MAX_PER_SELLER) {
  return { ok: false, error: 'limit' };
}
if (lots.size >= MAX_RECORDS) {
  /* освобождаем место: снятые и уже оплаченные объявления, начиная со старых */
  for (const [id, l] of lots) {
    if (l.status === 'off' || (l.status === 'sold' && l.paid)) lots.delete(id);
    if (lots.size < MAX_RECORDS * 0.8) break;
  }
  if (lots.size >= MAX_RECORDS) return { ok: false, error: 'limit' };
}
lots.set(m.id, { id: m.id, seller: me, nick: m.nick, price: m.price, veh: m.veh, ...cleanSetup(m), status: 'on', t: Date.now() });
saveLots();
return { ok: true };
},

buy(m, me) {
const l = lots.get(m.id);
if (!l) return { ok: false, error: 'gone' };
/* повторный запрос того же покупателя (ответ потерялся) получает ту же технику */
if (l.status === 'sold' && l.buyer === me) return { ok: true, item: publicLot(l, me) };
if (l.status !== 'on') return { ok: false, error: 'gone' };
if (l.seller === me) return { ok: false, error: 'own' };
if (m.price !== l.price) return { ok: false, error: 'gone' };
l.status = 'sold';
l.buyer = me;
saveLots();
return { ok: true, item: publicLot(l, me) };
},

cancel(m, me) {
const l = lots.get(m.id);
if (!l || l.seller !== me || l.status === 'sold') return { ok: false, error: 'gone' };
if (l.status === 'on') { l.status = 'off'; saveLots(); }
return { ok: true, item: publicLot(l, me) };
},

paid(m, me) {
for (const id of Array.isArray(m.ids) ? m.ids.slice(0, 100) : []) {
const l = lots.get(id);
if (l && l.seller === me && l.status === 'sold') l.paid = true;
}
saveLots();
return { ok: true };
}
};

function marketHandlers(socket) {
let windowStart = 0, count = 0;
for (const [name, op] of Object.entries(marketOps)) {
socket.on('market:' + name, async (msg, ack) => {
if (typeof ack !== 'function') return;
const now = Date.now();
if (now - windowStart > 1000) { windowStart = now; count = 0; }
if (++count > 10) return ack({ ok: false, error: 'rate_limited' });
if (!msg || typeof msg.token !== 'string' || msg.token.length < 16 || msg.token.length > 80) {
return ack({ ok: false, error: 'bad' });
}
try {
const hash = crypto.createHash('sha256').update(msg.token).digest('hex');
/* с базой данных рынок хранится в PostgreSQL, деньги и технику переводит только сервер */
ack(accounts.enabled ? await accounts.market(name, msg, hash) : op(msg, hash));
} catch (e) {
console.error('Рынок:', e.message);
ack({ ok: false, error: 'server' });
}
});
}
}

/* позиция уходит остальным сразу, без ожидания общего тика и без повторной отправки старых данных */
function relay(room, from, state) {
const msg = { p: [{ i: from, ...state }] };
for (const sid of room.players.keys()) {
if (sid === from) continue;
const peer = io.sockets.sockets.get(sid);
if (peer && peer.conn.writeBuffer.length < MAX_BACKLOG) peer.emit('snap', msg);
}
}

io.on('connection', socket => {
marketHandlers(socket);
socket.data.room = null;

const ip = clientIp(socket);
connsByIp.set(ip, (connsByIp.get(ip) || 0) + 1);

/* список открытых комнат для лобби; закрытые сюда не попадают */
socket.on('room:list', ack => {
if (typeof ack !== 'function') return;
const now = Date.now();
if (now - (socket.data.listAt || 0) < 300) return ack({ ok: false, error: 'rate_limited' });
socket.data.listAt = now;

const list = [...rooms.values()]
.filter(r => r.type === 'public' && r.players.size > 0)
.sort((a, b) =>
(a.players.size >= MAX_PLAYERS) - (b.players.size >= MAX_PLAYERS) ||
b.players.size - a.players.size
)
.slice(0, MAX_LISTED)
.map(r => ({
code: r.code,
map: r.map,
host: r.players.values().next().value.nick,
players: r.players.size,
max: MAX_PLAYERS
}));

ack({ ok: true, list });
});

socket.on('room:public', (msg, ack) => {
if (typeof ack !== 'function') return;

const hello = validHello(msg && msg.hello);
if (!hello) return ack({ ok: false, error: 'bad_nick' });

const cand = [...rooms.values()]
.filter(r => r.type === 'public' && r.players.size < MAX_PLAYERS)
.sort((a, b) =>
(b.map === hello.map) - (a.map === hello.map) ||
b.players.size - a.players.size
);

if (!cand[0] && rooms.size >= MAX_ROOMS) {
return ack({ ok: false, error: 'busy' });
}

const room = cand[0] || newRoom('public', hello.map);
const r = enterRoom(socket, room, hello);

if (!r.ok && !cand.length) rooms.delete(room.code);
ack(r);
});

socket.on('room:create', (msg, ack) => {
if (typeof ack !== 'function') return;

const hello = validHello(msg && msg.hello);
if (!hello) return ack({ ok: false, error: 'bad_nick' });

leaveRoom(socket);

if (rooms.size >= MAX_ROOMS) return ack({ ok: false, error: 'busy' });

const type = msg.open === true ? 'public' : 'private';
ack(enterRoom(socket, newRoom(type, hello.map), hello));
});

socket.on('room:join', (msg, ack) => {
if (typeof ack !== 'function') return;

const hello = validHello(msg && msg.hello);
if (!hello) return ack({ ok: false, error: 'bad_nick' });

if (joinBlocked(ip)) return ack({ ok: false, error: 'rate_limited' });

const code = normCode(msg && msg.code);

if (code.length !== CODE_LEN) {
noteJoinFail(ip);
return ack({ ok: false, error: 'bad_code' });
}

const room = rooms.get(code);

if (!room) {
noteJoinFail(ip);
return ack({ ok: false, error: 'not_found' });
}

ack(enterRoom(socket, room, hello));
});

socket.on('room:leave', ack => {
leaveRoom(socket);
if (typeof ack === 'function') ack({ ok: true });
});

socket.on('state', s => {
const room = rooms.get(socket.data.room);
const p = room && room.players.get(socket.id);

if (!p || !s || typeof s !== 'object') return;

const now = Date.now();
if (now - p.last < MIN_STATE_MS) return;
p.last = now;

const vh = VEHICLES.has(s.vh) ? s.vh : p.vehicle;
const allowedTricks = SCOOTERS.has(vh) ? SCOOTER_TRICKS : PIT_TRICKS;

const state = {
x: num(s.x, -1e7, 1e7),
v: num(s.v, -10, 80),
a: num(s.a, -0.5, 3.3),
sr: num(s.sr, -0.1, 0.3),
sf: num(s.sf, -0.1, 0.3),
ln: num(s.ln, -1.5, 1.5),
gp: num(s.gp, 0, 1),
fl: num(s.fl, 0, 10),

th: s.th ? 1 : 0,
br: s.br ? 1 : 0,
wm: s.wm ? 1 : 0,
lg: s.lg ? 1 : 0,
cr: s.cr ? 1 : 0,

// ВАЖНО: oh передаёт состояние дополнительной руки/ванхенда; раньше сервер его отбрасывал.
oh: s.oh ? 1 : 0,
fm: s.fm ? 1 : 0,   /* перевёрнутый маятник */
fd: s.fd ? 1 : 0,   /* фламинго: нога перед стойкой */
hg: s.hg ? 1 : 0,   /* хендраг в приседе */
bg: Number.isInteger(s.bg) && s.bg >= 0 && s.bg <= 6 ? s.bg : -1,   /* цвет бугеля */
h: num(s.h, 0, 8),
fk: s.fk ? 1 : 0,
au: [0, 1, 2, 3, 4, 5].map(i => num(Array.isArray(s.au) ? s.au[i] : 0, 0, 3)),

tr: allowedTricks.has(s.tr) ? s.tr : 'sit',
sy: [0, 1, 2].includes(s.sy) ? s.sy : 0,
vh,
d: s.d < 0 ? -1 : 1,
pc: cleanPaint(s.pc),
g: cleanGear(s.g)
};

relay(room, socket.id, state);

if (vh !== p.vehicle) {
p.vehicle = vh;
io.to(room.code).emit('room:update', roomInfo(room));
}
});

socket.on('disconnect', () => {
leaveRoom(socket);

const n = (connsByIp.get(ip) || 1) - 1;
if (n > 0) connsByIp.set(ip, n);
else connsByIp.delete(ip);
});
});

server.listen(PORT, '0.0.0.0', () => {
console.log(`Питбайк вилли: сервер запущен на порту ${server.address().port}`);
});

accounts.init({ marketFile: MARKET_FILE });

module.exports = { server, io, rooms, MAX_PLAYERS, accounts };
