'use strict';
/* Аккаунты: регистрация, вход, сессии, сохранение прогресса и б/у рынок в PostgreSQL.
   Секретов в коде нет: строка подключения берётся только из переменной окружения DATABASE_URL. */
const crypto = require('crypto');
const fs = require('fs');
const { promisify } = require('util');
const C = require('./catalog');
const S = require('./state');

const scrypt = promisify(crypto.scrypt);
const NICK_RE = /^[\p{L}\p{N}_]{3,16}$/u;
const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const SESSION_DAYS = 90;
const MAX_BODY = 64 * 1024;

const sha = v => crypto.createHash('sha256').update(v).digest('hex');
const envNum = (k, d) => { const v = Number(process.env[k]); return process.env[k] && Number.isFinite(v) && v >= 0 ? v : d; };

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, 64, SCRYPT);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), key.toString('base64')].join('$');
}
async function checkPassword(password, stored) {
  const [alg, N, r, p, salt, key] = String(stored).split('$');
  if (alg !== 'scrypt') return false;
  const want = Buffer.from(key, 'base64');
  const got = await scrypt(password, Buffer.from(salt, 'base64'), want.length, { N: +N, r: +r, p: +p, maxmem: SCRYPT.maxmem });
  return crypto.timingSafeEqual(got, want);
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id         BIGSERIAL PRIMARY KEY,
  nick       TEXT NOT NULL,
  nick_key   TEXT NOT NULL UNIQUE,
  pass_hash  TEXT NOT NULL,
  is_tester  BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
CREATE TABLE IF NOT EXISTS progress (
  user_id      BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  state        JSONB NOT NULL,
  rev          INTEGER NOT NULL DEFAULT 1,
  last_sync_id TEXT,
  synced_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS market_lots (
  id          TEXT PRIMARY KEY,
  seller_hash TEXT,
  seller_id   BIGINT REFERENCES users(id) ON DELETE SET NULL,
  buyer_id    BIGINT REFERENCES users(id) ON DELETE SET NULL,
  buyer_hash  TEXT,
  nick        TEXT NOT NULL,
  price       INTEGER NOT NULL CHECK (price > 0),
  veh         TEXT NOT NULL,
  parts       JSONB NOT NULL,
  paint       JSONB NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('on','sold','off')),
  paid        BOOLEAN NOT NULL DEFAULT FALSE,
  t           BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS market_on ON market_lots(status, t DESC);
CREATE INDEX IF NOT EXISTS market_seller ON market_lots(seller_id);
`;

/* столбцы, без которых работать нельзя: чужие таблицы с теми же именами не трогаем */
const REQUIRED = {
  users: ['id', 'nick', 'nick_key', 'pass_hash', 'is_tester'],
  sessions: ['token_hash', 'user_id', 'expires_at'],
  progress: ['user_id', 'state', 'rev', 'last_sync_id', 'synced_at'],
  market_lots: ['id', 'seller_hash', 'seller_id', 'buyer_id', 'buyer_hash', 'nick', 'price', 'veh', 'parts', 'paint', 'status', 'paid', 't']
};
async function checkExisting(db) {
  const { rows } = await db.query(`SELECT table_name, column_name FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = ANY($1)`, [Object.keys(REQUIRED)]);
  for (const [table, need] of Object.entries(REQUIRED)) {
    const have = rows.filter(r => r.table_name === table).map(r => r.column_name);
    if (have.length && !need.every(c => have.includes(c))) {
      throw new Error('в базе уже есть другая таблица "' + table + '". Она не изменена; укажите в DATABASE_URL отдельную базу');
    }
  }
}

class ApiError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}

function createAccounts({ clientIp }) {
  const url = process.env.DATABASE_URL;
  const enabled = !!url;
  const RATE = envNum('EARN_MAX_PER_SEC', 90);
  const IMPORT_CAP = envNum('LEGACY_MONEY_CAP', 1000000000);
  const IMPORT_ON = process.env.LEGACY_IMPORT !== '0';
  const testers = new Set(String(process.env.TESTER_NICKS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
  let pool = null, ready = false, marketFile = null, retry = null;

  async function init(opts = {}) {
    if (!enabled) { console.log('Аккаунты выключены: не задан DATABASE_URL'); return false; }
    marketFile = opts.marketFile || marketFile;
    try {
      if (!pool) {
        const { Pool } = require('pg');
        const cfg = { connectionString: url, max: envNum('PG_POOL', 8), connectionTimeoutMillis: 8000, idleTimeoutMillis: 30000 };
        /* по умолчанию режим SSL задаётся самой строкой подключения (?sslmode=require) */
        const mode = process.env.DATABASE_SSL;
        if (mode === 'require' || mode === 'no-verify') {
          const u = new URL(url); u.searchParams.delete('sslmode'); cfg.connectionString = u.toString();
          cfg.ssl = { rejectUnauthorized: mode === 'require' };
        }
        pool = new Pool(cfg);
        pool.on('error', e => console.error('PostgreSQL:', e.message));
      }
      await tx(async db => {
        await db.query('SELECT pg_advisory_xact_lock(727274)');
        await checkExisting(db);
        await db.query(SCHEMA);
      });
      await importMarketFile();
      ready = true;
      console.log('Аккаунты: PostgreSQL подключён, таблицы готовы');
    } catch (e) {
      console.error('Аккаунты: база недоступна (' + e.message + '), повтор через 15 с. Игра и мультиплеер работают.');
      clearTimeout(retry);
      retry = setTimeout(init, 15000); retry.unref();
    }
    return ready;
  }

  async function close() { clearTimeout(retry); ready = false; if (pool) await pool.end(); pool = null; }

  async function tx(fn) {
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      const r = await fn(db);
      await db.query('COMMIT');
      return r;
    } catch (e) {
      await db.query('ROLLBACK').catch(() => {});
      throw e;
    } finally { db.release(); }
  }

  /* старые объявления из used-market.json переносятся в базу один раз; файл не удаляется */
  async function importMarketFile() {
    let list;
    try { list = JSON.parse(fs.readFileSync(marketFile, 'utf8')); } catch (_) { return; }
    for (const l of Array.isArray(list) ? list : []) {
      if (!l || !C.SELLABLE.has(l.veh) || !Number.isInteger(l.price) || l.price < 1 || !['on', 'sold', 'off'].includes(l.status)) continue;
      await pool.query(`INSERT INTO market_lots (id,seller_hash,buyer_hash,nick,price,veh,parts,paint,status,paid,t)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (id) DO NOTHING`,
      [String(l.id), l.seller || null, l.buyer || null, String(l.nick || 'Игрок'), l.price, l.veh, l.parts || {}, l.paint || {}, l.status, !!l.paid, Math.floor(l.t) || Date.now()]);
    }
  }

  /* ---------- защита от перебора ---------- */
  const hits = new Map();
  function limited(key, max, windowMs) {
    const now = Date.now(); let h = hits.get(key);
    if (!h || now > h.until) hits.set(key, h = { n: 0, until: now + windowMs });
    return ++h.n > max;
  }
  setInterval(() => { const now = Date.now(); for (const [k, h] of hits) if (now > h.until) hits.delete(k); }, 60000).unref();

  const isTester = user => user.is_tester || testers.has(user.nick.toLowerCase());
  const userInfo = u => ({ id: String(u.id), nick: u.nick, tester: isTester(u) });

  async function newSession(db, userId) {
    const token = crypto.randomBytes(32).toString('base64url');
    await db.query('DELETE FROM sessions WHERE user_id=$1 AND expires_at < now()', [userId]);
    await db.query(`INSERT INTO sessions (token_hash,user_id,expires_at) VALUES ($1,$2,now()+($3||' days')::interval)`, [sha(token), userId, SESSION_DAYS]);
    return token;
  }

  /* в базе лежит только хеш токена */
  async function userByToken(token) {
    if (typeof token !== 'string' || token.length < 30 || token.length > 100) return null;
    const { rows } = await pool.query(`UPDATE sessions s SET expires_at = now()+($2||' days')::interval
      FROM users u WHERE s.token_hash=$1 AND s.expires_at>now() AND u.id=s.user_id
      RETURNING u.id, u.nick, u.is_tester`, [sha(token), SESSION_DAYS]);
    return rows[0] || null;
  }

  const lockProgress = async (db, userId) =>
    (await db.query('SELECT state, rev, last_sync_id, EXTRACT(EPOCH FROM (now()-synced_at))::float AS seconds FROM progress WHERE user_id=$1 FOR UPDATE', [userId])).rows[0];

  async function saveProgress(db, userId, state) {
    const { rows } = await db.query('UPDATE progress SET state=$2, rev=rev+1 WHERE user_id=$1 RETURNING rev', [userId, state]);
    return rows[0].rev;
  }

  /* объявления, выставленные с этого устройства до регистрации, переходят аккаунту */
  async function claimLots(db, userId, marketToken) {
    if (typeof marketToken !== 'string' || marketToken.length < 16 || marketToken.length > 80) return;
    await db.query('UPDATE market_lots SET seller_id=$1 WHERE seller_id IS NULL AND seller_hash=$2', [userId, sha(marketToken)]);
  }

  const take = (st, l) => {
    if (!st.own.includes(l.veh)) st.own.push(l.veh);
    for (const [k, v] of Object.entries(l.parts)) if (!st.parts.includes(k + ':' + v)) st.parts.push(k + ':' + v);
    st.settings.eq[l.veh] = { ...l.parts };
    const paint = { ...l.paint };
    if (paint.bg !== undefined && !st.bg.includes(paint.bg)) st.bg.push(paint.bg);
    if (paint.sw === 1) st.flip = true;
    st.settings.custom[l.veh] = paint;
  };
  /* то, что ушло вместе с проданной техникой */
  const giveAway = (st, veh, parts) => {
    st.own = st.own.filter(v => v !== veh);
    const sold = Object.entries(parts).map(([k, v]) => k + ':' + v);
    st.parts = st.parts.filter(t => !sold.includes(t));
    for (const slots of Object.values(st.settings.eq)) for (const [k, v] of Object.entries(slots)) if (parts[k] === v) delete slots[k];
    delete st.settings.eq[veh];
    delete st.settings.custom[veh];
    if (st.settings.veh === veh) st.settings.veh = 'w01';
  };

  /* старый рынок: операция могла пройти на сервере, а ответ не дойти до игры.
     Доводим переносимый прогресс до того, что сервер уже сделал. */
  async function reconcile(db, st, b) {
    const pending = b.pending, token = b.marketToken;
    if (typeof token !== 'string' || !pending || !pending.lot) return;
    const hash = sha(token);
    const lot = (await db.query('SELECT * FROM market_lots WHERE id=$1 FOR UPDATE', [String(pending.lot.id)])).rows[0];
    if (!lot) return;
    if (pending.op === 'sell' && lot.seller_hash === hash) giveAway(st, lot.veh, lot.parts);
    else if (pending.op === 'buy' && lot.status === 'sold' && !lot.buyer_id && lot.buyer_hash === hash) {
      st.money = Math.max(0, st.money - lot.price); take(st, lot);
      await db.query('UPDATE market_lots SET buyer_hash=NULL WHERE id=$1', [lot.id]);   /* выдаётся один раз */
    } else if (pending.op === 'cancel' && lot.status === 'off' && lot.seller_hash === hash) take(st, lot);
  }

  function credentials(b) {
    const nick = typeof b.nick === 'string' ? b.nick.normalize('NFC').trim() : '';
    const password = typeof b.password === 'string' ? b.password : '';
    if (!NICK_RE.test(nick)) throw new ApiError(400, 'bad_nick');
    if (password.length < 8 || password.length > 128) throw new ApiError(400, 'bad_password');
    return { nick, password, key: nick.toLowerCase() };
  }

  const dummyHash = hashPassword(crypto.randomBytes(16).toString('hex'));

  /* ---------- таблица лидеров ---------- */
  const BOARDS = ['earned', 'tricks', 'best'];
  let boardCache = null, boardUntil = 0;
  async function loadBoards() {
    const { rows } = await pool.query('SELECT u.id, u.nick, u.is_tester, p.state FROM users u JOIN progress p ON p.user_id = u.id ORDER BY u.id');
    const players = rows.filter(r => !isTester(r)).map(r => ({ id: String(r.id), nick: r.nick, stats: S.publicState(r.state).stats }));
    const boards = {};
    for (const k of BOARDS) {
      boards[k] = players.map(p => ({ id: p.id, nick: p.nick, value: Number(p.stats[k]) || 0 }))
        .filter(p => p.value > 0).sort((a, b) => b.value - a.value);
    }
    return boards;
  }
  /* считается не чаще раза в 15 с, сколько бы игроков ни открыли таблицу */
  function boards() {
    if (!boardCache || Date.now() > boardUntil) {
      boardUntil = Date.now() + 15000;
      boardCache = loadBoards().catch(e => { boardCache = null; throw e; });
    }
    return boardCache;
  }

  const routes = {
    async 'GET /api/leaderboard'(b, ctx) {
      if (limited('board:' + ctx.ip, 60, 60000)) throw new ApiError(429, 'rate_limited');
      const user = ctx.token ? await userByToken(ctx.token) : null;
      const all = await boards();
      const top = {}, me = {};
      for (const k of BOARDS) {
        top[k] = all[k].slice(0, 50).map(p => ({ nick: p.nick, value: p.value, me: !!user && p.id === String(user.id) }));
        const i = user ? all[k].findIndex(p => p.id === String(user.id)) : -1;
        me[k] = i < 0 ? null : { place: i + 1, nick: all[k][i].nick, value: all[k][i].value };
      }
      return { top, me, tester: !!user && isTester(user) };
    },

    async 'POST /api/register'(b, ctx) {
      const { nick, password, key } = credentials(b);
      if (limited('reg:' + ctx.ip, envNum('REGISTER_LIMIT', 10), 3600000)) throw new ApiError(429, 'rate_limited');
      const pass = await hashPassword(password);
      try {
        return await tx(async db => {
          const user = (await db.query('INSERT INTO users (nick,nick_key,pass_hash) VALUES ($1,$2,$3) RETURNING id,nick,is_tester', [nick, key, pass])).rows[0];
          const imported = IMPORT_ON && b.legacy && typeof b.legacy === 'object';
          const state = imported ? S.importLegacy(b.legacy, IMPORT_CAP) : S.freshState();
          if (imported) {
            await reconcile(db, state, b);
            await claimLots(db, user.id, b.marketToken);
            /* деньги, уже полученные этим устройством, второй раз не начисляются */
            const paid = Array.isArray(b.paidLots) ? b.paidLots.slice(-300).map(String) : [];
            if (paid.length) await db.query(`UPDATE market_lots SET paid=TRUE WHERE seller_id=$1 AND status='sold' AND id = ANY($2)`, [user.id, paid]);
          }
          await db.query('INSERT INTO progress (user_id,state) VALUES ($1,$2)', [user.id, state]);
          return { token: await newSession(db, user.id), user: userInfo(user), state: S.publicState(state), rev: 1, imported: !!imported };
        });
      } catch (e) {
        if (e.code === '23505') throw new ApiError(409, 'nick_taken');
        throw e;
      }
    },

    async 'POST /api/login'(b, ctx) {
      const { password, key } = credentials(b);
      if (limited('login-ip:' + ctx.ip, 30, 600000) || limited('login:' + key + ':' + ctx.ip, 10, 600000) || limited('login-nick:' + key, 100, 600000)) {
        throw new ApiError(429, 'rate_limited');
      }
      const user = (await pool.query('SELECT id,nick,is_tester,pass_hash FROM users WHERE nick_key=$1', [key])).rows[0];
      /* хеш считается и для несуществующего ника, чтобы по времени ответа нельзя было их перебирать */
      const ok = await checkPassword(password, user ? user.pass_hash : await dummyHash);
      if (!user || !ok) throw new ApiError(401, 'bad_login');
      const p = (await pool.query('SELECT state,rev,last_sync_id FROM progress WHERE user_id=$1', [user.id])).rows[0];
      return { token: await newSession(pool, user.id), user: userInfo(user), state: S.publicState(p.state), rev: p.rev, lastSyncId: p.last_sync_id };
    },

    async 'POST /api/logout'(b, ctx) {
      if (ctx.token) await pool.query('DELETE FROM sessions WHERE token_hash=$1', [sha(ctx.token)]);
      return {};
    },

    async 'GET /api/me'(b, ctx) {
      const user = await ctx.user();
      const p = (await pool.query('SELECT state,rev,last_sync_id FROM progress WHERE user_id=$1', [user.id])).rows[0];
      return { user: userInfo(user), state: S.publicState(p.state), rev: p.rev, lastSyncId: p.last_sync_id };
    },

    async 'POST /api/sync'(b, ctx) {
      const user = await ctx.user();
      if (limited('sync:' + user.id, 90, 60000)) throw new ApiError(429, 'rate_limited');
      if (!b.state || typeof b.state !== 'object') throw new ApiError(400, 'bad');
      const syncId = String(b.syncId || '').slice(0, 40);
      return tx(async db => {
        const p = await lockProgress(db, user.id);
        /* кто-то другой (второе устройство, рынок) изменил прогресс — клиент сначала берёт свежий */
        if (b.rev !== p.rev) return { conflict: true, user: userInfo(user), state: S.publicState(p.state), rev: p.rev, lastSyncId: p.last_sync_id };
        const { state, rejected } = S.applySync(p.state, b.state, { seconds: p.seconds, rate: RATE, tester: isTester(user) });
        const r = await db.query('UPDATE progress SET state=$2, rev=rev+1, synced_at=now(), last_sync_id=$3 WHERE user_id=$1 RETURNING rev', [user.id, state, syncId]);
        return { user: userInfo(user), state: S.publicState(state), rev: r.rows[0].rev, rejected };
      });
    },

    async 'POST /api/rename'(b, ctx) {
      const user = await ctx.user();
      const nick = typeof b.nick === 'string' ? b.nick.normalize('NFC').trim() : '';
      if (!NICK_RE.test(nick)) throw new ApiError(400, 'bad_nick');
      if (limited('rename:' + user.id, 5, 3600000)) throw new ApiError(429, 'rate_limited');
      /* чужой ник тестера не даёт прав тестера */
      if (testers.has(nick.toLowerCase()) && !testers.has(user.nick.toLowerCase())) throw new ApiError(409, 'nick_taken');
      try {
        await pool.query('UPDATE users SET nick=$2, nick_key=$3 WHERE id=$1', [user.id, nick, nick.toLowerCase()]);
      } catch (e) {
        if (e.code === '23505') throw new ApiError(409, 'nick_taken');
        throw e;
      }
      return { user: userInfo({ ...user, nick }) };
    }
  };

  function send(res, status, body) {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*', 'X-Content-Type-Options': 'nosniff'
    });
    res.end(JSON.stringify(body));
  }

  function readBody(req) {
    return new Promise((ok, no) => {
      let size = 0; const chunks = [];
      req.on('data', c => {
        size += c.length;
        if (size > MAX_BODY) { no(new ApiError(413, 'too_large')); req.removeAllListeners('data'); req.resume(); } else chunks.push(c);
      });
      req.on('end', () => {
        try {
          const b = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
          ok(b && typeof b === 'object' ? b : {});
        } catch (_) { no(new ApiError(400, 'bad')); }
      });
      req.on('error', no);
    });
  }

  async function handle(req, res, path) {
    try {
      /* авторизация идёт заголовком, а не cookie, поэтому CSRF невозможен и CORS можно открыть */
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, Authorization', 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Max-Age': '86400' });
        return res.end();
      }
      if (req.method === 'GET' && path === '/api/status') return send(res, 200, { ok: true, accounts: enabled, ready });
      const route = routes[req.method + ' ' + path];
      if (!route) return send(res, 404, { ok: false, error: 'not_found' });
      if (!ready) return send(res, 503, { ok: false, error: enabled ? 'db_unavailable' : 'disabled' });
      const token = (/^Bearer (.+)$/.exec(req.headers.authorization || '') || [])[1];
      const ctx = {
        token,
        ip: clientIp(req.headers, req.socket.remoteAddress),
        async user() { const u = await userByToken(token); if (!u) throw new ApiError(401, 'auth'); return u; }
      };
      const body = req.method === 'POST' ? await readBody(req) : {};
      send(res, 200, { ok: true, ...(await route(body, ctx)) });
    } catch (e) {
      if (e instanceof ApiError) return send(res, e.status, { ok: false, error: e.code });
      console.error('API:', e.message);
      send(res, 500, { ok: false, error: 'server' });
    }
  }

  /* ---------- б/у рынок ---------- */
  const publicLot = (l, mine) => ({ id: l.id, nick: l.nick, price: l.price, veh: l.veh, parts: l.parts, paint: l.paint, mine });

  async function market(op, msg, hash) {
    if (!ready) return { ok: false, error: 'server' };
    const user = msg.session ? await userByToken(msg.session) : null;
    if (msg.session && !user) return { ok: false, error: 'auth' };
    const mine = l => user ? String(l.seller_id) === String(user.id) : (!l.seller_id && l.seller_hash === hash);

    if (op === 'list') {
      return tx(async db => {
        let credited = null;
        if (user) {
          const p = await lockProgress(db, user.id);
          const sold = (await db.query(`UPDATE market_lots SET paid=TRUE WHERE seller_id=$1 AND status='sold' AND NOT paid RETURNING price`, [user.id])).rows;
          if (sold.length) {
            const sum = sold.reduce((n, l) => n + l.price, 0);
            p.state.money += sum;
            credited = { sum, rev: await saveProgress(db, user.id, p.state), state: S.publicState(p.state) };
          }
        }
        const { rows } = await db.query(`(SELECT * FROM market_lots WHERE status='on' ORDER BY t DESC LIMIT 60)
          UNION SELECT * FROM market_lots WHERE status='on' AND (seller_id=$1 OR (seller_id IS NULL AND seller_hash=$2))`,
        [user ? user.id : null, hash]);
        /* гостю деньги за его старые объявления отдаются как раньше, в игру */
        const due = user ? [] : (await db.query(`SELECT id, price, veh FROM market_lots WHERE seller_id IS NULL AND seller_hash=$1 AND status='sold' AND NOT paid`, [hash])).rows;
        return { ok: true, list: rows.sort((a, b) => Number(b.t) - Number(a.t)).map(l => publicLot(l, mine(l))), due, credited };
      });
    }
    if (op === 'paid') {
      if (!user && Array.isArray(msg.ids)) {
        await pool.query(`UPDATE market_lots SET paid=TRUE WHERE seller_id IS NULL AND seller_hash=$1 AND status='sold' AND id = ANY($2)`, [hash, msg.ids.slice(0, 100).map(String)]);
      }
      return { ok: true };
    }
    if (!user) return guestMarket(op, msg, hash);
    if (limited('market:' + user.id, 30, 60000)) return { ok: false, error: 'rate_limited' };
    if (typeof msg.id !== 'string' || !/^[a-z0-9]{8,40}$/.test(msg.id)) return { ok: false, error: 'bad' };

    return tx(async db => {
      /* порядок блокировок всегда один: прогресс игрока, затем объявление */
      const p = await lockProgress(db, user.id);
      const st = p.state;
      const lot = (await db.query('SELECT * FROM market_lots WHERE id=$1 FOR UPDATE', [msg.id])).rows[0];
      const done = async (extra, changed) => {
        const rev = changed ? await saveProgress(db, user.id, st) : p.rev;
        return { ok: true, ...extra, account: { rev, state: S.publicState(st) } };
      };

      if (op === 'sell') {
        if (lot) return mine(lot) ? done({}, false) : { ok: false, error: 'bad' };
        if (!C.SELLABLE.has(msg.veh) || !st.own.includes(msg.veh)) return { ok: false, error: 'bad' };
        if (!Number.isInteger(msg.price) || msg.price < 1 || msg.price > 1000000) return { ok: false, error: 'bad_price' };
        const count = (await db.query(`SELECT count(*) FILTER (WHERE seller_id=$1)::int AS mine, count(*)::int AS total FROM market_lots WHERE status='on'`, [user.id])).rows[0];
        if (count.mine >= 10 || count.total >= 500) return { ok: false, error: 'limit' };
        const parts = {};
        for (const [k, v] of Object.entries(msg.parts && typeof msg.parts === 'object' ? msg.parts : {})) {
          if (st.parts.includes(k + ':' + v)) parts[k] = v;
        }
        /* краска берётся из присланной, но бугель и маятник — только купленные */
        const paint = S.cleanPaint(msg.paint);
        if (!st.bg.includes(paint.bg)) delete paint.bg;
        if (!st.flip) delete paint.sw;
        await db.query(`INSERT INTO market_lots (id,seller_hash,seller_id,nick,price,veh,parts,paint,status,t)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'on',$9)`, [msg.id, hash, user.id, user.nick, msg.price, msg.veh, parts, paint, Date.now()]);
        giveAway(st, msg.veh, parts);
        return done({}, true);
      }

      if (!lot) return { ok: false, error: 'gone' };
      if (op === 'buy') {
        if (lot.status === 'sold' && String(lot.buyer_id) === String(user.id)) return done({ item: publicLot(lot, false) }, false);
        if (lot.status !== 'on') return { ok: false, error: 'gone' };
        if (mine(lot)) return { ok: false, error: 'own' };
        if (msg.price !== lot.price) return { ok: false, error: 'gone' };
        if (st.own.includes(lot.veh)) return { ok: false, error: 'have' };
        if (st.money < lot.price) return { ok: false, error: 'money' };
        await db.query(`UPDATE market_lots SET status='sold', buyer_id=$2 WHERE id=$1`, [lot.id, user.id]);
        st.money -= lot.price;
        take(st, lot);
        return done({ item: publicLot(lot, false) }, true);
      }
      if (op === 'cancel') {
        if (!mine(lot) || lot.status === 'sold') return { ok: false, error: 'gone' };
        if (lot.status === 'off') return done({ item: publicLot(lot, true) }, false);
        if (st.own.includes(lot.veh)) return { ok: false, error: 'have' };
        await db.query(`UPDATE market_lots SET status='off' WHERE id=$1`, [lot.id]);
        take(st, lot);
        return done({ item: publicLot(lot, true) }, true);
      }
      return { ok: false, error: 'bad' };
    });
  }

  /* без аккаунта: только завершить начатое раньше и забрать свои старые объявления */
  async function guestMarket(op, msg, hash) {
    return tx(async db => {
      const lot = (await db.query('SELECT * FROM market_lots WHERE id=$1 FOR UPDATE', [String(msg.id)])).rows[0];
      if (!lot) return { ok: false, error: 'auth' };
      const own = !lot.seller_id && lot.seller_hash === hash;
      if (op === 'sell' && own) return { ok: true };
      if (op === 'buy' && lot.status === 'sold' && !lot.buyer_id && lot.buyer_hash === hash) return { ok: true, item: publicLot(lot, false) };
      if (op === 'cancel' && own && lot.status !== 'sold') {
        await db.query(`UPDATE market_lots SET status='off' WHERE id=$1`, [lot.id]);
        return { ok: true, item: publicLot(lot, true) };
      }
      return { ok: false, error: 'auth' };
    });
  }

  return { enabled, init, close, handle, market, status: () => enabled ? (ready ? 'ready' : 'db_unavailable') : 'disabled' };
}

module.exports = { createAccounts, hashPassword, checkPassword };
