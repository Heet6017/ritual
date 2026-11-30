// Run: node --test test/
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { createApp } = require('../server/server.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ritual-'));
let server, base;
before(async () => {
  // Fake verifier: photos whose data starts with "R09P" ("GOOD") pass, everything else is rejected.
  // Fake inspect: fingerprint = image bytes in hex; an image starting with a zero byte counts as blank.
  server = createApp({
    dbFile: path.join(dir, 'test.db'),
    verify: async ({ imageBase64 }) => ({ verified: imageBase64.startsWith('R09P'), confidence: 0.9, reason: 'fake', model: 'fake' }),
    inspect: async (buf) => ({ hash: buf.toString('hex').padEnd(16, '0').slice(0, 16), std: buf[0] === 0 ? 0 : 50 }),
  });
  await new Promise((r) => server.listen(0, r));
  base = `http://localhost:${server.address().port}`;
});
after(() => { server.close(); server.closeAllConnections(); });

async function call(method, url, body, cookie, headers = {}) {
  const r = await fetch(base + url, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const setCookie = r.headers.get('set-cookie');
  return { status: r.status, body: await r.json().catch(() => null), cookie: setCookie && setCookie.split(';')[0] };
}

test('signup, session, state versioning, delete', async () => {
  const s = await call('POST', '/api/signup', { name: 'Sam', email: 'Sam@Test.dev', password: 'longenough' });
  assert.strictEqual(s.status, 201);
  assert.strictEqual(s.body.user.email, 'sam@test.dev');
  const c = s.cookie;

  assert.strictEqual((await call('POST', '/api/signup', { name: 'X', email: 'sam@test.dev', password: 'longenough' })).status, 409);
  assert.strictEqual((await call('GET', '/api/me', null, c)).body.user.name, 'Sam');
  assert.deepStrictEqual((await call('GET', '/api/state', null, c)).body, { data: null, version: 0 });

  assert.strictEqual((await call('PUT', '/api/state', { data: { user: { name: 'Samuel' } }, version: 0 }, c)).body.version, 1);
  const stale = await call('PUT', '/api/state', { data: { user: { name: 'Old' } }, version: 0 }, c);
  assert.strictEqual(stale.status, 409);
  assert.strictEqual(stale.body.version, 1);
  assert.strictEqual(stale.body.data.user.name, 'Samuel');
  assert.strictEqual((await call('GET', '/api/me', null, c)).body.user.name, 'Samuel');

  assert.strictEqual((await call('DELETE', '/api/account', { password: 'wrongpass' }, c)).status, 401);
  assert.strictEqual((await call('DELETE', '/api/account', { password: 'longenough' }, c)).status, 200);
  assert.strictEqual((await call('GET', '/api/me', null, c)).status, 401);
});

test('login, logout and bad credentials', async () => {
  await call('POST', '/api/signup', { name: 'Ana', email: 'ana@test.dev', password: 'password123' });
  assert.strictEqual((await call('POST', '/api/login', { email: 'ana@test.dev', password: 'nope-nope' })).status, 401);
  assert.strictEqual((await call('POST', '/api/login', { email: 'ghost@test.dev', password: 'password123' })).status, 401);
  const l = await call('POST', '/api/login', { email: 'ANA@test.dev', password: 'password123' });
  assert.strictEqual(l.status, 200);
  await call('POST', '/api/logout', {}, l.cookie);
  assert.strictEqual((await call('GET', '/api/state', null, l.cookie)).status, 401);
});

test('input validation and CSRF guards', async () => {
  assert.strictEqual((await call('POST', '/api/signup', { name: 'A', email: 'bad', password: 'longenough' })).status, 400);
  assert.strictEqual((await call('POST', '/api/signup', { name: 'A', email: 'a@b.co', password: 'short' })).status, 400);
  const form = await fetch(base + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'email=a' });
  assert.strictEqual(form.status, 415);
  assert.strictEqual((await call('POST', '/api/login', { email: 'a@b.co', password: 'x' }, null, { Origin: 'https://evil.example' })).status, 403);
});

test('static files: public pages served, private files never', async () => {
  const home = await fetch(base + '/');
  assert.strictEqual(home.status, 200);
  assert.match(home.headers.get('content-security-policy'), /script-src 'self'/);
  assert.strictEqual((await fetch(base + '/js/app.js')).status, 200);
  const font = await fetch(base + '/assets/fonts/satoshi-500.woff2');
  assert.strictEqual(font.status, 200);
  assert.strictEqual(font.headers.get('content-type'), 'font/woff2');
  for (const p of ['/server/server.js', '/package.json', '/data/ritual.db', '/test/server.test.js', '/js/..%2f..%2fpackage.json', '/.claude/launch.json']) {
    assert.strictEqual((await fetch(base + p)).status, 404, p);
  }
});

