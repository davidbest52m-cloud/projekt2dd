'use strict';
/* Сервер «Питбайк вилли»: Node.js + Socket.IO. Комнаты живут только здесь, на сервере.
   Клиент шлёт своё состояние (20 раз/с), сервер проверяет его и раз в 50 мс рассылает снимок всем в комнате. */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');

const PORT = process.env.PORT !== undefined ? +process.env.PORT : 3000;
const MAX_PLAYERS = 5;
const TICK_MS = 50;
const envInt = (k, d) => { const v = parseInt(process.env[k], 10); return Number.isFinite(v) && v >= 0 ? v : d; };
const MAX_CONN_PER_IP = envInt('MAX_CONN_PER_IP', 10);     // одновременных подключений с одного адреса
const MAX_ROOMS = envInt('MAX_ROOMS', 200);                // всего комнат на сервере
const JOIN_FAIL_LIMIT = envInt('JOIN_FAIL_LIMIT', 10);     // неудачных входов по коду...
const JOIN_FAIL_WINDOW_MS = envInt('JOIN_FAIL_WINDOW_MS', 60000); // ...за это время, потом блокировка до конца окна
// за прокси (Render ставит RENDER=true) адрес клиента — последний элемент X-Forwarded-For
const TRUST_PROXY = process.env.TRUST_PROXY ? process.env.TRUST_PROXY === '1' : !!process.env.RENDER;
const GAME_FILE = path.resolve(__dirname, process.env.GAME_FILE || 'Game/index.html');

const MAPS = new Set(['city', 'forest', 'desert', 'snow']);
const VEHICLES = new Set(['old', 'kayo', 'sur', 'thor', 'rex', 'volt', 'g2', 'w01', 'w02', 'w04', 'bel']);
// трюки, у которых есть поза: у самоката (g2) нет «кросфута» и «кникнока» — такой state клиенты отрисовать не смогут
const PIT_TRICKS = new Set(['sit', 'one', 'stand', 'flam', 'cross', 'knick', 'noh', 'hand', 'dhand', 'saddle', 'seatbar']);
const SCOOTER_TRICKS = new Set(['sit', 'one', 'stand', 'flam', 'noh', 'hand']);
// экипировка и покраска: допустимые id (должны совпадать с игрой)
const GEAR_IDS = [
  new Set(['cross', 'blue', 'road', 'retro', 'neon', 'gold', 'city', 'skate', 'velo', 'hard', 'pink']),   // шлем
  new Set(['red', 'blue', 'green', 'black', 'white', 'neon', 'gold']),                                     // скин
  new Set(['none', 'white', 'black', 'red', 'blue', 'yellow', 'green']),                                   // майка
  new Set(['none', 'jeans', 'black', 'khaki', 'red', 'white']),                                            // шорты
  new Set(['none', 'white', 'black', 'red', 'neon', 'gold'])                                               // кроссовки
];
const GEAR_DEF = ['cross', 'red', 'none', 'none', 'none'];
const cleanGear = g => GEAR_DEF.map((d, i) => (Array.isArray(g) && typeof g[i] === 'string' && GEAR_IDS[i].has(g[i])) ? g[i] : d);
const cleanPaint = pc => [0, 1, 2].map(i => (Array.isArray(pc) && Number.isInteger(pc[i]) && pc[i] >= -1 && pc[i] <= 6) ? pc[i] : -1);
const NICK_RE = /^[\p{L}\p{N}_]{3,16}$/u;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // без O/0/I/1
const CODE_LEN = 5;

/** @type {Map<string, {code:string,type:'public'|'private',map:string,players:Map<string,any>,dirty:boolean}>} */
const rooms = new Map();

const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, rooms: rooms.size, players: [...rooms.values()].reduce((n, r) => n + r.players.size, 0) }));
  }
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

const num = (v, lo, hi) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : 0);
const normCode = c => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

function clientIp(socket) {
  const h = socket.handshake;
  if (TRUST_PROXY && h.headers['x-forwarded-for']) { const p = String(h.headers['x-forwarded-for']).split(','); return p[p.length - 1].trim(); }
  return h.address;
}
const connsByIp = new Map();   // ip -> число подключений
const failsByIp = new Map();   // ip -> {n, t} неудачные входы по коду
const joinBlocked = ip => { const f = failsByIp.get(ip); if (!f) return false; if (Date.now() - f.t > JOIN_FAIL_WINDOW_MS) { failsByIp.delete(ip); return false; } return f.n >= JOIN_FAIL_LIMIT; };
const noteJoinFail = ip => { const f = failsByIp.get(ip); if (!f || Date.now() - f.t > JOIN_FAIL_WINDOW_MS) failsByIp.set(ip, { n: 1, t: Date.now() }); else f.n++; };
setInterval(() => { const now = Date.now(); for (const [ip, f] of failsByIp) if (now - f.t > JOIN_FAIL_WINDOW_MS) failsByIp.delete(ip); }, 30000).unref();

io.use((socket, next) => (connsByIp.get(clientIp(socket)) || 0) >= MAX_CONN_PER_IP ? next(new Error('too_many_connections')) : next());

function genCode() {
  for (;;) {
    let c = '';
    for (let i = 0; i < CODE_LEN; i++) c += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
    if (!rooms.has(c)) return c;
  }
}

function validHello(h) {
  if (!h || typeof h !== 'object') return null;
  if (typeof h.nick !== 'string' || !NICK_RE.test(h.nick)) return null;
  return {
    nick: h.nick,
    vehicle: VEHICLES.has(h.vehicle) ? h.vehicle : 'old',
    map: MAPS.has(h.map) ? h.map : 'city',
    pid: typeof h.id === 'string' ? h.id.slice(0, 64) : ''
  };
}

