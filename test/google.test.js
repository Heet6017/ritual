// Run: node --test test/   (Google is faked: no network)
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ritual-g-'));
let server, base, nextToken;
const idToken = (claims) => `x.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;
const claims = (over = {}) => ({ iss: 'https://accounts.google.com', aud: 'cid', sub: 'g-123', email: 'Gee@Test.dev', email_verified: true, name: 'Gee', exp: Date.now() / 1000 + 600, ...over });

before(async () => {
  Object.assign(process.env, { GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'secret', PUBLIC_URL: 'https://ritual.test' });
  const { createApp } = require('../server/server.js');
  server = createApp({ dbFile: path.join(dir, 'g.db'), googleFetch: async () => ({ ok: true, json: async () => ({ id_token: nextToken }) }) });
  await new Promise((r) => server.listen(0, r));
  base = `http://localhost:${server.address().port}`;
});
after(() => {
  server.close(); server.closeAllConnections();
  for (const k of ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'PUBLIC_URL']) delete process.env[k];
});

async function signIn(tokenClaims, { tamperState = false } = {}) {
  const start = await fetch(base + '/api/auth/google', { redirect: 'manual' });
  const loc = new URL(start.headers.get('location'));
  const gstate = start.headers.get('set-cookie').split(';')[0];
  nextToken = idToken(tokenClaims);
  const state = tamperState ? 'forged' : loc.searchParams.get('state');
  const cb = await fetch(`${base}/api/auth/google/callback?code=abc&state=${state}`, { redirect: 'manual', headers: { Cookie: gstate } });
  const rsid = cb.headers.getSetCookie().map((c) => c.split(';')[0]).find((c) => c.startsWith('rsid=') && c.length > 6);
  return { start: loc, location: cb.headers.get('location'), rsid };
}

test('Google sign-in creates a passwordless account and a session', async () => {
  assert.deepStrictEqual(await (await fetch(base + '/api/auth/config')).json(), { google: true });
  const r = await signIn(claims());
  assert.strictEqual(r.start.origin, 'https://accounts.google.com');
  assert.strictEqual(r.start.searchParams.get('redirect_uri'), 'https://ritual.test/api/auth/google/callback');
  assert.strictEqual(r.location, '/app.html#/today');
  const me = await (await fetch(base + '/api/me', { headers: { Cookie: r.rsid } })).json();
  assert.deepStrictEqual(me.user, { name: 'Gee', email: 'gee@test.dev', hasPassword: false });
  // Password login cannot open a Google-only account.
  const pw = await fetch(base + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"email":"gee@test.dev","password":"anything1"}' });
  assert.strictEqual(pw.status, 401);
  // Deleting it needs the typed confirmation instead of a password.
  const del = (body) => fetch(base + '/api/account', { method: 'DELETE', headers: { 'Content-Type': 'application/json', Cookie: r.rsid }, body: JSON.stringify(body) });
  assert.strictEqual((await del({})).status, 401);
  assert.strictEqual((await del({ confirm: 'DELETE' })).status, 200);
});

test('forged state, unverified email, wrong audience and expired tokens are refused', async () => {
  const cases = [[claims(), { tamperState: true }], [claims({ email_verified: false }), {}], [claims({ aud: 'other' }), {}], [claims({ exp: 1 }), {}]];
  for (const [c, opt] of cases) {
    const r = await signIn(c, opt);
    assert.strictEqual(r.location, '/app.html?login=google-failed');
    assert.strictEqual(r.rsid, undefined);
  }
});

test('a password account pre-registered with the same email loses its password and sessions when Google links', async () => {
  const json = { 'Content-Type': 'application/json' };
  const att = await fetch(base + '/api/signup', { method: 'POST', headers: json, body: '{"name":"Attacker","email":"victim@test.dev","password":"attacker-pass"}' });
  const attackerCookie = att.headers.get('set-cookie').split(';')[0];
  const r = await signIn(claims({ sub: 'g-victim', email: 'victim@test.dev', name: 'Victim' }));
  assert.ok(r.rsid);
  assert.strictEqual((await fetch(base + '/api/me', { headers: { Cookie: attackerCookie } })).status, 401); // attacker logged out
  const pw = await fetch(base + '/api/login', { method: 'POST', headers: json, body: '{"email":"victim@test.dev","password":"attacker-pass"}' });
  assert.strictEqual(pw.status, 401); // attacker's password no longer works
  const me = await (await fetch(base + '/api/me', { headers: { Cookie: r.rsid } })).json();
  assert.strictEqual(me.user.hasPassword, false);
});

test('only real push services are accepted as endpoints', () => {
  const { isPushService } = require('../server/push.js');
  for (const ok of ['https://fcm.googleapis.com/fcm/send/x', 'https://updates.push.services.mozilla.com/wpush/v2/x', 'https://web.push.apple.com/x', 'https://wns2-par02p.notify.windows.com/w/?token=x']) assert.ok(isPushService(ok), ok);
  for (const bad of ['http://fcm.googleapis.com/x', 'https://127.0.0.1/x', 'https://evil.com/fcm.googleapis.com', 'https://fcm.googleapis.com.evil.com/x', 'https://push.apple.com.evil/x', 'https://fcm.googleapis.com:8443/x', 'https://a@fcm.googleapis.com/x', 'not a url']) assert.ok(!isPushService(bad), bad);
});

test('push subscribe validates input', async () => {
  const s = await fetch(base + '/api/signup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"name":"P","email":"p@test.dev","password":"password123"}' });
  const c = s.headers.get('set-cookie').split(';')[0];
  const sub = (body) => fetch(base + '/api/push/subscribe', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: c }, body: JSON.stringify(body) }).then((r) => r.status);
  const good = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: 'k', auth: 'a' } };
  assert.strictEqual(await sub({ subscription: good, tz: 'Asia/Kolkata' }), 200);
  assert.strictEqual(await sub({ subscription: { ...good, endpoint: 'http://evil' }, tz: 'Asia/Kolkata' }), 400);
  assert.strictEqual(await sub({ subscription: good, tz: 'Mars/Base' }), 400);
  assert.ok((await (await fetch(base + '/api/push/key')).json()).key.length > 60);
});
