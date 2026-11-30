'use strict';
/* RITUAL server: static site + JSON API. Node built-ins (node:sqlite needs Node 22.13+) plus the Anthropic SDK for proof checks. */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { openDb } = require('./db');
const { createVerifier } = require('./verify');
const localCheck = require('./local-check');
const { createPush } = require('./push');
// Free local checks by default. Set RITUAL_VERIFIER=claude to use the paid Claude API instead.
const USE_CLAUDE = process.env.RITUAL_VERIFIER === 'claude';

const ROOT = path.resolve(__dirname, '..');
const MAX_BODY = 8 * 1024 * 1024; // shortcut: proof photos live inside the state JSON; move them to object storage if users hit this
const SESSION_MS = 30 * 864e5;
const AUTH_LIMIT = { max: 20, windowMs: 15 * 60e3 };
const VERIFY_LIMIT = { max: 30, windowMs: 60 * 60e3 }; // per user: bounds API spend and photo-spamming
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.webp': 'image/webp', '.woff2': 'font/woff2', '.png': 'image/png', '.svg': 'image/svg+xml', '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml', '.webmanifest': 'application/manifest+json', '.json': 'application/json',
};
// Only these paths are public. Everything else (server/, data/, test/, package.json) is never served.
const PUBLIC = /^\/(?:[\w-]+\.(?:html|webmanifest|txt|xml)|sw\.js|\.well-known\/assetlinks\.json|(?:css|js|assets|assets\/fonts)\/[\w-]+(?:\.[\w-]+)+)$/;
const SEC = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
};

const err = (status, message) => Object.assign(new Error(message), { status });
const tokenHash = (t) => crypto.createHash('sha256').update(t).digest('hex');
const scrypt = (pw, salt) => new Promise((res, rej) => crypto.scrypt(pw, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (e, k) => (e ? rej(e) : res(k))));

async function hashPw(pw) {
  const salt = crypto.randomBytes(16);
  return `scrypt$${salt.toString('base64')}$${(await scrypt(pw, salt)).toString('base64')}`;
}
async function checkPw(pw, stored) {
  if (!String(stored || '').startsWith('scrypt$')) return false; // Google-only accounts have no password
  const [, s, h] = stored.split('$');
  const k = await scrypt(pw, Buffer.from(s, 'base64')), hb = Buffer.from(h, 'base64');
  return hb.length === k.length && crypto.timingSafeEqual(hb, k);
}

// Creates tables on first start and applies later column additions. Foreign keys are not relied on
// (Turso over HTTP does not enforce them), so account deletion removes each table's rows explicitly.
async function setupSchema(db, local) {
  if (local) await db.exec('PRAGMA foreign_keys = ON'); // enforced on local files; Turso over HTTP does not keep it
  await db.exec(`
    CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE COLLATE NOCASE, name TEXT NOT NULL, pw TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS states (user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, data TEXT NOT NULL, version INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS proofs (user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, day TEXT NOT NULL, task_id TEXT NOT NULL,
      verified INTEGER NOT NULL, confidence REAL NOT NULL, reason TEXT NOT NULL, model TEXT NOT NULL, checked_at INTEGER NOT NULL, PRIMARY KEY (user_id, day, task_id));
  `);
  try { await db.exec('ALTER TABLE proofs ADD COLUMN hash TEXT'); } catch { /* column already exists */ }
  try { await db.exec('ALTER TABLE users ADD COLUMN google_sub TEXT'); } catch { /* column already exists */ }
  await db.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_google ON users(google_sub) WHERE google_sub IS NOT NULL');
}