test('proofs only count when the server verified them', async () => {
  const s = await call('POST', '/api/signup', { name: 'Vi', email: 'vi@test.dev', password: 'password123' });
  const c = s.cookie;
  const today = new Date().toISOString().slice(0, 10);
  const days = (proofs) => ({ [today]: { food: {}, steps: 0, proofs, done: {} } });
  await call('PUT', '/api/state', { data: { user: { name: 'Vi' }, tasks: [{ id: 't1', name: 'Walk' }, { id: 't2', name: 'Read' }], days: {} }, version: 0 }, c);

  assert.strictEqual((await call('POST', '/api/verify', { day: today, taskId: 't1', image: 'data:image/jpeg;base64,R09PRA==' })).status, 401);
  assert.strictEqual((await call('POST', '/api/verify', { day: '2020-01-01', taskId: 't1', image: 'data:image/jpeg;base64,R09PRA==' }, c)).status, 400);
  assert.strictEqual((await call('POST', '/api/verify', { day: today, taskId: 'nope', image: 'data:image/jpeg;base64,R09PRA==' }, c)).status, 400);
  assert.strictEqual((await call('POST', '/api/verify', { day: today, taskId: 't1', image: 'data:image/png;base64,R09PRA==' }, c)).status, 400);

  const good = await call('POST', '/api/verify', { day: today, taskId: 't1', image: 'data:image/jpeg;base64,R09PRA==' }, c);
  assert.deepStrictEqual([good.status, good.body.verified], [200, true]);
  const bad = await call('POST', '/api/verify', { day: today, taskId: 't2', image: 'data:image/jpeg;base64,QkFE' }, c);
  assert.deepStrictEqual([bad.status, bad.body.verified], [200, false]);
  const reused = await call('POST', '/api/verify', { day: today, taskId: 't2', image: 'data:image/jpeg;base64,R09PRA==' }, c);
  assert.deepStrictEqual([reused.body.verified, /already used/.test(reused.body.reason)], [false, true]);
  const blank = await call('POST', '/api/verify', { day: today, taskId: 't2', image: 'data:image/jpeg;base64,AAAA' }, c);
  assert.deepStrictEqual([blank.body.verified, /blank/.test(blank.body.reason)], [false, true]);
  const old = await call('POST', '/api/verify', { day: today, taskId: 't2', image: 'data:image/jpeg;base64,R09PRB==', taken: '2026-01-02' }, c);
  assert.deepStrictEqual([old.body.verified, /2026-01-02/.test(old.body.reason)], [false, true]);

  // Client claims both tasks done: only the verified one is kept.
  const put = await call('PUT', '/api/state', { data: { user: { name: 'Vi' }, tasks: [], days: days({ t1: { img: '', at: 1 }, t2: { img: '', at: 1 } }) }, version: 1 }, c);
  assert.strictEqual(put.body.stripped, 1);
  const st = await call('GET', '/api/state', null, c);
  assert.deepStrictEqual(Object.keys(st.body.data.days[today].proofs), ['t1']);
});

test('behind a proxy, rate limits key on the address the proxy appended', async () => {
  const app = createApp({ dbFile: path.join(dir, 'proxy.db'), trustProxy: true, verify: async () => ({}), inspect: async () => ({}) });
  await new Promise((r) => app.listen(0, r));
  const url = `http://localhost:${app.address().port}/api/login`;
  const login = (xff) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': xff }, body: '{"email":"x@y.z","password":"wrong-pass"}' }).then((r) => r.status);
  for (let i = 0; i < 20; i++) assert.strictEqual(await login(`10.0.0.${i}, 9.9.9.9`), 401); // spoofed first entries do not help
  assert.strictEqual(await login('10.0.0.99, 9.9.9.9'), 429);
  assert.strictEqual(await login('9.9.9.8'), 401); // a different visitor is unaffected
  app.close(); app.closeAllConnections();
});

test('a deleted account leaves nothing a later signup can inherit', async () => {
  const a = await call('POST', '/api/signup', { name: 'Old', email: 'old@test.dev', password: 'password123' });
  await call('PUT', '/api/state', { data: { user: { name: 'Old' }, secret: 'old-data' }, version: 0 }, a.cookie);
  assert.strictEqual((await call('DELETE', '/api/account', { password: 'password123' }, a.cookie)).status, 200);
  const b = await call('POST', '/api/signup', { name: 'New', email: 'new@test.dev', password: 'password123' });
  assert.strictEqual((await call('GET', '/api/me', null, a.cookie)).status, 401); // old session stays dead
  const st = await call('GET', '/api/state', null, b.cookie);
  assert.deepStrictEqual(st.body, { data: null, version: 0 }); // no inherited data
});