function roomInfo(room, evt) {
  return {
    code: room.code, type: room.type, map: room.map, max: MAX_PLAYERS,
    players: [...room.players.values()].map(p => ({ sid: p.sid, nick: p.nick, vehicle: p.vehicle })),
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
  if (room.players.size === 0) { rooms.delete(code); return; }
  io.to(code).emit('room:update', roomInfo(room, { type: 'leave', nick: p ? p.nick : '' }));
}

/** Атомарно (Node однопоточный): проверка лимита и добавление игрока. */
function enterRoom(socket, room, hello) {
  if (socket.data.room === room.code && room.players.has(socket.id)) return { ok: true, room: roomInfo(room) };   // уже в этой комнате
  if (room.players.size >= MAX_PLAYERS) return { ok: false, error: 'full' };
  leaveRoom(socket);
  const nick = uniqueNick(room, hello.nick);
  room.players.set(socket.id, { sid: socket.id, nick, vehicle: hello.vehicle, state: null, last: 0 });
  socket.data.room = room.code;
  socket.join(room.code);
  const info = roomInfo(room, { type: 'join', nick });
  socket.to(room.code).emit('room:update', info);
  return { ok: true, room: info };
}

function newRoom(type, map) {
  const room = { code: genCode(), type, map, players: new Map(), dirty: false };
  rooms.set(room.code, room);
  return room;
}

io.on('connection', socket => {
  socket.data.room = null;
  const ip = clientIp(socket);
  connsByIp.set(ip, (connsByIp.get(ip) || 0) + 1);

  socket.on('room:public', (msg, ack) => {
    if (typeof ack !== 'function') return;
    const hello = validHello(msg && msg.hello);
    if (!hello) return ack({ ok: false, error: 'bad_nick' });
    // лучше всего подходит публичная комната с той же картой, где уже есть люди, но есть место
    const cand = [...rooms.values()].filter(r => r.type === 'public' && r.players.size < MAX_PLAYERS)
      .sort((a, b) => (b.map === hello.map) - (a.map === hello.map) || b.players.size - a.players.size);
    if (!cand[0] && rooms.size >= MAX_ROOMS) return ack({ ok: false, error: 'busy' });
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
    ack(enterRoom(socket, newRoom('private', hello.map), hello));
  });

  socket.on('room:join', (msg, ack) => {
    if (typeof ack !== 'function') return;
    const hello = validHello(msg && msg.hello);
    if (!hello) return ack({ ok: false, error: 'bad_nick' });
    const ip = clientIp(socket);
    if (joinBlocked(ip)) return ack({ ok: false, error: 'rate_limited' });
    const code = normCode(msg && msg.code);
    if (code.length !== CODE_LEN) { noteJoinFail(ip); return ack({ ok: false, error: 'bad_code' }); }
    const room = rooms.get(code);
    if (!room || room.type !== 'private') { noteJoinFail(ip); return ack({ ok: false, error: 'not_found' }); }
    ack(enterRoom(socket, room, hello));
  });

  socket.on('room:leave', ack => { leaveRoom(socket); if (typeof ack === 'function') ack({ ok: true }); });

  socket.on('state', s => {
    const room = rooms.get(socket.data.room);
    const p = room && room.players.get(socket.id);
    if (!p || !s || typeof s !== 'object') return;
    const now = Date.now();
    if (now - p.last < 25) return;               // не чаще ~40 раз/с
    p.last = now;
    const vh = VEHICLES.has(s.vh) ? s.vh : p.vehicle;
    p.state = {
      x: num(s.x, -1e7, 1e7), v: num(s.v, -10, 80), a: num(s.a, -0.5, 3.3),
      sr: num(s.sr, -0.1, 0.3), sf: num(s.sf, -0.1, 0.3),
      ln: num(s.ln, -1.5, 1.5), gp: num(s.gp, 0, 1), fl: num(s.fl, 0, 10),
      th: s.th ? 1 : 0, br: s.br ? 1 : 0, wm: s.wm ? 1 : 0, lg: s.lg ? 1 : 0, cr: s.cr ? 1 : 0,
      tr: (vh === 'g2' ? SCOOTER_TRICKS : PIT_TRICKS).has(s.tr) ? s.tr : 'sit', sy: [0, 1, 2].includes(s.sy) ? s.sy : 0, vh,
      d: s.d < 0 ? -1 : 1,    // направление движения (разворот)
      pc: cleanPaint(s.pc),   // покраска байка: пластик, наклейки, вилка (-1 = заводской)
      g: cleanGear(s.g)       // шлем, скин, майка, шорты, кроссовки
    };
    room.dirty = true;
    if (vh !== p.vehicle) { p.vehicle = vh; io.to(room.code).emit('room:update', roomInfo(room)); }
  });

  socket.on('disconnect', () => {
    leaveRoom(socket);
    const n = (connsByIp.get(ip) || 1) - 1;
    if (n > 0) connsByIp.set(ip, n); else connsByIp.delete(ip);
  });
});

// один снимок на комнату за тик
setInterval(() => {
  for (const room of rooms.values()) {
    if (!room.dirty) continue;
    room.dirty = false;
    const p = [];
    for (const pl of room.players.values()) if (pl.state) p.push({ i: pl.sid, ...pl.state });
    io.to(room.code).volatile.emit('snap', { p });
  }
}, TICK_MS);

server.listen(PORT, '0.0.0.0', () => console.log(`Питбайк вилли: сервер запущен на порту ${server.address().port}`));

module.exports = { server, io, rooms, MAX_PLAYERS };