function createApp({
  dbFile = path.join(ROOT, 'data', 'ritual.db'),
  dbUrl = process.env.DB_URL || `file:${dbFile.replace(/\\/g, '/')}`, // DB_URL=libsql://... for Turso
  dbToken = process.env.DB_AUTH_TOKEN,
  secure = process.env.COOKIE_SECURE === '1',
  trustProxy = process.env.TRUST_PROXY === '1',
  verify = USE_CLAUDE ? createVerifier() : localCheck.createLocalVerifier(),
  inspect = localCheck.inspect,
  googleFetch = fetch,
} = {}) {
  const db = openDb({ url: dbUrl, authToken: dbToken });
  const ready = setupSchema(db, dbUrl.startsWith('file:'));
  const q = {
    insUser: db.prepare('INSERT INTO users (email, name, pw, created_at) VALUES (?, ?, ?, ?)'),
    userByEmail: db.prepare('SELECT * FROM users WHERE email = ?'),
    setName: db.prepare('UPDATE users SET name = ? WHERE id = ?'),
    delUser: { run: (id) => db.batch(['push_subs', 'proofs', 'states', 'sessions'].map((t) => [`DELETE FROM ${t} WHERE user_id = ?`, [id]]).concat([['DELETE FROM users WHERE id = ?', [id]]])) },
    insSession: db.prepare('INSERT INTO sessions (token, user_id, expires_at) SELECT ?, id, ? FROM users WHERE id = ?'),
    // Ids from before AUTOINCREMENT can be reused, so a new account first clears anything left under its id.
    clearOrphans: { run: (id) => db.batch(['push_subs', 'proofs', 'states', 'sessions'].map((t) => [`DELETE FROM ${t} WHERE user_id = ?`, [id]])) },
    delSession: db.prepare('DELETE FROM sessions WHERE token = ?'),
    purgeSessions: db.prepare('DELETE FROM sessions WHERE expires_at < ?'),
    sessionUser: db.prepare('SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ? AND s.expires_at > ?'),
    getState: db.prepare('SELECT data, version FROM states WHERE user_id = ?'),
    // Optimistic concurrency done in SQL: the write only lands if the version is still the one the client saw.
    insState: db.prepare('INSERT INTO states (user_id, data, version, updated_at) SELECT id, ?, 1, ? FROM users WHERE id = ? ON CONFLICT(user_id) DO NOTHING'),
    updState: db.prepare('UPDATE states SET data = ?, version = version + 1, updated_at = ? WHERE user_id = ? AND version = ?'),
    putProof: db.prepare(`INSERT INTO proofs (user_id, day, task_id, verified, confidence, reason, model, checked_at, hash) SELECT id, ?, ?, ?, ?, ?, ?, ?, ? FROM users WHERE id = ?
      ON CONFLICT(user_id, day, task_id) DO UPDATE SET verified = excluded.verified, confidence = excluded.confidence, reason = excluded.reason, model = excluded.model, checked_at = excluded.checked_at, hash = excluded.hash`),
    verifiedProofs: db.prepare('SELECT day, task_id, hash FROM proofs WHERE user_id = ? AND verified = 1'),
    userByGoogle: db.prepare('SELECT * FROM users WHERE google_sub = ?'),
    // Emails are not verified at password signup, so linking Google proves ownership and removes the old password.
    linkGoogle: db.prepare("UPDATE users SET google_sub = ?, pw = '' WHERE id = ?"),
    endSessions: db.prepare('DELETE FROM sessions WHERE user_id = ?'),
    insGoogleUser: db.prepare("INSERT INTO users (email, name, pw, google_sub, created_at) VALUES (?, ?, '', ?, ?)"),
  };
  let DUMMY = null; // compared against for unknown emails so response time does not reveal which emails exist
  const hits = new Map();

  const cookie = (v, maxAgeS) => `rsid=${v}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeS}${secure ? '; Secure' : ''}`;
  async function startSession(res, userId) {
    const t = crypto.randomBytes(32).toString('base64url');
    await q.purgeSessions.run(Date.now());
    await q.insSession.run(tokenHash(t), Date.now() + SESSION_MS, userId);
    res.setHeader('Set-Cookie', cookie(t, SESSION_MS / 1000));
  }
  function cookieToken(req) {
    const m = /(?:^|;\s*)rsid=([\w-]+)/.exec(req.headers.cookie || '');
    return m && m[1];
  }
  async function currentUser(req) {
    const t = cookieToken(req);
    return t ? await q.sessionUser.get(tokenHash(t), Date.now()) : undefined;
  }
  // Behind a hosting proxy (TRUST_PROXY=1) every request arrives from the proxy, so use the address it appends last
  // to X-Forwarded-For. Earlier entries are ignored: a client can write anything there.
  const clientIp = (req) => {
    const fwd = trustProxy && String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean).pop();
    return fwd || req.socket.remoteAddress || '?';
  };
  function limit(req) {
    const ip = clientIp(req), now = Date.now();
    const h = hits.get(ip);
    if (!h || h.reset < now) return hits.set(ip, { n: 1, reset: now + AUTH_LIMIT.windowMs });
    if (++h.n > AUTH_LIMIT.max) throw err(429, 'Too many attempts. Try again in 15 minutes.');
  }
  const verifyHits = new Map();
  function limitVerify(userId) {
    const now = Date.now(), h = verifyHits.get(userId);
    if (!h || h.reset < now) return verifyHits.set(userId, { n: 1, reset: now + VERIFY_LIMIT.windowMs });
    if (++h.n > VERIFY_LIMIT.max) throw err(429, 'Too many proof checks this hour. Try again later.');
  }

  function readJson(req) {
    return new Promise((resolve, reject) => {
      // Requiring JSON forces a CORS preflight for cross-site requests, which this server never approves (CSRF guard).
      if (!/^application\/json\b/.test(req.headers['content-type'] || '')) return reject(err(415, 'Expected JSON'));
      let size = 0; const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > MAX_BODY) { reject(err(413, 'Too much data')); req.destroy(); } else chunks.push(c);
      });
      req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(err(400, 'Invalid JSON')); } });
      req.on('error', reject);
    });
  }
  function json(res, status, body) {
    const s = JSON.stringify(body);
    res.writeHead(status, { ...SEC, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(s) });
    res.end(s);
  }
  const publicUser = (u) => ({ name: u.name, email: u.email, hasPassword: String(u.pw || '').startsWith('scrypt$') });
  const push = createPush({ db, contact: process.env.PUSH_CONTACT || 'https://github.com/Heet6017/ritual',
    getState: async (id) => { const s = await q.getState.get(id); return s ? JSON.parse(s.data) : null; } });

  // Google Sign-In (OAuth 2.0 authorization code flow). Off unless all three settings are present.
  const google = process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET && process.env.PUBLIC_URL
    ? { id: process.env.GOOGLE_CLIENT_ID, secret: process.env.GOOGLE_CLIENT_SECRET, redirect: `${process.env.PUBLIC_URL.replace(/\/$/, '')}/api/auth/google/callback` } : null;
  const redirect = (res, to, cookies) => { res.writeHead(302, { ...SEC, Location: to, ...(cookies ? { 'Set-Cookie': cookies } : {}) }); res.end(); };
  const gCookie = (v, maxAge) => `gstate=${v}; Path=/api/auth; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
  async function googleCallback(req, res, url) {
    const fail = () => redirect(res, '/app.html?login=google-failed', [gCookie('', 0)]);
    const st = /(?:^|;\s*)gstate=([\w-]+)/.exec(req.headers.cookie || '')?.[1];
    const code = url.searchParams.get('code');
    if (!google || !st || st !== url.searchParams.get('state') || !code) return fail(); // state check blocks login CSRF
    const r = await googleFetch('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code, client_id: google.id, client_secret: google.secret, redirect_uri: google.redirect, grant_type: 'authorization_code' }),
    }).catch(() => null);
    const tok = r && r.ok ? await r.json().catch(() => null) : null;
    // The ID token came straight from Google's token endpoint over TLS, so its claims are checked rather than its signature.
    let c = null;
    try { c = JSON.parse(Buffer.from(String(tok?.id_token).split('.')[1], 'base64url').toString('utf8')); } catch { return fail(); }
    const okIss = c.iss === 'https://accounts.google.com' || c.iss === 'accounts.google.com';
    if (!okIss || c.aud !== google.id || !(c.exp * 1000 > Date.now()) || !c.sub || !c.email || c.email_verified !== true) return fail();
    const email = String(c.email).toLowerCase();
    let u = await q.userByGoogle.get(c.sub) || await q.userByEmail.get(email);
    // Someone may have pre-registered this email with a password. Google has now proved who owns it, so the
    // password and every existing session are revoked: whoever set that password loses access.
    if (u && !u.google_sub) { await q.linkGoogle.run(c.sub, u.id); await q.endSessions.run(u.id); }
    if (!u) { await q.insGoogleUser.run(email, String(c.name || email.split('@')[0]).slice(0, 80), c.sub, Date.now()); u = await q.userByGoogle.get(c.sub); await q.clearOrphans.run(u.id); }
    await startSession(res, u.id);
    return redirect(res, '/app.html#/today', [res.getHeader('Set-Cookie'), gCookie('', 0)]);
  }

  async function api(req, res, p) {
    const m = req.method;
    if (m !== 'GET') {
      const o = req.headers.origin;
      if (o && o !== 'null' && new URL(o).host !== req.headers.host) throw err(403, 'Cross-site request blocked');
    }
    if (p === '/api/signup' && m === 'POST') {
      limit(req);
      const { name, email, password } = await readJson(req);
      const n = String(name || '').trim().slice(0, 80), e = String(email || '').trim().toLowerCase();
      if (!n) throw err(400, 'Name is required');
      if (e.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw err(400, 'Enter a valid email');
      if (typeof password !== 'string' || password.length < 8 || password.length > 200) throw err(400, 'Password must be at least 8 characters');
      const pw = await hashPw(password);
      let id;
      try { id = Number((await q.insUser.run(e, n, pw, Date.now())).lastInsertRowid); await q.clearOrphans.run(id); }
      catch (x) { if (/UNIQUE/.test(x.message)) throw err(409, 'An account with this email already exists'); throw x; }
      await startSession(res, id);
      return json(res, 201, { user: { name: n, email: e } });
    }
    if (p === '/api/login' && m === 'POST') {
      limit(req);
      const { email, password } = await readJson(req);
      const u = await q.userByEmail.get(String(email || '').trim().toLowerCase());
      DUMMY ??= await hashPw(crypto.randomBytes(16).toString('hex'));
      const ok = await checkPw(String(password || ''), u ? u.pw : DUMMY);
      if (!u || !ok) throw err(401, 'Email or password is incorrect');
      await startSession(res, u.id);
      return json(res, 200, { user: publicUser(u) });
    }
    if (p === '/api/auth/config' && m === 'GET') return json(res, 200, { google: !!google });
    if (p === '/api/auth/google' && m === 'GET') {
      if (!google) throw err(404, 'Google Sign-In is not set up');
      const state = crypto.randomBytes(24).toString('base64url');
      const qs = new URLSearchParams({ client_id: google.id, redirect_uri: google.redirect, response_type: 'code', scope: 'openid email profile', state, prompt: 'select_account' });
      return redirect(res, `https://accounts.google.com/o/oauth2/v2/auth?${qs}`, [gCookie(state, 600)]);
    }
    if (p === '/api/auth/google/callback' && m === 'GET') return googleCallback(req, res, new URL(req.url, 'http://x'));
    if (p === '/api/push/key' && m === 'GET') return json(res, 200, { key: push.publicKey });
    if (p === '/api/logout' && m === 'POST') {
      const t = cookieToken(req);
      if (t) await q.delSession.run(tokenHash(t));
      res.setHeader('Set-Cookie', cookie('', 0));
      return json(res, 200, { ok: true });
    }

    const user = await currentUser(req);
    if (!user) throw err(401, 'Not signed in');

    if (p === '/api/me' && m === 'GET') return json(res, 200, { user: publicUser(user) });
    if (p === '/api/state' && m === 'GET') {
      const s = await q.getState.get(user.id);
      return json(res, 200, s ? { data: JSON.parse(s.data), version: s.version } : { data: null, version: 0 });
    }
    if (p === '/api/state' && m === 'PUT') {
      const { data, version } = await readJson(req);
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw err(400, 'State must be an object');
      const cur = await q.getState.get(user.id), curV = cur ? cur.version : 0;
      const prev = cur ? JSON.parse(cur.data) : null;
      if (version !== curV) return json(res, 409, { data: prev, version: curV });
      // A proof only counts if this server verified it, or it was already saved (data from before verification existed).
      const ok = new Set((await await q.verifiedProofs.all(user.id)).map((r) => `${r.day}|${r.task_id}`));
      let stripped = 0;
      for (const [day, d] of Object.entries(data.days || {})) {
        if (!d || typeof d.proofs !== 'object' || !d.proofs) continue;
        for (const tid of Object.keys(d.proofs)) {
          if (ok.has(`${day}|${tid}`) || prev?.days?.[day]?.proofs?.[tid]) continue;
          delete d.proofs[tid]; stripped++;
        }
      }
      const saved = curV === 0 ? await q.insState.run(JSON.stringify(data), Date.now(), user.id) : await q.updState.run(JSON.stringify(data), Date.now(), user.id, curV);
      if (saved.changes === 0) { const now = await q.getState.get(user.id); return json(res, 409, { data: now ? JSON.parse(now.data) : null, version: now ? now.version : 0 }); }
      const nm = typeof data.user?.name === 'string' ? data.user.name.trim().slice(0, 80) : '';
      if (nm && nm !== user.name) await q.setName.run(nm, user.id);
      return json(res, 200, { version: curV + 1, stripped });
    }
    if (p === '/api/verify' && m === 'POST') {
      limitVerify(user.id);
      const { day, taskId, image, taken } = await readJson(req);
      if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw err(400, 'Invalid day');
      // The client sends its local date; allow any time zone, but not past or future days.
      if (!(Math.abs(Date.parse(`${day}T12:00:00Z`) - Date.now()) <= 36 * 3600e3)) throw err(400, 'Proof can only be added for today.');
      const img = /^data:image\/jpeg;base64,([A-Za-z0-9+/]+={0,2})$/.exec(typeof image === 'string' ? image : '');
      if (!img) throw err(400, 'Proof must be a JPEG photo.');
      if (img[1].length > 3_000_000) throw err(413, 'That photo is too large.');
      const st = await q.getState.get(user.id);
      const task = st && (JSON.parse(st.data).tasks || []).find((t) => t && t.id === taskId);
      if (!task) throw err(400, 'That task was not found. Wait a moment and try again.');
      const no = (reason) => json(res, 200, { verified: false, confidence: 1, reason });

      // 1. Capture date, read from the photo on the user's device. It catches honest mix-ups, not determined cheating.
      if (typeof taken === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(taken) && taken !== day) return no(`This photo is from ${taken}. Proof has to be taken today.`);
      // 2. Decode, then reject near-empty images.
      let info;
      try { info = await inspect(Buffer.from(img[1], 'base64')); } catch { throw err(422, 'That image could not be read. Try a different photo.'); }
      if (info.std < 6) return no('This image is blank. Take a photo of the activity.');
      // 3. Reused photos: compare fingerprints with every proof this user had accepted before.
      const reused = (await await q.verifiedProofs.all(user.id)).find((r) => r.hash && !(r.day === day && r.task_id === taskId) && localCheck.distance(r.hash, info.hash) <= 6);
      if (reused) return no(`This photo was already used as proof on ${reused.day}. Take a new one.`);
      // 4. Does it show the task?
      const v = await verify({ taskName: String(task.name || '').slice(0, 120), taskDesc: String(task.desc || '').slice(0, 400), imageBase64: img[1] });
      await q.putProof.run(day, taskId, v.verified ? 1 : 0, v.confidence, v.reason, v.model || '', Date.now(), info.hash, user.id);
      return json(res, 200, { verified: v.verified, confidence: v.confidence, reason: v.reason });
    }
    if (p === '/api/push/subscribe' && m === 'POST') {
      const { subscription, tz } = await readJson(req);
      const problem = await push.subscribe(user.id, subscription, tz);
      if (problem) throw err(400, problem);
      return json(res, 200, { ok: true });
    }
    if (p === '/api/push/unsubscribe' && m === 'POST') {
      const { endpoint } = await readJson(req);
      await push.unsubscribe(user.id, endpoint);
      return json(res, 200, { ok: true });
    }
    if (p === '/api/account' && m === 'DELETE') {
      const { password, confirm } = await readJson(req);
      // Accounts with a password confirm with it; Google-only accounts type DELETE instead.
      const ok = publicUser(user).hasPassword ? await checkPw(String(password || ''), user.pw) : confirm === 'DELETE';
      if (!ok) throw err(401, publicUser(user).hasPassword ? 'Password is incorrect' : 'Type DELETE to confirm');
      await q.delUser.run(user.id); // removes the user's rows from every table
      res.setHeader('Set-Cookie', cookie('', 0));
      return json(res, 200, { ok: true });
    }
    throw err(404, 'Not found');
  }

  function notFound(req, res) {
    fs.readFile(path.join(ROOT, '404.html'), (e, buf) => {
      res.writeHead(404, { ...SEC, 'Content-Type': 'text/html; charset=utf-8' });
      res.end(e || req.method === 'HEAD' ? '' : buf);
    });
  }
  function serveStatic(req, res, p) {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { ...SEC, Allow: 'GET, HEAD' }); return res.end(); }
    if (p === '/') p = '/index.html';
    const file = path.join(ROOT, p);
    if (!PUBLIC.test(p) || !file.startsWith(ROOT + path.sep)) return notFound(req, res);
    fs.stat(file, (e, st) => {
      if (e || !st.isFile()) return notFound(req, res);
      res.writeHead(200, {
        ...SEC,
        'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
        'Content-Length': st.size,
        'Cache-Control': p.startsWith('/assets/') ? 'public, max-age=604800' : 'no-cache',
      });
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(file).pipe(res);
    });
  }

  const server = http.createServer(async (req, res) => {
    let p;
    try { p = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { return json(res, 400, { error: 'Bad URL' }); }
    try {
      if (p.startsWith('/api/')) { await ready; await push.ready; return await api(req, res, p); }
      return serveStatic(req, res, p);
    } catch (e) {
      if (res.headersSent) return res.destroy();
      if (e.status) return json(res, e.status, { error: e.message });
      console.error(e);
      return json(res, 500, { error: 'Something went wrong on our side' });
    }
  });
  server.push = push;
  server.on('close', () => db.close());
  return server;
}

module.exports = { createApp };

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const app = createApp({ dbFile: process.env.DB_FILE });
  app.listen(port, () => {
    console.log(`RITUAL running at http://localhost:${port} (proof checks: ${USE_CLAUDE ? 'Claude API' : 'free, local'}, Google Sign-In: ${process.env.GOOGLE_CLIENT_ID ? 'on' : 'off'})`);
    if (!USE_CLAUDE) localCheck.warm();
    // Every 20 s, so no reminder minute is skipped; the send log stops repeats.
    setInterval(() => app.push.tick().catch((e) => console.error('push tick:', e.message)), 20_000);
  });
}
