'use strict';
/* Reminder notifications (Web Push). Every 20 s the server checks each subscribed device's local time
   and sends what is due: routine reminders, the gym-day note, a streak warning and the evening check-in. */
const webpush = require('web-push');

const DOW = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const isRest = (g) => !g || !g.exercises?.length || /rest/i.test(g.title || '');
const isGymTask = (t) => /\b(gym|work ?outs?|exercis\w*|training|lifting|weights|strength)\b/i.test(t.name || '');
const DEFAULTS = { routine: true, gym: true, evening: true, streak: true };

// The device's local date, time and weekday (Monday = 0) for a time zone such as "Asia/Kolkata".
function localParts(date, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short',
  }).formatToParts(date).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour}:${p.minute}`, dow: DOW.indexOf(p.weekday) };
}

// Which notifications are due for one user at one local minute. Pure, so it is easy to test.
function due(state, L) {
  if (!state?.user) return [];
  const on = { ...DEFAULTS, ...(state.user.notify || {}) };
  const tasks = Array.isArray(state.tasks) ? state.tasks : [];
  const d = state.days?.[L.day] || {}, proofs = d.proofs || {}, done = d.done || {};
  const g = state.gym?.[L.dow];
  const gymDone = isRest(g) || g.exercises.every((e) => done[e.id]);
  const taskDone = (t) => (isGymTask(t) ? gymDone : !!proofs[t.id]);
  const out = [];
  if (on.routine) {
    for (const t of tasks) {
      if (t.time !== L.hm || taskDone(t)) continue;
      out.push({ type: 'task', id: t.id, tag: `task-${t.id}`, title: String(t.name).slice(0, 60),
        body: isGymTask(t) ? `Time for ${g?.title || 'your workout'}. Tick your exercises off in the Gym tab.` : 'Do it, then add a photo as proof to tick it off.',
        url: isGymTask(t) ? '/app.html#/gym' : '/app.html#/routine' });
    }
  }
  if (on.gym && L.hm === '07:00' && !isRest(g)) {
    out.push({ type: 'gym', id: '', tag: 'gym', title: `${g.title} today`, body: `${g.exercises.length} exercise${g.exercises.length === 1 ? '' : 's'} planned. You've got this.`, url: '/app.html#/gym' });
  }
  if (on.streak && L.hm === '20:00' && tasks.length && !tasks.some(taskDone)) {
    out.push({ type: 'streak', id: '', tag: 'streak', title: 'Keep your streak alive', body: 'Nothing checked off yet today. One task is enough to keep showing up.', url: '/app.html#/routine' });
  }
  if (on.evening && L.hm === '21:00') {
    out.push({ type: 'evening', id: '', tag: 'evening', title: 'Evening check-in', body: "Log today's food and steps. Your daily briefing is ready.", url: '/app.html#/report' });
  }
  return out;
}

// The server POSTs to subscription endpoints, so only real browser push services are accepted (no SSRF to
// internal or arbitrary hosts). Chrome/Edge/Android use FCM, Firefox Mozilla, Safari Apple, legacy Edge Windows.
const PUSH_HOSTS = ['fcm.googleapis.com', '.push.services.mozilla.com', '.push.apple.com', '.notify.windows.com'];
function isPushService(endpoint) {
  let u;
  try { u = new URL(endpoint); } catch { return false; }
  if (u.protocol !== 'https:' || u.port || u.username || u.password) return false;
  const h = u.hostname.toLowerCase();
  return PUSH_HOSTS.some((p) => (p.startsWith('.') ? h.endsWith(p) && h.length > p.length : h === p));
}

const validTz = (tz) => { try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch { return false; } };

function createPush({ db, getState, contact, send = (sub, payload) => webpush.sendNotification(sub, payload, { TTL: 3600 }) }) {
  let publicKey = '';
  const ready = (async () => {
    await db.exec(`
      CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, user_id INTEGER NOT NULL, sub TEXT NOT NULL, tz TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS push_log (endpoint TEXT NOT NULL, k TEXT NOT NULL, PRIMARY KEY (endpoint, k));
    `);
    // Keys are made once and stored, so subscriptions keep working across restarts and deploys.
    await db.prepare('INSERT OR IGNORE INTO kv (k, v) VALUES (?, ?)').run('vapid', JSON.stringify(webpush.generateVAPIDKeys()));
    const vapid = JSON.parse((await db.prepare("SELECT v FROM kv WHERE k = 'vapid'").get()).v);
    webpush.setVapidDetails(contact, vapid.publicKey, vapid.privateKey);
    publicKey = vapid.publicKey;
  })();

  const q = {
    upsert: db.prepare(`INSERT INTO push_subs (endpoint, user_id, sub, tz, created_at) SELECT ?, id, ?, ?, ? FROM users WHERE id = ?
      ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, sub = excluded.sub, tz = excluded.tz`),
    remove: db.prepare('DELETE FROM push_subs WHERE endpoint = ? AND user_id = ?'),
    drop: db.prepare('DELETE FROM push_subs WHERE endpoint = ?'),
    all: db.prepare('SELECT endpoint, user_id, sub, tz FROM push_subs'),
    mark: db.prepare('INSERT OR IGNORE INTO push_log (endpoint, k) VALUES (?, ?)'),
    prune: db.prepare('DELETE FROM push_log WHERE k < ?'),
  };

  async function subscribe(userId, sub, tz) {
    const ok = sub && typeof sub.endpoint === 'string' && sub.endpoint.length < 1000 && isPushService(sub.endpoint)
      && typeof sub.keys?.p256dh === 'string' && typeof sub.keys?.auth === 'string';
    if (!ok) return 'Invalid subscription';
    if (typeof tz !== 'string' || tz.length > 64 || !validTz(tz)) return 'Invalid time zone';
    await ready;
    await q.upsert.run(sub.endpoint, JSON.stringify({ endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } }), tz, Date.now(), userId);
    return null;
  }

  async function tick(now = new Date()) {
    await ready;
    let sent = 0;
    for (const s of await q.all.all()) {
      const L = localParts(now, s.tz);
      for (const n of due(await getState(s.user_id), L)) {
        if ((await q.mark.run(s.endpoint, `${L.day}|${n.type}|${n.id}`)).changes === 0) continue; // already sent this one
        try { await send(JSON.parse(s.sub), JSON.stringify({ title: n.title, body: n.body, url: n.url, tag: n.tag })); sent++; }
        catch (e) { if (e.statusCode === 404 || e.statusCode === 410) await q.drop.run(s.endpoint); else console.error('push:', e.statusCode || e.message); }
      }
    }
    await q.prune.run(localParts(new Date(now.getTime() - 3 * 864e5), 'UTC').day);
    return sent;
  }

  return {
    ready, subscribe, tick,
    get publicKey() { return publicKey; },
    unsubscribe: async (userId, endpoint) => { await ready; return q.remove.run(String(endpoint || ''), userId); },
  };
}

module.exports = { createPush, due, localParts, isPushService };
