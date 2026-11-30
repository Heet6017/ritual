/* RITUAL app. Vanilla JS. State syncs to the RITUAL server (/api/state) for the signed-in user. */
(function () {
  'use strict';

  const $ = (s, r = document) => r.querySelector(s);
  const KEY = 'ritual.v1';
  const MEALS = ['breakfast', 'lunch', 'dinner', 'snacks'];
  const MEAL_LABEL = { breakfast: 'Breakfast', lunch: 'Lunch', dinner: 'Dinner', snacks: 'Snacks' };
  const WEEK = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
  const FEELINGS = ['Strong', 'Good', 'Okay', 'Tired', 'Drained'];
  const GOALS = {
    lose: ['Lose body fat', 'A daily calorie target that gets you to your number.'],
    build: ['Build muscle', 'A small surplus to support training.'],
    maintain: ['Maintain weight', 'Stay where you are, with steady habits.'],
  };

  let S = null;            // the signed-in user's whole state, synced to /api/state
  let me = null;           // { name, email } from the server session
  let version = 0;         // server version of S, for conflict detection
  let unsynced = null;     // edits made when the session expired, kept until the same user signs in again
  let authMode = localStorage.getItem('ritual.returning') ? 'login' : 'signup';
  let draft = null;        // onboarding state
  let obStep = 0;
  const OB_STEPS = 6;      // account, about you, goal, daily routine, gym week, plan
  let fileFor = null;      // what the hidden file input is picking for
  let lastRoute = null;
  let reportDay = 'today';
  const checking = new Set(); // task ids whose proof photo is being verified right now

  const view = $('#view'), auth = $('#auth'), shell = $('#shell'), sheet = $('#sheet'), fileInput = $('#file');

  /* ---------- sync with the server ---------- */
  async function api(method, url, body) {
    const r = await fetch(url, { method, credentials: 'same-origin', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  }

  let dirty = false, saving = null, saveTimer = null;
  // Edits save in the background shortly after each change.
  function save() { dirty = true; clearTimeout(saveTimer); saveTimer = setTimeout(flush, 400); return true; }
  async function flush() {
    if (saving) await saving;
    if (!S || !dirty) return;
    dirty = false; clearTimeout(saveTimer);
    saving = push().finally(() => (saving = null));
    return saving;
  }
  async function push() {
    let r;
    try { r = await api('PUT', '/api/state', { data: S, version }); }
    catch { dirty = true; saveTimer = setTimeout(flush, 15000); toast('Offline. Your changes will sync when you reconnect.', 'warning'); return; }
    if (r.status === 200) { version = r.body.version; return; }
    if (r.status === 409) { S = merge(r.body.data, S); version = r.body.version; render(); return push(); } // another device saved first
    if (r.status === 401) {
      unsynced = { email: me?.email, data: S };
      S = null; me = null; authMode = 'login'; render();
      toast('Your session ended. Sign in again and your changes will be saved.', 'warning'); return;
    }
    if (r.status === 413) { toast('Too much data to sync. Remove old proof photos in Profile.', 'error'); return; }
    dirty = true; saveTimer = setTimeout(flush, 15000); toast(r.body.error || 'Could not save. Retrying soon.', 'error');
  }
  // shortcut: per-day merge where this device wins for a day both devices edited; field-level merge needs change tracking
  function merge(server, local) {
    if (!server) return local;
    const byDate = new Map([...server.weights, ...local.weights].map((w) => [w.d, w]));
    return { ...local, days: { ...server.days, ...local.days }, weights: [...byDate.values()].sort((a, b) => a.d.localeCompare(b.d)) };
  }
  window.addEventListener('online', flush);
  document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && flush());
  window.addEventListener('beforeunload', (e) => { if (dirty || saving) e.preventDefault(); }); // warn before losing unsynced edits

  async function loadState() {
    const r = await api('GET', '/api/state');
    if (r.status !== 200) throw new Error(r.body.error || 'Could not load your data.');
    version = r.body.version;
    let data = r.body.data, legacy = null;
    if (unsynced && unsynced.email === me.email) { data = merge(data, unsynced.data); dirty = true; }
    else if (!data && (legacy = readLegacy())) { data = legacy; dirty = true; }
    unsynced = null;
    S = data;
    if (!S) { draft = { ...blankDraft(), name: me.name, email: me.email }; obStep = 1; return; } // account exists, profile not finished
    S.user.email = me.email;
    if (dirty) {
      await flush();
      if (legacy && !dirty) { localStorage.removeItem(KEY); toast('Imported the data saved on this device.', 'success'); }
    }
  }
  // Data from the device-only version of RITUAL, moved into the account on first sign-in.
  function readLegacy() {
    try {
      const d = JSON.parse(localStorage.getItem(KEY));
      if (!d?.user) return null;
      delete d.user.salt; delete d.user.hash; delete d.session;
      return d;
    } catch { return null; }
  }

  /* ---------- helpers ---------- */
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const uid = () => Math.random().toString(36).slice(2, 10);
  const today = () => Calc.dayKey(new Date());
  const fmt = (n) => Math.round(n || 0).toLocaleString();
  const dow = (k) => (new Date(k + 'T12:00:00').getDay() + 6) % 7;
  const daysSince = (k) => Math.floor((new Date(today() + 'T12:00:00') - new Date(k + 'T12:00:00')) / 864e5);
  const longDate = (k) => new Date(k + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
  const shortDate = (k) => new Date(k + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  const time12 = (t) => { if (!t) return ''; const [h, m] = t.split(':').map(Number); return `${(h % 12) || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`; };
  const isRest = (g) => !g.exercises.length || /rest/i.test(g.title);
  // Routine tasks about training don't take a photo: they are done when today's Gym session is done (a rest day counts).
  const isGymTask = (t) => /\b(gym|work ?outs?|exercis\w*|training|lifting|weights|strength)\b/i.test(t.name);
  function gymDone(k) {
    const g = S.gym[dow(k)];
    if (isRest(g)) return true;
    const d = peek(k);
    return g.exercises.every((e) => d.done[e.id]);
  }
  const taskDone = (t, k) => (isGymTask(t) ? gymDone(k) : !!peek(k).proofs[t.id]);

  function blankDay() { return { food: { breakfast: [], lunch: [], dinner: [], snacks: [] }, steps: 0, proofs: {}, done: {}, feedback: null }; }
  function day(k = today()) { return (S.days[k] ??= blankDay()); }
  function peek(k) { return S.days[k] || blankDay(); }

  function currentWeight() { return S.weights.length ? S.weights[S.weights.length - 1].kg : S.user.weight; }
  function plan() {
    const u = S.user;
    // Activity follows the user's own gym plan, so a 6-day split burns (and eats) more than a 3-day one.
    const p = { sex: u.sex, age: u.age, heightCm: u.height, weightKg: currentWeight(), goal: u.goal, activity: Calc.activityFor(S.gym.filter((g) => !isRest(g)).length) };
    const weeksLeft = () => Math.max(1, u.weeks - Math.floor(daysSince(u.goalSetAt) / 7));
    if (u.goal === 'lose') { p.lossKg = Math.max(0, u.lossKg - (u.startWeight - currentWeight())); p.weeks = weeksLeft(); }
    if (u.goal === 'build' && u.gainKg) { p.gainKg = Math.max(0, u.gainKg - (currentWeight() - u.startWeight)); p.weeks = weeksLeft(); }
    return Calc.plan(p);
  }

  function stats(k = today()) {
    const d = peek(k);
    const meals = {};
    MEALS.forEach((m) => (meals[m] = (d.food[m] || []).reduce((a, f) => a + f.kcal, 0)));
    const kcal = MEALS.reduce((a, m) => a + meals[m], 0);
    const p = plan();
    const g = S.gym[dow(k)];
    const rest = isRest(g);
    const exTotal = g.exercises.length, exDone = g.exercises.filter((e) => d.done[e.id]).length;
    const tasksTotal = S.tasks.length, tasksDone = S.tasks.filter((t) => taskDone(t, k)).length;
    const weighed = S.weights.some((w) => w.d === k);
    const steps = d.steps || 0;
    const score = Calc.dayScore({ kcal, target: p.target, steps, stepGoal: S.user.stepGoal, exDone, exTotal, rest, tasksDone, tasksTotal, weighed });
    return { k, d, meals, kcal, p, g, rest, exTotal, exDone, tasksTotal, tasksDone, weighed, steps, score };
  }

  function streaks() {
    const t = today(), keys = Object.keys(S.days);
    // Gym-linked tasks walk back day by day (rest days have no saved entry), stopping at the account's first day.
    const gymStreak = () => {
      let k = gymDone(t) ? t : Calc.addDays(t, -1), n = 0;
      while (k >= S.user.createdAt && gymDone(k)) { n++; k = Calc.addDays(k, -1); }
      return n;
    };
    const per = S.tasks.map((task) => ({ task, n: isGymTask(task) ? gymStreak() : Calc.streak(new Set(keys.filter((k) => S.days[k].proofs[task.id])), t) }));
    const showUp = Calc.streak(new Set(keys.filter((k) => S.tasks.some((task) => taskDone(task, k) && (!isGymTask(task) || !isRest(S.gym[dow(k)]))))), t);
    const avg = per.length ? Math.round((per.reduce((a, x) => a + x.n, 0) / per.length) * 10) / 10 : 0;
    return { per, showUp, avg };
  }

  function weightChange(k) {
    const i = S.weights.findIndex((w) => w.d === k);
    if (i < 1) return null;
    return Math.round((S.weights[i].kg - S.weights[i - 1].kg) * 10) / 10;
  }

  function bmiInfo(kg = currentWeight()) {
    const b = Calc.bmi(kg, S.user.height);
    return { b, cat: Calc.bmiCategory(b), first: S.weights.length ? Calc.bmi(S.weights[0].kg, S.user.height) : b };
  }
  const catChip = (cat) => `<span class="chip ${cat === 'Healthy' ? 'success' : 'error'}">${cat}</span>`;
  // Calories within 10% of target read as OK (green), more than 10% over as an alert (red).
  const kcalCls = (st) => (st.kcal > st.p.target * 1.1 ? 'over' : st.kcal >= st.p.target * 0.9 ? 'ok' : '');

  function toast(msg, kind = 'success') {
    const t = $('#toast');
    t.innerHTML = TOAST_ICON[kind] || TOAST_ICON.info;
    t.append(msg);
    t.className = `toast ${kind}`;
    t.classList.add('show');
    clearTimeout(toast.t);
    toast.t = setTimeout(() => t.classList.remove('show'), 2600);
  }

  const TOAST_ICON = {
    success: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9.5"/><path d="M7.8 12.4l2.8 2.8 5.6-6"/></svg>',
    error: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9.5"/><path d="M12 7.5v5.5M12 16.6v.1"/></svg>',
    info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9.5"/><path d="M12 11v5.5M12 7.4v.1"/></svg>',
  };
  TOAST_ICON.warning = TOAST_ICON.error;

  function shake(el) { el.setAttribute?.('aria-invalid', 'true'); el.classList.remove('shake'); void el.offsetWidth; el.classList.add('shake'); el.focus?.(); return false; }
  function pop(el) { if (!el) return; el.classList.remove('pop'); void el.offsetWidth; el.classList.add('pop'); }

  function avatar(cls = '') {
    const u = S?.user || draft || {};
    const inner = u.pfp ? `<img src="${imgSrc(u.pfp)}" alt="">` : esc((u.name || '?').trim().charAt(0).toUpperCase());
    return { cls: `avatar ${cls}`, inner };
  }

  // Image URLs come back from the server, so only our own canvas data URLs are rendered.
  const imgSrc = (s) => (/^data:image\/(?:jpeg|png|webp);base64,[\w+/=]+$/.test(s || '') ? s : '');
  /* ---------- Google Sign-In button (shown only when the server has it set up) ---------- */
  let googleOn = false;
  // Google's own four-colour mark, as its branding rules require for sign-in buttons.
  const GOOGLE_G = '<svg viewBox="0 0 48 48" width="20" height="20" aria-hidden="true"><path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z"/><path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-7.9l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z"/></svg>';
  const googleButton = (label, style = '') => (googleOn ? `<div class="or"><span>or</span></div><a class="btn block google-btn" href="/api/auth/google" style="${style}">${GOOGLE_G}${label}</a>` : '');

  /* ---------- Notifications (Web Push) ---------- */
  const NOTIFY = [
    ['routine', 'Routine reminders', "At each task's time"],
    ['gym', 'Gym day', "7 AM: today's workout"],
    ['streak', 'Streak at risk', '8 PM, only if nothing is done yet'],
    ['evening', 'Evening check-in', '9 PM: log food and steps'],
  ];
  const b64ToBytes = (b64) => Uint8Array.from(atob((b64 + '='.repeat((4 - (b64.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  async function pushStatus() {
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return 'unsupported';
    if (Notification.permission === 'denied') return 'blocked';
    const reg = await navigator.serviceWorker.ready;
    return (await reg.pushManager.getSubscription()) ? 'on' : 'off';
  }
  async function enablePush() {
    if ((await Notification.requestPermission()) !== 'granted') throw new Error('Notifications are blocked. Allow them in your browser settings.');
    const reg = await navigator.serviceWorker.ready;
    const key = await api('GET', '/api/push/key');
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(key.body.key) });
    const r = await api('POST', '/api/push/subscribe', { subscription: sub.toJSON(), tz: Intl.DateTimeFormat().resolvedOptions().timeZone });
    if (r.status !== 200) throw new Error(r.body.error || 'Could not turn reminders on.');
  }
  async function disablePush() {
    const sub = await (await navigator.serviceWorker.ready).pushManager.getSubscription();
    if (!sub) return;
    await api('POST', '/api/push/unsubscribe', { endpoint: sub.endpoint }).catch(() => {});
    await sub.unsubscribe();
  }
  async function refreshPush() {
    const box = view.querySelector('#push-box');
    if (!box) return;
    const st = await pushStatus().catch(() => 'unsupported');
    box.innerHTML = {
      unsupported: '<span class="grow muted">This browser cannot show notifications. Use Chrome, or install the RITUAL app.</span>',
      blocked: '<span class="grow">Notifications are blocked<br><span class="muted small">Allow them for this site in your browser settings, then come back.</span></span>',
      off: '<span class="grow">Reminders are off on this device</span><button class="btn sm" data-act="push-on">Turn on</button>',
      on: '<span class="grow">Reminders are on for this device</span><button class="btn sm plain" data-act="push-off">Turn off</button>',
    }[st];
  }

  // Nothing is pre-filled: every routine task and every gym day comes from the user.
  const blankDraft = () => ({
    name: '', email: '', pw: '', pfp: '', sex: 'female', age: '', height: '', weight: '', goal: 'lose', goalKg: '', weeks: '',
    tasks: [0, 1, 2].map(() => ({ name: '', time: '' })),
    gym: [0, 1, 2, 3, 4, 5].map(() => ({ title: '', ex: '' })),
  });

  // Capture date from a JPEG's EXIF (DateTimeOriginal) as YYYY-MM-DD, or null (PNG screenshots have none).
  async function takenDate(file) {
    try {
      const v = new DataView(await file.slice(0, 256 * 1024).arrayBuffer());
      if (v.getUint16(0) !== 0xffd8) return null;
      for (let o = 2; o + 10 < v.byteLength;) {
        const marker = v.getUint16(o), len = v.getUint16(o + 2);
        if ((marker & 0xff00) !== 0xff00) return null;
        if (marker === 0xffe1 && v.getUint32(o + 4) === 0x45786966) { // APP1 "Exif"
          const t = o + 10, le = v.getUint16(t) === 0x4949;
          const u16 = (p) => v.getUint16(t + p, le), u32 = (p) => v.getUint32(t + p, le);
          const find = (ifd, tag) => { for (let i = 0, n = u16(ifd); i < n; i++) { const e = ifd + 2 + i * 12; if (u16(e) === tag) return e; } return -1; };
          const exif = find(u32(4), 0x8769); if (exif < 0) return null;
          const e = find(u32(exif + 8), 0x9003); if (e < 0) return null;
          let s = ''; const at = u32(e + 8);
          for (let i = 0; i < 10; i++) s += String.fromCharCode(v.getUint8(t + at + i));
          return /^\d{4}:\d{2}:\d{2}$/.test(s) ? s.replace(/:/g, '-') : null;
        }
        o += 2 + len;
      }
    } catch { /* unreadable metadata: fall back to the file date */ }
    return null;
  }

  function compress(file, max = 640, q = 0.72) {
    return new Promise((res, rej) => {
      if (!file.type.startsWith('image/')) return rej(new Error('Please choose an image.'));
      const img = new Image(), url = URL.createObjectURL(file);
      img.onload = () => {
        const s = Math.min(1, max / Math.max(img.width, img.height));
        const c = document.createElement('canvas');
        c.width = Math.round(img.width * s); c.height = Math.round(img.height * s);
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(url);
        res(c.toDataURL('image/jpeg', q));
      };
      img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('That image could not be read.')); };
      img.src = url;
    });
  }

  function download(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  /* ---------- the user's own setup, from onboarding ---------- */
  const exLines = (text) => String(text || '').split('\n').map((s) => s.trim()).filter(Boolean);
  function tasksFromDraft() {
    return draft.tasks.filter((t) => t.name.trim()).sort((a, b) => a.time.localeCompare(b.time))
      .map((t) => ({ id: uid(), name: t.name.trim().slice(0, 80), time: t.time, desc: '' }));
  }
  function gymFromDraft() { // Monday to Saturday from the user, Sunday always rest
    return draft.gym.map((g) => ({ title: g.title.trim().slice(0, 60), exercises: exLines(g.ex).map((name) => ({ id: uid(), name: name.slice(0, 80) })) }))
      .concat({ title: 'Rest', exercises: [] });
  }

  /* ---------- icons ---------- */
  const I = {
    today: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="8.5"/><path d="M12 3.5a8.5 8.5 0 0 1 8.5 8.5"/><path d="M12 8v4l2.5 2"/></svg>',
    food: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M7 3v8M5 3v5a2 2 0 0 0 4 0V3M7 11v10M17 21V3c-2 1-3.5 3.5-3.5 7v3H17"/></svg>',
    routine: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6.5l1.5 1.5L8 5.5M4 13l1.5 1.5L8 12M11 7h9M11 13.5h9M11 19.5h9M5 19.5h1"/></svg>',
    gym: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M3 9.5v5M6 7v10M18 7v10M21 9.5v5M6 12h12"/></svg>',
    report: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3h8l4 4v14H6z"/><path d="M9 17v-3M12 17v-6M15 17v-4"/></svg>',
  };
  const NAV = [['today', 'Today'], ['food', 'Food'], ['routine', 'Routine'], ['gym', 'Gym'], ['report', 'Briefing']];
  const checkSvg = '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';

  /* ---------- routing ---------- */
  const ROUTES = { today: vToday, food: vFood, routine: vRoutine, gym: vGym, report: vReport, profile: vProfile };
  const routeName = () => { const r = location.hash.replace(/^#\/?/, ''); return ROUTES[r] ? r : 'today'; };

  function render(flash) {
    if (!S) return renderAuth();
    auth.hidden = true; shell.hidden = false;
    const r = routeName(), fresh = r !== lastRoute;
    navInit();
    view.innerHTML = ROUTES[r]();
    navUpdate(r);
    window.RitualTheme?.paint();
    const root = view.firstElementChild;
    if (fresh) {
      root.classList.add('stagger');
      [...root.children].forEach((c, i) => c.style.setProperty('--i', Math.min(i, 8)));
      requestAnimationFrame(() => requestAnimationFrame(settle));
      countUp();
      view.focus({ preventScroll: true });
      window.scrollTo(0, 0);
      lastRoute = r;
    } else settle();
    if (r === 'report') refreshCard();
    if (r === 'profile') refreshPush();
    if (flash) {
      const el = view.querySelector(flash);
      pop(el);
      // replay the tick being drawn (secondary action alongside the squash)
      if (el?.classList.contains('on')) { el.classList.remove('on'); requestAnimationFrame(() => requestAnimationFrame(() => el.classList.add('on'))); }
    }
  }
  function navInit() {
    document.querySelectorAll('[data-nav]').forEach((n) => {
      if (n.dataset.built) return;
      n.dataset.built = '1'; n.classList.add('nav');
      n.innerHTML = '<span class="nav-pill" aria-hidden="true"></span>' + NAV.map(([k, label]) => `<a class="tab" href="#/${k}" data-route="${k}">${I[k]}<span>${label}</span></a>`).join('');
    });
  }
  // The highlight slides to the active tab on a spring, instead of jumping.
  function navUpdate(r) {
    document.querySelectorAll('[data-nav]').forEach((n) => {
      let active = null;
      n.querySelectorAll('.tab').forEach((t) => { const on = t.dataset.route === r; on ? t.setAttribute('aria-current', 'page') : t.removeAttribute('aria-current'); if (on) active = t; });
      const pill = n.querySelector('.nav-pill');
      pill.style.opacity = active ? '1' : '0';
      if (!active || !n.offsetParent) return;
      pill.style.width = active.offsetWidth + 'px'; pill.style.height = active.offsetHeight + 'px';
      pill.style.transform = `translate(${active.offsetLeft}px, ${active.offsetTop}px)`;
    });
  }
  window.addEventListener('resize', () => S && navUpdate(routeName()));

  const fmtN = (v, dec) => v.toLocaleString(undefined, { minimumFractionDigits: dec, maximumFractionDigits: dec });
  const cnt = (n, dec = 0) => `<span data-count="${n}" data-dec="${dec}">${fmtN(n, dec)}</span>`;
  // Key numbers tick up from zero when a screen opens (slow out, so they settle gently).
  function countUp() {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    view.querySelectorAll('[data-count]').forEach((el) => {
      const to = +el.dataset.count, dec = +el.dataset.dec || 0, t0 = performance.now(), D = 950;
      const step = (t) => { const p = Math.min(1, (t - t0) / D); el.textContent = fmtN(to * (1 - Math.pow(1 - p, 3)), dec); if (p < 1) requestAnimationFrame(step); };
      requestAnimationFrame(step);
    });
  }

  const themeBtn = '<button class="icon-btn" data-theme-toggle aria-label="Switch theme"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="8.5"/><path d="M12 3.5a8.5 8.5 0 0 0 0 17z" fill="currentColor"/></svg></button>';

  // Animated values start at zero in markup, then move to their real value (arc, bars, BMI marker).
  function settle() {
    view.querySelectorAll('[data-dash]').forEach((e) => (e.style.strokeDashoffset = e.dataset.dash));
    view.querySelectorAll('[data-w]').forEach((e) => (e.style.width = e.dataset.w));
    view.querySelectorAll('[data-left]').forEach((e) => (e.style.left = e.dataset.left));
  }
  const bar = (frac, cls = '') => `<div class="bar"><i class="${cls}" style="width:0" data-w="${Math.round(Math.min(1, Math.max(0, frac)) * 100)}%"></i></div>`;

  /* ---------- Today ---------- */
  function vToday() {
    const st = stats(), sk = streaks(), u = S.user, bi = bmiInfo();
    const h = new Date().getHours();
    const greet = h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
    const C = 2 * Math.PI * 58;
    const remaining = st.p.target - st.kcal;
    const av = avatar();
    const pos = (b) => ((Math.min(36, Math.max(14, b)) - 14) / 22) * 100;
    const firstW = S.weights[0]?.kg ?? u.weight;
    const dW = Math.round((currentWeight() - firstW) * 10) / 10;
    const workoutLine = st.rest ? 'Rest day' : `${st.exDone} of ${st.exTotal} done`;
    return `<div>
      <div class="topbar"><div><p class="date">${esc(longDate(st.k))}</p><h1>${greet}, ${esc(u.name.split(' ')[0])}</h1></div>
        <div class="actions">${themeBtn}<a class="${av.cls}" href="#/profile" aria-label="Profile">${av.inner}</a></div></div>

      <section class="group hero" aria-label="Today's progress">
        <div class="ring" id="ring"><svg viewBox="0 0 136 136" aria-hidden="true"><circle class="track" cx="68" cy="68" r="58" fill="none" stroke-width="13"/>
          <circle class="arc" cx="68" cy="68" r="58" fill="none" stroke-width="13" stroke-dasharray="${C}" style="stroke-dashoffset:${C}" data-dash="${C * (1 - st.score / 100)}"/></svg>
          <div class="label"><b>${cnt(st.score)}</b><span>day score</span></div></div>
        <div class="facts">
          <div><div class="fact"><span>Calories</span><b>${fmt(st.kcal)} / ${fmt(st.p.target)}</b></div>${bar(st.kcal / st.p.target, kcalCls(st))}</div>
          <div><div class="fact"><span>Steps</span><b>${fmt(st.steps)} / ${fmt(u.stepGoal)}</b></div>${bar(st.steps / u.stepGoal, st.steps >= u.stepGoal ? 'ok' : '')}</div>
          <div><div class="fact"><span>Routine</span><b>${st.tasksDone} / ${st.tasksTotal}</b></div>${bar(st.tasksTotal ? st.tasksDone / st.tasksTotal : 0, st.tasksTotal && st.tasksDone === st.tasksTotal ? 'ok' : '')}</div>
        </div>
      </section>
      <p class="consistency">${esc(consistencyLine(st))}</p>

      <section class="section" aria-labelledby="h-body"><header><h2 id="h-body">Body</h2><span class="muted small">Height ${u.height} cm</span></header>
        <div class="group pad">
          <div class="row" style="align-items:flex-end">
            <div><p class="muted small">BMI</p><p class="big">${cnt(bi.b, 1)}</p></div>
            <div><p class="muted small">Weight</p><p class="big">${cnt(currentWeight(), 1)}<span class="muted"> kg</span></p></div>
          </div>
          <p style="margin-top:10px">${catChip(bi.cat)} <span class="muted small">${S.weights.length > 1 ? `${dW > 0 ? '+' : ''}${dW} kg and BMI ${bi.first} to ${bi.b} since you started` : 'Log weight to track change over time'}</span></p>
          <div class="bmi-scale" role="img" aria-label="BMI ${bi.b}, ${bi.cat}. Healthy range 18.5 to 24.9.">
            <div class="zone" style="left:${pos(18.5)}%;width:${pos(25) - pos(18.5)}%"></div>
            <div class="marker" style="left:0" data-left="${pos(bi.b)}%"></div></div>
          <div class="bmi-ticks">${[14, 18.5, 25, 30, 36].map((t) => `<span style="left:${pos(t)}%">${t}</span>`).join('')}</div>
          <div style="margin-top:22px">${spark(S.weights)}</div>
          <form data-form="weight" class="row" style="margin-top:14px">
            <div><label for="w-in">Today's weight (kg)</label><input id="w-in" name="kg" inputmode="decimal" placeholder="${currentWeight()}" autocomplete="off"></div>
            <div style="flex:none;align-self:flex-end"><button class="btn">Log</button></div>
          </form>
        </div>
      </section>

      <section class="section" aria-labelledby="h-act"><header><h2 id="h-act">Activity</h2></header>
        <div class="group">
          <form data-form="steps" class="cell"><div class="grow"><label for="s-in" style="margin:0">Steps today</label></div>
            <input id="s-in" name="steps" inputmode="numeric" value="${st.steps || ''}" placeholder="0" style="width:120px;text-align:right" autocomplete="off">
            <button class="btn sm">Save</button></form>
          <a class="cell" href="#/gym" style="color:inherit"><span class="grow">Workout<br><span class="muted small">${esc(st.g.title)}</span></span><span class="val">${workoutLine}</span></a>
          <div class="cell"><span class="grow">Calories consumed</span><span class="val">${fmt(st.kcal)} kcal</span></div>
          <div class="cell"><span class="grow">Daily target</span><span class="val">${fmt(st.p.target)} kcal</span></div>
          <div class="cell"><span class="grow">${remaining >= 0 ? 'Remaining' : 'Over target'}</span><span class="val ${remaining >= 0 ? 't-success' : 't-error'}">${fmt(Math.abs(remaining))} kcal</span></div>
        </div>
      </section>

      <section class="section" aria-labelledby="h-rt"><header><h2 id="h-rt">Routine</h2><a href="#/routine">Open</a></header>
        <div class="group">
          <div class="cell"><span class="grow">Scheduled</span><span class="val">${st.tasksTotal}</span></div>
          <div class="cell"><span class="grow">Completed</span><span class="val">${st.tasksDone}</span></div>
          <div class="cell"><span class="grow">Pending</span><span class="val">${st.tasksTotal - st.tasksDone}</span></div>
          <div class="cell"><span class="grow">Current streak<br><span class="muted small">Days with at least one task done</span></span><span class="val">${sk.showUp} ${sk.showUp === 1 ? 'day' : 'days'}</span></div>
          <div class="cell"><span class="grow">Average routine streak</span><span class="val">${sk.avg} days</span></div>
        </div>
      </section>

      <section class="section" aria-labelledby="h-tips"><header><h2 id="h-tips">Pro tips</h2></header>
        <div class="group">${tips(st).map((t) => `<div class="tip"><b class="t-${t[2] || 'info'}">${esc(t[0])}</b><span class="muted">${esc(t[1])}</span></div>`).join('')}</div>
      </section>
    </div>`;
  }

  function consistencyLine(st) {
    if (!st.tasksTotal) return 'Add a few routine tasks to start a streak.';
    if (st.tasksDone === st.tasksTotal) return 'Every task done today. Well earned.';
    if (st.tasksDone > 0) return `${st.tasksDone} of ${st.tasksTotal} done. That still counts. Keep showing up.`;
    return 'Nothing checked off yet. One task is better than none.';
  }

  function spark(ws) {
    if (ws.length < 2) return '<p class="muted small">Log your weight on two different days to see the trend line.</p>';
    const v = ws.slice(-30).map((w) => w.kg);
    const min = Math.min(...v) - 0.5, max = Math.max(...v) + 0.5, W = 300, H = 90;
    const pts = v.map((y, i) => [(i / (v.length - 1)) * W, H - 6 - ((y - min) / (max - min)) * (H - 12)]);
    const line = 'M' + pts.map((p) => p.map((n) => n.toFixed(1)).join(' ')).join(' L');
    return `<svg class="spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Weight over the last ${v.length} entries, from ${v[0]} to ${v[v.length - 1]} kg">
      <path class="area" d="${line} L${W} ${H} L0 ${H}Z"/><path class="line" d="${line}" pathLength="1" vector-effect="non-scaling-stroke"/></svg>`;
  }

  function tips(st) {
    const u = S.user, out = [], bi = bmiInfo(), left = u.stepGoal - st.steps, h = new Date().getHours();
    if (u.goal === 'lose' && bi.b < 18.5) out.push(['Check your goal', 'Your BMI is already under 18.5. Consider switching to Maintain in Profile.', 'warning']);
    if (!st.kcal) out.push([h < 11 ? 'Start with breakfast' : 'Log what you have eaten', 'Logging as you go is more accurate than at night. Rough numbers are fine.']);
    else if (st.kcal > st.p.target * 1.1) out.push(['Over target today', `You are ${fmt(st.kcal - st.p.target)} kcal over. A 30 minute brisk walk burns roughly 150. Tomorrow is a fresh start.`, 'warning']);
    else if (st.p.target - st.kcal > 600 && h >= 19) out.push(['Eat enough', `${fmt(st.p.target - st.kcal)} kcal left. Under-eating hurts recovery and makes tomorrow harder.`, 'warning']);
    if (u.goal === 'build') out.push(['Protein first', `Aim for about ${Math.round(currentWeight() * 1.6)} g of protein today, spread across meals.`]);
    if (left > 0) out.push(['Steps', `${fmt(left)} to go. A 10 minute walk is roughly 1,000 steps.`]);
    if (!st.rest && st.exDone < st.exTotal) out.push(['Workout', `${st.g.title} is on today. Even half the session keeps the habit alive.`]);
    if (st.tasksTotal && !st.tasksDone) out.push(['Routine', 'Start with the easiest task. 1 of 5 beats 0 of 5.']);
    if (!S.weights.some((w) => daysSince(w.d) < 7)) out.push(['Weigh in', 'Log your weight at least once a week, same time of day, for a fair trend.']);
    if (!out.length) out.push(['On track', 'Calories, steps and routine are all in range. Keep the same rhythm tomorrow.', 'success']);
    return out.slice(0, 3); // Hick's law: three suggestions, not ten
  }

  /* ---------- Food ---------- */
  function vFood() {
    const st = stats(), rem = st.p.target - st.kcal;
    return `<div>
      <div class="topbar"><div><p class="date">${esc(longDate(st.k))}</p><h1>Food</h1></div></div>
      <section class="group pad" aria-label="Calorie summary">
        <div class="row">
          <div><p class="muted small">Eaten</p><p class="big" id="kcal-total">${cnt(st.kcal)}</p></div>
          <div><p class="muted small">Target</p><p class="big">${cnt(st.p.target)}</p></div>
          <div><p class="muted small">${rem >= 0 ? 'Left' : 'Over'}</p><p class="big ${rem >= 0 ? 't-success' : 't-error'}">${cnt(Math.abs(rem))}</p></div>
        </div>
        <div style="margin-top:14px">${bar(st.kcal / st.p.target, kcalCls(st))}</div>
      </section>
      ${MEALS.map((m) => {
        const items = st.d.food[m] || [];
        return `<section class="section" aria-labelledby="h-${m}"><header><h2 id="h-${m}">${MEAL_LABEL[m]}</h2><span class="val muted num" id="t-${m}">${fmt(st.meals[m])} kcal</span></header>
        <div class="group">
          ${items.map((f, i) => `<div class="cell"><div class="grow">${esc(f.name)}<br><span class="muted small">${esc(f.qty || '1 serving')}</span></div><span class="val">${fmt(f.kcal)}</span>
            <button class="icon-btn" data-act="food-del" data-meal="${m}" data-i="${i}" aria-label="Remove ${esc(f.name)}"><svg width="14" height="14" viewBox="0 0 16 16" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M3 3l10 10M13 3L3 13"/></svg></button></div>`).join('')}
          <form class="pad" data-form="food" data-meal="${m}" style="display:grid;gap:10px">
            <input name="name" placeholder="Add food, e.g. Oats with banana" aria-label="${MEAL_LABEL[m]} food name" autocomplete="off">
            <div class="row"><input name="qty" placeholder="Portion" aria-label="Portion"><input name="kcal" inputmode="numeric" placeholder="kcal" aria-label="Calories"><button class="btn" style="flex:none">Add</button></div>
          </form>
        </div></section>`;
      }).join('')}
    </div>`;
  }

  /* ---------- Routine ---------- */
  function vRoutine() {
    const st = stats(), sk = streaks();
    const tasks = [...S.tasks].sort((a, b) => a.time.localeCompare(b.time));
    const streakOf = (id) => sk.per.find((p) => p.task.id === id)?.n || 0;
    return `<div>
      <div class="topbar"><div><p class="date">${esc(longDate(st.k))}</p><h1>Routine</h1></div><button class="btn sm ghost" data-act="task-new">Add task</button></div>
      <section class="group pad" aria-label="Routine progress">
        <div class="row"><div><p class="muted small">Done</p><p class="big" id="rt-done">${st.tasksDone}<span class="muted" style="font-size:22px"> / ${st.tasksTotal}</span></p></div>
          <div><p class="muted small">Streak</p><p class="big">${sk.showUp}<span class="muted" style="font-size:22px"> d</span></p></div>
          <div><p class="muted small">Average</p><p class="big">${sk.avg}<span class="muted" style="font-size:22px"> d</span></p></div></div>
        <div style="margin-top:14px">${bar(st.tasksTotal ? st.tasksDone / st.tasksTotal : 0, st.tasksTotal && st.tasksDone === st.tasksTotal ? 'ok' : '')}</div>
        <p class="muted small" style="margin-top:10px">${esc(consistencyLine(st))} Add a photo or screenshot as proof. Each one is checked automatically before the task counts.</p>
      </section>
      <section class="section" aria-labelledby="h-tasks"><header><h2 id="h-tasks">Today</h2></header>
        <div class="group">${tasks.length ? tasks.map((t) => {
          const pf = st.d.proofs[t.id], n = streakOf(t.id), linked = isGymTask(t);
          const gymSide = gymDone(st.k)
            ? `<span class="chip success">${st.rest ? 'Rest day' : 'Gym done'}</span><span class="check on" aria-label="Completed">${checkSvg}</span>`
            : `<a class="btn sm ghost" href="#/gym" aria-label="Open Gym to finish ${esc(t.name)}">Open Gym · ${st.exDone}/${st.exTotal}</a>`;
          return `<div class="cell" id="task-${t.id}"><span class="time">${time12(t.time)}</span>
            <button class="grow" data-act="task-edit" data-id="${t.id}" style="all:unset;flex:1;min-width:0;cursor:pointer;min-height:44px;display:flex;flex-direction:column;justify-content:center">
              <span style="font-weight:600">${esc(t.name)}</span>${t.desc ? `<span class="muted small">${esc(t.desc)}</span>` : ''}<span class="streak">${n ? `${n} day streak` : 'No streak yet'}</span></button>
            ${linked ? gymSide : pf ? `<button class="thumb" data-act="proof-view" data-id="${t.id}" aria-label="View proof for ${esc(t.name)}"><img src="${imgSrc(pf.img)}" alt="" style="width:100%;height:100%;object-fit:cover"></button>
                   <span class="check on" aria-label="Completed">${checkSvg}</span>`
                 : checking.has(t.id) ? `<button class="btn sm ghost checking" disabled aria-live="polite"><span class="spinner" aria-hidden="true"></span>Checking</button>`
                 : `<button class="btn sm ghost" data-act="proof-pick" data-id="${t.id}">Add proof</button>`}
          </div>`;
        }).join('') : '<p class="empty">No tasks yet. Add your first one, like a morning walk.</p>'}</div>
      </section>
    </div>`;
  }

  function taskSheet(t) {
    openSheet(t ? 'Edit task' : 'New task', `<form data-form="task" data-id="${t ? t.id : ''}">
      <div class="field"><label for="t-name">Task name</label><input id="t-name" name="name" value="${esc(t?.name)}" placeholder="Morning walk" required></div>
      <div class="field"><label for="t-time">Time</label><input id="t-time" name="time" type="time" value="${esc(t?.time || '07:00')}"></div>
      <div class="field"><label for="t-desc">Description</label><textarea id="t-desc" name="desc" placeholder="What counts as proof?">${esc(t?.desc)}</textarea></div>
      <button class="btn block">${t ? 'Save' : 'Add task'}</button>
      ${t ? `<button type="button" class="btn danger block" data-act="task-del" data-id="${t.id}" style="margin-top:8px">Delete task</button>` : ''}
    </form>`);
  }

  /* ---------- Gym ---------- */
  function vGym() {
    const st = stats(), fb = st.d.feedback;
    const hist = [...Array(7)].map((_, i) => Calc.addDays(st.k, -i - 1)).map((k) => {
      const g = S.gym[dow(k)], d = peek(k), done = g.exercises.filter((e) => d.done[e.id]).length;
      return { k, g, done, fb: d.feedback };
    });
    return `<div>
      <div class="topbar"><div><p class="date">${esc(WEEK[dow(st.k)])}</p><h1>Gym</h1></div></div>
      <section class="section" style="margin-top:0" aria-labelledby="h-gt"><header><h2 id="h-gt">${esc(st.g.title)}</h2><span class="muted small num">${st.rest ? '' : `${st.exDone} of ${st.exTotal}`}</span></header>
        <div class="group">${st.rest ? '<p class="empty">Rest day. Recovery is part of the plan, not a break from it.</p>' :
          st.g.exercises.map((e) => `<div class="cell"><span class="grow">${esc(e.name)}</span>
            <button class="check ${st.d.done[e.id] ? 'on' : ''}" id="ex-${e.id}" data-act="ex-toggle" data-id="${e.id}" aria-pressed="${!!st.d.done[e.id]}" aria-label="Mark ${esc(e.name)} done">${checkSvg}</button></div>`).join('')}
        </div>
        ${!st.rest && st.exDone ? `<div class="group pad" style="margin-top:12px">${fb ? `<p><b>Intensity ${fb.intensity}/10</b> <span class="chip">${esc(fb.feeling)}</span></p>${fb.notes ? `<p class="muted" style="margin-top:6px">${esc(fb.notes)}</p>` : ''}
          <button class="btn sm plain" data-act="fb-open" style="margin-top:12px">Edit feedback</button>` : `<p style="margin-bottom:12px">How did it feel? Feedback shapes your progress outlook.</p><button class="btn block" data-act="fb-open">Log feedback</button>`}</div>` : ''}
      </section>

      <section class="section" aria-labelledby="h-out"><header><h2 id="h-out">Progress outlook</h2></header>
        <div class="group">${outlook().map((o) => `<div class="tip"><b>${esc(o[0])}</b><span class="muted">${esc(o[1])}</span></div>`).join('')}</div>
      </section>

      <section class="section" aria-labelledby="h-wk"><header><h2 id="h-wk">Weekly plan</h2><span class="muted small">Tap a day to edit</span></header>
        <div class="group">${S.gym.map((g, i) => `<button class="cell" data-act="gym-edit" data-day="${i}" style="all:unset;display:flex;align-items:center;gap:14px;min-height:56px;padding:12px 18px;cursor:pointer;width:100%;box-sizing:border-box;${i ? 'border-top:1px solid var(--line)' : ''}">
          <span style="width:96px;flex:none;font-weight:${i === dow(st.k) ? 700 : 500};color:${i === dow(st.k) ? 'var(--accent-ink)' : 'inherit'}">${WEEK[i]}</span>
          <span class="grow">${esc(g.title)}</span><span class="muted small">${isRest(g) ? 'Rest' : g.exercises.length + ' moves'}</span></button>`).join('')}</div>
      </section>

      <section class="section" aria-labelledby="h-hist"><header><h2 id="h-hist">Last 7 days</h2></header>
        <div class="group">${hist.map((h) => `<div class="cell"><span class="grow">${esc(shortDate(h.k))}<br><span class="muted small">${esc(h.g.title)}</span></span>
          <span class="val">${isRest(h.g) ? 'Rest' : `${h.done}/${h.g.exercises.length}`}${h.fb ? `<br><span class="muted small">Intensity ${h.fb.intensity}</span>` : ''}</span></div>`).join('')}</div>
      </section>
    </div>`;
  }

  function outlook() {
    const t = today(), out = [];
    const last7 = [...Array(7)].map((_, i) => Calc.addDays(t, -i));
    const planned = last7.filter((k) => !isRest(S.gym[dow(k)])).length;
    const trained = last7.filter((k) => S.gym[dow(k)].exercises.some((e) => peek(k).done[e.id])).length;
    const fbs = [...Array(14)].map((_, i) => peek(Calc.addDays(t, -i)).feedback).filter(Boolean);
    const avgI = fbs.length ? Math.round((fbs.reduce((a, f) => a + f.intensity, 0) / fbs.length) * 10) / 10 : null;
    out.push(['Training consistency', `${trained} of ${planned} planned sessions in the last 7 days.` + (trained >= Math.min(3, planned) ? ' That is enough frequency to keep progressing.' : ' Three sessions a week is a solid floor for visible progress.')]);
    if (avgI != null) {
      const tired = fbs.filter((f) => f.feeling === 'Tired' || f.feeling === 'Drained').length;
      out.push(['Effort', `Average intensity ${avgI}/10 over ${fbs.length} logged sessions.` + (tired >= fbs.length / 2 && fbs.length > 2 ? ' You often finish tired. Prioritise sleep or take an extra rest day.' : avgI < 5 ? ' There is room to push a little harder.' : ' Good working intensity.')]);
    }
    const recent = S.weights.filter((w) => daysSince(w.d) <= 28);
    if (recent.length >= 2) {
      const perWeek = Math.round(Calc.trend(recent) * 7 * 100) / 100;
      const u = S.user;
      let msg = `Your weight is moving ${perWeek > 0 ? '+' : ''}${perWeek} kg per week.`;
      if (u.goal === 'lose') {
        const goalKg = u.startWeight - u.lossKg, left = Math.round((currentWeight() - goalKg) * 10) / 10;
        if (left <= 0) msg += ' You have reached your target weight.';
        else if (perWeek < 0) msg += ` At this pace you reach ${goalKg} kg in about ${Math.ceil(left / -perWeek)} weeks.`;
        else msg += ' Tighten calories a little to get the trend moving down.';
      } else if (u.goal === 'build') msg += perWeek > 0.5 ? ' Gaining fast. Some of it may be fat, consider a smaller surplus.' : perWeek > 0 ? ' A lean, steady gain.' : ' Add 150 to 200 kcal if strength stalls.';
      else msg += Math.abs(perWeek) < 0.2 ? ' Stable, right where you want it.' : ' Adjust intake slightly to hold steady.';
      out.push(['Body trend', msg]);
    } else out.push(['Body trend', 'Log weight on two or more days to see where you are heading.']);
    return out;
  }

  function gymSheet(i) {
    const g = S.gym[i];
    openSheet(WEEK[i], `<form data-form="gymday" data-day="${i}">
      <div class="field"><label for="g-title">Focus</label><input id="g-title" name="title" value="${esc(g.title)}" placeholder="Chest + Cardio"></div>
      <div class="field"><label for="g-ex">Exercises, one per line</label><textarea id="g-ex" name="ex" rows="7" placeholder="Leave empty for a rest day">${esc(g.exercises.map((e) => e.name).join('\n'))}</textarea></div>
      <button class="btn block">Save ${WEEK[i]}</button></form>`);
  }

  function feedbackSheet() {
    const fb = day().feedback || { intensity: 7, feeling: 'Good', notes: '' };
    openSheet('Workout feedback', `<form data-form="feedback">
      <div class="field"><label for="f-int">Intensity <output id="f-out" class="num">${fb.intensity}</output>/10</label>
        <input id="f-int" type="range" min="1" max="10" name="intensity" value="${fb.intensity}"></div>
      <div class="field"><label>How did you feel?</label><input type="hidden" name="feeling" value="${esc(fb.feeling)}">
        <div class="chips" data-chips="feeling">${FEELINGS.map((f) => `<button type="button" data-act="chip" data-v="${f}" aria-pressed="${f === fb.feeling}">${f}</button>`).join('')}</div></div>
      <div class="field"><label for="f-notes">How was the session?</label><textarea id="f-notes" name="notes" placeholder="New PR on squat, shoulder felt tight...">${esc(fb.notes)}</textarea></div>
      <button class="btn block">Save feedback</button></form>`);
  }

  /* ---------- Briefing ---------- */
  function reportKey() { return reportDay === 'today' ? today() : Calc.addDays(today(), -1); }

  function summary(st) {
    const u = S.user, out = [`Your day score is ${st.score} out of 100.`];
    if (!st.kcal) out.push('No food was logged, so calories could not be compared with your target.');
    else {
      const diff = st.kcal - st.p.target;
      out.push(Math.abs(diff) <= st.p.target * 0.1 ? `You ate ${fmt(st.kcal)} kcal, within 10% of your ${fmt(st.p.target)} kcal target.`
        : diff > 0 ? `You ate ${fmt(st.kcal)} kcal, ${fmt(diff)} over your target.` : `You ate ${fmt(st.kcal)} kcal, ${fmt(-diff)} under your target.`);
    }
    const fb = st.d.feedback;
    out.push(`You walked ${fmt(st.steps)} of ${fmt(u.stepGoal)} steps. ` + (st.rest ? 'It was a planned rest day.'
      : st.exDone ? `You completed ${st.exDone} of ${st.exTotal} exercises for ${st.g.title}${fb ? ` at intensity ${fb.intensity}/10 and felt ${fb.feeling.toLowerCase()}` : ''}.` : `The ${st.g.title} session was not logged.`));
    if (st.tasksTotal) {
      const pct = Math.round((st.tasksDone / st.tasksTotal) * 100);
      out.push(`You completed ${st.tasksDone} of ${st.tasksTotal} routine tasks (${pct}%).` + (st.tasksDone && st.tasksDone < st.tasksTotal ? ' A partial day still builds the habit.' : ''));
    }
    const wc = weightChange(st.k);
    out.push(st.weighed ? `You weighed in at ${S.weights.find((w) => w.d === st.k).kg} kg${wc != null ? ` (${wc > 0 ? '+' : ''}${wc} kg since your last entry)` : ''}.` : 'No weigh-in was recorded.');
    return out;
  }

  function vReport() {
    const k = reportKey(), st = stats(k), sk = streaks(), bi = bmiInfo(S.weights.find((w) => w.d === k)?.kg ?? currentWeight());
    const wc = weightChange(k), diff = st.kcal - st.p.target;
    const cell = (a, b) => `<div class="cell"><span class="grow">${a}</span><span class="val">${b}</span></div>`;
    return `<div>
      <div class="topbar"><div><p class="date">${esc(longDate(k))}</p><h1>Daily briefing</h1></div></div>
      <div class="seg" role="group" aria-label="Day"><button data-act="report-day" data-v="today" aria-pressed="${reportDay === 'today'}">Today</button><button data-act="report-day" data-v="yesterday" aria-pressed="${reportDay !== 'today'}">Yesterday</button></div>
      <section class="section" aria-labelledby="h-share"><header><h2 id="h-share">Share your day</h2></header>
        <div class="share-card"><img id="card-img" width="1080" height="1350" alt="Your day as an image: day score ${st.score} out of 100, ${fmt(st.kcal)} kcal, ${fmt(st.steps)} steps, ${st.tasksDone} of ${st.tasksTotal} routine tasks."></div>
        <div class="share-actions"><button class="btn" data-act="report-share">Share</button><button class="btn plain" data-act="report-dl">Download</button></div>
      </section>
      <section class="section group pad summary" aria-labelledby="h-sum"><h2 id="h-sum" style="margin-bottom:12px">Summary</h2>${summary(st).map((l) => `<p>${esc(l)}</p>`).join('')}</section>
      ${effectSection(st)}
      <section class="section" aria-labelledby="h-r1"><header><h2 id="h-r1">Body progress</h2></header><div class="group">
        ${cell('Weight', `${S.weights.find((w) => w.d === k)?.kg ?? currentWeight()} kg`)}${cell('Change today', wc == null ? 'n/a' : `${wc > 0 ? '+' : ''}${wc} kg`)}
        ${cell('BMI', `${bi.b} ${catChip(bi.cat)}`)}${cell('BMI since start', `${bi.first} to ${bi.b}`)}</div></section>
      <section class="section" aria-labelledby="h-r2"><header><h2 id="h-r2">Nutrition</h2></header><div class="group">
        ${MEALS.map((m) => cell(MEAL_LABEL[m], `${fmt(st.meals[m])} kcal`)).join('')}
        ${cell('Total', `${fmt(st.kcal)} kcal`)}${cell('Recommended', `${fmt(st.p.target)} kcal`)}${cell('Difference', `${diff > 0 ? '+' : ''}${fmt(diff)} kcal`)}</div></section>
      <section class="section" aria-labelledby="h-r3"><header><h2 id="h-r3">Physical activity</h2></header><div class="group">
        ${cell('Steps', fmt(st.steps))}${cell('Workout', st.rest ? 'Rest day' : `${esc(st.g.title)}, ${st.exDone}/${st.exTotal}`)}
        ${cell('Intensity', st.d.feedback ? `${st.d.feedback.intensity}/10` : 'n/a')}${cell('Feeling', st.d.feedback ? esc(st.d.feedback.feeling) : 'n/a')}</div></section>
      <section class="section" aria-labelledby="h-r4"><header><h2 id="h-r4">Routine performance</h2></header><div class="group">
        ${cell('Scheduled', st.tasksTotal)}${cell('Completed', st.tasksDone)}${cell('Missed', st.tasksTotal - st.tasksDone)}
        ${cell('Completion', st.tasksTotal ? Math.round((st.tasksDone / st.tasksTotal) * 100) + '%' : 'n/a')}${cell('Current streak', `${sk.showUp} days`)}${cell('Average streak', `${sk.avg} days`)}</div></section>
    </div>`;
  }

  // Estimated effect of one day on weight and BMI: food in versus resting burn, steps and workout out.
  function effectSection(st) {
    const u = S.user, kg = S.weights.find((w) => w.d === st.k)?.kg ?? currentWeight();
    const head = '<section class="section" aria-labelledby="h-eff"><header><h2 id="h-eff">Effect on your body</h2><span class="muted small">Estimate</span></header>';
    if (!st.kcal) return `${head}<div class="group pad"><p class="muted">Log what you ate to see how this day moves your weight and BMI.</p></div></section>`;
    const burn = Calc.dayBurn({
      bmr: Calc.bmr({ sex: u.sex, age: u.age, heightCm: u.height, weightKg: kg }), kg, steps: st.steps,
      workoutDone: st.rest || !st.exTotal ? 0 : st.exDone / st.exTotal, intensity: st.d.feedback?.intensity ?? 6,
    });
    const e = Calc.bodyEffect({ eaten: st.kcal, burned: burn.total, kg, heightCm: u.height });
    // Green when the day moved you toward your goal, red when it moved you away.
    const good = u.goal === 'lose' ? e.balance < 0 : u.goal === 'build' ? e.balance > 0 : Math.abs(e.balance) <= 250;
    const cls = good ? 't-success' : 't-error';
    const sign = (n) => (n > 0 ? '+' : n < 0 ? '−' : '');
    const verdict = e.balance < 0
      ? `You burned about ${fmt(-e.balance)} kcal more than you ate.`
      : e.balance > 0 ? `You ate about ${fmt(e.balance)} kcal more than you burned.` : 'You ate about as much as you burned.';
    const goalLine = { lose: good ? 'That is fat-loss progress.' : 'That works against your fat-loss goal.',
      build: good ? 'That surplus supports muscle gain.' : 'For muscle gain, eat a little more on training days.',
      maintain: good ? 'Right on maintenance.' : 'A bit off maintenance today.' }[u.goal];
    const max = Math.max(st.kcal, burn.total);
    const parts = [`resting ${fmt(burn.base)}`, burn.walk && `steps ${fmt(burn.walk)}`, burn.workout && `workout ${fmt(burn.workout)}`].filter(Boolean).join(' · ');
    return `${head}<div class="group pad">
      <div class="row">
        <div><p class="metric-label">Weight</p><p class="big ${cls}">${sign(e.grams)}${cnt(Math.abs(e.grams))}<span class="muted"> g</span></p></div>
        <div><p class="metric-label">BMI</p><p class="big ${cls}">${sign(e.dBmi)}${cnt(Math.abs(e.dBmi), 2)}</p></div>
      </div>
      <p style="margin-top:14px">${verdict} ${goalLine}</p>
      <div style="margin-top:18px"><div class="fact"><span>Eaten</span><b>${fmt(st.kcal)} kcal</b></div>${bar(st.kcal / max)}</div>
      <div style="margin-top:14px"><div class="fact"><span>Burned</span><b>${fmt(burn.total)} kcal</b></div>${bar(burn.total / max, 'ok')}<p class="muted small" style="margin-top:6px">${parts}</p></div>
      <p class="muted small" style="margin-top:16px">If every day looked like this: <b class="${cls}">${sign(e.month)}${Math.abs(e.month)} kg</b> in 30 days, BMI ${bmiInfo(kg).b} to ${e.bmi30}. Scale weight also moves with water and salt day to day, so trust the weekly trend.</p>
    </div></section>`;
  }

  /* ---------- Share card: 1080x1350, the 4:5 size Instagram, X and WhatsApp show without cropping ---------- */
  const CARD = { bg: '#0f1113', panel: '#171a1d', ink: '#f3f2ef', muted: '#9a9da3', track: 'rgba(255,255,255,0.08)',
    cal: '#9ed1d3', steps: '#5cc48b', routine: '#f2c879', ok: '#5cc48b', alert: '#f2877b', dim: 'rgba(158,209,211,0.28)' };
  let logoImg = null;
  let card = { key: '', blob: null, url: '' };

  async function cardAssets() {
    await Promise.all(['500', '700', '900'].map((w) => document.fonts.load(`${w} 40px Satoshi`))).catch(() => {});
    if (!logoImg) { logoImg = new Image(); logoImg.src = 'assets/logo.webp'; await logoImg.decode().catch(() => {}); }
  }

  async function drawCard(k) {
    await cardAssets();
    const st = stats(k), sk = streaks(), u = S.user;
    const wt = S.weights.find((w) => w.d === k)?.kg ?? currentWeight(), bi = bmiInfo(wt), wc = weightChange(k);
    const c = document.createElement('canvas'); c.width = 1080; c.height = 1350;
    const x = c.getContext('2d');
    const font = (w, s) => (x.font = `${w} ${s}px Satoshi, -apple-system, "Segoe UI", Arial, sans-serif`);
    const box = (X, Y, w, h, r, fill) => { x.fillStyle = fill; x.beginPath(); x.roundRect(X, Y, w, h, r); x.fill(); };
    const fit = (t, max) => { let s = String(t); while (s.length > 1 && x.measureText(s).width > max) s = s.slice(0, -2) + '…'; return s; };
    const text = (t, X, Y, w, s, col, align = 'left') => { font(w, s); x.fillStyle = col; x.textAlign = align; x.fillText(t, X, Y); x.textAlign = 'left'; };

    x.fillStyle = CARD.bg; x.fillRect(0, 0, 1080, 1350);

    // Header
    if (logoImg?.naturalWidth) { x.save(); x.beginPath(); x.roundRect(72, 64, 64, 64, 16); x.clip(); x.drawImage(logoImg, 72, 64, 64, 64); x.restore(); }
    text('RITUAL', 152, 107, 900, 30, CARD.ink);
    text(new Date(k + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }).toUpperCase(), 1008, 105, 700, 22, CARD.muted, 'right');
    text(`${u.name.split(' ')[0]}'s day`, 72, 234, 900, 76, CARD.ink);
    font(500, 28); text(fit(consistencyLine(st), 936), 72, 284, 500, 28, CARD.muted);

    // Activity rings: calories (outer), steps, routine (inner), around the day score
    const rings = [
      ['Calories', st.p.target ? st.kcal / st.p.target : 0, CARD.cal, `${fmt(st.kcal)} / ${fmt(st.p.target)}`, 'kcal', st.kcal > st.p.target * 1.1],
      ['Steps', st.steps / u.stepGoal, CARD.steps, `${fmt(st.steps)} / ${fmt(u.stepGoal)}`, 'steps', false],
      ['Routine', st.tasksTotal ? st.tasksDone / st.tasksTotal : 0, CARD.routine, `${st.tasksDone} / ${st.tasksTotal}`, 'tasks', false],
    ];
    const cx = 290, cy = 572;
    x.lineCap = 'round'; x.lineWidth = 36;
    rings.forEach(([, f, col], i) => {
      const r = 200 - i * 46, p = Math.min(1, Math.max(0, f));
      x.strokeStyle = CARD.track; x.beginPath(); x.arc(cx, cy, r, 0, Math.PI * 2); x.stroke();
      if (p > 0) { x.strokeStyle = col; x.beginPath(); x.arc(cx, cy, r, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * Math.max(p, 0.015)); x.stroke(); }
    });
    text(String(st.score), cx, cy + 20, 900, 76, CARD.ink, 'center');
    text('DAY SCORE', cx, cy + 54, 700, 18, CARD.muted, 'center');

    // Ring legend
    rings.forEach(([label, , col, val, unit, over], i) => {
      const y = 448 + i * 120;
      x.fillStyle = col; x.beginPath(); x.arc(578, y - 8, 10, 0, Math.PI * 2); x.fill();
      text(label.toUpperCase(), 600, y, 700, 22, CARD.muted);
      text(val, 568, y + 54, 900, 44, over ? CARD.alert : CARD.ink);
      font(900, 44); const vw = x.measureText(val).width;
      text(unit, 568 + vw + 10, y + 54, 500, 22, CARD.muted);
    });

    // Stat tiles
    const tiles = [
      ['Weight', String(wt), 'kg', wc == null ? 'Logged today' : `${wc > 0 ? '+' : ''}${wc} kg today`, CARD.muted],
      ['BMI', String(bi.b), '', bi.cat, bi.cat === 'Healthy' ? CARD.ok : CARD.alert],
      ['Workout', st.rest ? 'Rest' : `${st.exDone}/${st.exTotal}`, '', st.rest ? 'Recovery day' : st.d.feedback ? `Intensity ${st.d.feedback.intensity}/10` : st.g.title, st.rest || st.exDone === st.exTotal ? CARD.ok : CARD.muted],
      ['Streak', String(sk.showUp), sk.showUp === 1 ? 'day' : 'days', sk.showUp ? 'Keep it going' : 'Starts today', CARD.muted],
    ];
    tiles.forEach(([label, val, unit, sub, subCol], i) => {
      const tx = 72 + i * 238, ty = 840;
      box(tx, ty, 222, 168, 28, CARD.panel);
      text(label.toUpperCase(), tx + 26, ty + 46, 700, 19, CARD.muted);
      text(val, tx + 26, ty + 106, 900, 46, CARD.ink);
      if (unit) { font(900, 46); const vw = x.measureText(val).width; text(unit, tx + 26 + vw + 6, ty + 106, 500, 20, CARD.muted); }
      font(500, 19); text(fit(sub, 174), tx + 26, ty + 142, 500, 19, subCol);
    });

    // This week: day scores for the last 7 days, today highlighted
    box(72, 1032, 936, 212, 32, CARD.panel);
    const days = [...Array(7)].map((_, i) => Calc.addDays(k, i - 6));
    const scores = days.map((d) => (d < u.createdAt ? 0 : stats(d).score));
    text('THIS WEEK', 104, 1078, 700, 19, CARD.muted);
    text(`AVG ${Math.round(scores.reduce((a, b) => a + b, 0) / 7)}`, 976, 1078, 700, 19, CARD.muted, 'right');
    days.forEach((d, i) => {
      const bx = 104 + i * 126 + 31, h = Math.max(8, (scores[i] / 100) * 86), today = i === 6;
      box(bx, 1194 - h, 64, h, 12, today ? CARD.cal : CARD.dim);
      if (today) text(String(scores[i]), bx + 32, 1194 - h - 12, 900, 22, CARD.ink, 'center');
      text(new Date(d + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'narrow' }), bx + 32, 1226, 700, 18, today ? CARD.ink : CARD.muted, 'center');
    });

    text("You don't have to win every day. You just have to keep showing up.", 540, 1298, 500, 23, CARD.muted, 'center');
    return c;
  }

  // Draws the card for the Briefing page and keeps the PNG ready, so Share can open instantly (share sheets need the tap to be fresh).
  async function refreshCard() {
    const k = reportKey();
    const blob = await new Promise((res) => drawCard(k).then((c) => c.toBlob(res, 'image/png')));
    if (!blob) return;
    if (card.url) URL.revokeObjectURL(card.url);
    card = { key: k, blob, url: URL.createObjectURL(blob) };
    const img = view.querySelector('#card-img');
    if (img) { img.src = card.url; img.classList.add('ready'); }
  }

  /* ---------- Profile ---------- */
  function vProfile() {
    const u = S.user, p = plan(), av = avatar('lg');
    const photos = Object.values(S.days).reduce((a, d) => a + Object.keys(d.proofs).length, 0);
    return `<div>
      <div class="topbar"><h1>Profile</h1></div>
      <section class="group pad" style="display:flex;align-items:center;gap:18px">
        <button class="${av.cls}" data-act="pfp-pick" aria-label="Change profile photo">${av.inner}</button>
        <div><h2>${esc(u.name)}</h2><p class="muted small">${esc(u.email)}</p><p class="small" style="margin-top:6px"><a href="#" data-act="pfp-pick">Change photo</a></p></div>
      </section>
      <section class="section" aria-labelledby="h-me"><header><h2 id="h-me">Body and goal</h2></header>
        <form class="group pad" data-form="profile">
          <div class="row"><div class="field"><label for="p-name">Name</label><input id="p-name" name="name" value="${esc(u.name)}"></div>
            <div class="field"><label for="p-sex">Sex</label><select id="p-sex" name="sex"><option value="female" ${u.sex === 'female' ? 'selected' : ''}>Female</option><option value="male" ${u.sex === 'male' ? 'selected' : ''}>Male</option></select></div></div>
          <div class="row"><div class="field"><label for="p-age">Age</label><input id="p-age" name="age" inputmode="numeric" value="${u.age}"></div>
            <div class="field"><label for="p-h">Height (cm)</label><input id="p-h" name="height" inputmode="decimal" value="${u.height}"></div></div>
          <div class="row"><div class="field"><label for="p-goal">Goal</label><select id="p-goal" name="goal">${Object.entries(GOALS).map(([k, g]) => `<option value="${k}" ${u.goal === k ? 'selected' : ''}>${g[0]}</option>`).join('')}</select></div>
            <div class="field"><label for="p-steps">Daily steps goal</label><input id="p-steps" name="stepGoal" inputmode="numeric" value="${u.stepGoal}"></div></div>
          <div class="row"><div class="field"><label for="p-goalkg">Kg to lose or gain</label><input id="p-goalkg" name="goalKg" inputmode="decimal" value="${(u.goal === 'build' ? u.gainKg : u.lossKg) || ''}"></div>
            <div class="field"><label for="p-weeks">In how many weeks</label><input id="p-weeks" name="weeks" inputmode="numeric" value="${u.weeks || ''}"></div></div>
          <p class="muted small" style="margin-bottom:14px">Maintenance ${fmt(p.tdee)} kcal. Eat ${fmt(p.target)} kcal a day${p.estWeeks ? `, about ${p.estWeeks} weeks to goal at ${p.weeklyKg} kg per week` : ''}.</p>
          ${paceNote(p, { goal: u.goal, sex: u.sex, weeks: u.weeks })}
          <button class="btn block">Save changes</button>
        </form>
      </section>
      <section class="section" aria-labelledby="h-notif"><header><h2 id="h-notif">Notifications</h2></header>
        <div class="group"><div class="cell" id="push-box"><span class="grow muted">Checking this device</span></div>
          ${NOTIFY.map(([k, l, d]) => `<label class="cell" style="cursor:pointer"><span class="grow">${l}<br><span class="muted small">${d}</span></span>
            <input type="checkbox" class="switch" data-notify="${k}" ${u.notify?.[k] === false ? '' : 'checked'} aria-label="${l}"></label>`).join('')}
        </div>
      </section>
      <section class="section" aria-labelledby="h-look"><header><h2 id="h-look">Appearance</h2></header>
        <div class="group pad"><div class="seg" role="group" aria-label="Theme">${[['system', 'Automatic'], ['light', 'Light'], ['dark', 'Dark']].map(([v, l]) => `<button type="button" data-theme-set="${v}">${l}</button>`).join('')}</div>
          <p class="muted small" style="margin-top:12px">Automatic follows your device setting.</p></div>
      </section>
      <section class="section" aria-labelledby="h-data"><header><h2 id="h-data">Your data</h2></header>
        <div class="group">
          <div class="cell"><span class="grow">Synced to your account<br><span class="muted small">${esc(u.email)}, ${photos} proof photos</span></span></div>
          <div class="cell"><span class="grow">Export a backup</span><button class="btn sm plain" data-act="export">Export</button></div>
          <div class="cell"><span class="grow">Remove proof photos older than 30 days</span><button class="btn sm plain" data-act="prune">Remove</button></div>
          <div class="cell"><span class="grow">Sign out</span><button class="btn sm plain" data-act="signout">Sign out</button></div>
          <div class="cell"><span class="grow">Delete account and all data</span><button class="btn sm danger" data-act="delete-open">Delete</button></div>
        </div>
        <p class="muted small" style="margin:14px 6px">RITUAL gives general fitness guidance, not medical advice. <a href="terms.html">Terms</a> and <a href="privacy.html">Privacy</a>.</p>
      </section>
    </div>`;
  }

  /* ---------- Auth and onboarding ---------- */
  function renderAuth() {
    shell.hidden = true; auth.hidden = false; lastRoute = null;
    if (!me && authMode === 'login') {
      auth.innerHTML = `<div class="card stagger"><img class="logo" src="assets/logo.webp" alt="RITUAL" width="64" height="64">
        <h1 style="text-align:center;font-size:30px">Welcome back</h1><p class="muted" style="text-align:center;margin:6px 0 22px">Sign in to continue your streak.</p>
        <form data-form="login" novalidate>
          <div class="field"><label for="l-email">Email</label><input id="l-email" name="email" type="email" autocomplete="email" value="${esc(unsynced?.email || draft?.email || '')}"></div>
          <div class="field"><label for="l-pw">Password</label><input id="l-pw" name="pw" type="password" autocomplete="current-password"></div>
          <button class="btn block">Sign in</button></form>
        ${googleButton('Sign in with Google')}
        <p class="small" style="text-align:center;margin-top:18px">New to RITUAL? <a href="#" data-act="auth-mode" data-v="signup">Create an account</a></p>
        <p class="small muted" style="text-align:center;margin-top:8px">Forgot your password? Request a reset at <a href="https://github.com/Heet6017/ritual/issues">GitHub Issues</a>. Never post your password there.</p></div>`;
      [...auth.firstElementChild.children].forEach((c, i) => c.style.setProperty('--i', i));
      return;
    }
    draft ??= blankDraft();
    const steps = `<div class="steps" aria-label="Step ${obStep + 1} of ${OB_STEPS}">${[...Array(OB_STEPS)].map((_, i) => `<i class="${i <= obStep ? 'on' : ''}"></i>`).join('')}</div>`;
    const back = obStep > (me ? 1 : 0) ? `<button type="button" class="btn plain" data-act="ob-back" style="flex:none">Back</button>` : '';
    const f = (id, label, attrs) => `<div class="field"><label for="ob-${id}">${label}</label><input id="ob-${id}" data-k="${id}" name="${id}" value="${esc(draft[id])}" ${attrs}></div>`;
    let body = '';
    if (obStep === 0) {
      const av = avatar('lg');
      body = `<h1 style="font-size:30px">Create your account</h1><p class="muted" style="margin:6px 0 22px">Your body. Your habits. Your progress.</p>
        <div class="pfp-pick"><button type="button" class="${av.cls}" data-act="pfp-pick" aria-label="Add a profile photo">${draft.pfp ? av.inner : '<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>'}</button>
          <div><b>Profile photo</b><p class="muted small">Optional</p></div></div>
        ${f('name', 'Name', 'autocomplete="name" required')}${f('email', 'Email', 'type="email" autocomplete="email" required')}${f('pw', 'Password (8+ characters)', 'type="password" autocomplete="new-password" minlength="8"')}
        ${readLegacy() ? '<p class="small" style="margin-bottom:12px"><span class="chip">Found</span> RITUAL data saved in this browser. It will be added to your new account.</p>' : ''}
        <p class="muted small" style="margin-bottom:16px">By continuing you agree to the <a href="terms.html">Terms</a> and <a href="privacy.html">Privacy Policy</a>. Already have an account? <a href="#" data-act="auth-mode" data-v="login">Sign in</a></p>
        ${googleButton('Sign up with Google', 'margin-bottom:16px')}`;
    } else if (obStep === 1) {
      body = `<h1 style="font-size:30px">About you</h1><p class="muted" style="margin:6px 0 22px">Used to calculate BMI and your calorie needs.</p>
        <div class="field"><label>Sex (for the calorie formula)</label><div class="seg" role="group">${['female', 'male'].map((s) => `<button type="button" data-act="draft-set" data-k="sex" data-v="${s}" aria-pressed="${draft.sex === s}">${s === 'female' ? 'Female' : 'Male'}</button>`).join('')}</div></div>
        <div class="row">${f('age', 'Age', 'inputmode="numeric"')}${f('height', 'Height (cm)', 'inputmode="decimal"')}</div>
        ${f('weight', 'Weight (kg)', 'inputmode="decimal"')}
        <p class="muted" id="ob-bmi" style="margin-bottom:16px;min-height:24px">${obBmi()}</p>`;
    } else if (obStep === 2) {
      body = `<h1 style="font-size:30px">Your goal</h1><p class="muted" style="margin:6px 0 22px">You can change this any time.</p>
        <div class="choice" role="group">${Object.entries(GOALS).map(([k, g]) => `<button type="button" data-act="draft-set" data-k="goal" data-v="${k}" aria-pressed="${draft.goal === k}"><b>${g[0]}</b><small>${g[1]}</small></button>`).join('')}</div>
        ${draft.goal === 'maintain' ? '<div style="height:18px"></div>' : `<div class="row" style="margin-top:18px">${f('goalKg', draft.goal === 'lose' ? 'Kg to lose' : 'Kg to gain', 'inputmode="decimal" placeholder="e.g. 6"')}${f('weeks', 'In how many weeks', 'inputmode="numeric" placeholder="e.g. 8"')}</div>
        <p class="small" id="ob-pace" style="min-height:44px;margin-bottom:12px">${obPace()}</p>`}`;
    } else if (obStep === 3) {
      body = `<h1 style="font-size:30px">Your daily routine</h1><p class="muted" style="margin:6px 0 22px">Add what you want to do every day, and when. Each task is completed with a photo as proof. Anything about the gym ticks itself when your workout is done.</p>
        <div class="setup-list">${draft.tasks.map((t, i) => `<div class="setup-row">
          <input type="time" data-task="${i}" data-f="time" value="${esc(t.time)}" aria-label="Time for task ${i + 1}">
          <input data-task="${i}" data-f="name" value="${esc(t.name)}" placeholder="${['e.g. Morning walk', 'e.g. Read 20 pages', 'e.g. Meditate'][i % 3]}" aria-label="Task ${i + 1}" maxlength="80">
          <button type="button" class="icon-btn" data-act="ob-task-del" data-i="${i}" aria-label="Remove task ${i + 1}"><svg viewBox="0 0 16 16" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg></button>
        </div>`).join('')}</div>
        <button type="button" class="btn sm ghost" data-act="ob-task-add" style="margin:4px 0 20px">Add another task</button>`;
    } else if (obStep === 4) {
      body = `<h1 style="font-size:30px">Your gym week</h1><p class="muted" style="margin:6px 0 22px">Plan Monday to Saturday your way. Sunday is your rest day.</p>
        ${draft.gym.map((g, i) => `<div class="setup-day">
          <label for="ob-gym-${i}">${WEEK[i]}</label>
          <input id="ob-gym-${i}" data-gym="${i}" data-f="title" value="${esc(g.title)}" placeholder="Focus, e.g. Chest + Triceps" maxlength="60">
          <textarea data-gym="${i}" data-f="ex" rows="3" placeholder="Exercises, one per line" aria-label="${WEEK[i]} exercises">${esc(g.ex)}</textarea>
        </div>`).join('')}
        <div class="setup-day rest"><b>Sunday</b><span class="muted">Rest and recover</span></div>`;
    } else {
      const op = obProfile(), p = Calc.plan(op), b = Calc.bmi(op.weightKg, op.heightCm);
      const days = draft.gym.filter((g) => exLines(g.ex).length).length;
      body = `<h1 style="font-size:30px">Your plan</h1><p class="muted" style="margin:6px 0 22px">Built from your body, your goal and your ${days}-day training week.</p>
        <div class="group" style="box-shadow:none;background:var(--surface-2)">
          <div class="cell"><span class="grow">BMI</span><span class="val">${b} ${catChip(Calc.bmiCategory(b))}</span></div>
          <div class="cell"><span class="grow">Maintenance</span><span class="val">${fmt(p.tdee)} kcal</span></div>
          <div class="cell"><span class="grow">Eat each day</span><span class="val" style="color:var(--accent-ink)">${fmt(p.target)} kcal</span></div>
          ${draft.goal !== 'maintain' ? `<div class="cell"><span class="grow">Expected pace</span><span class="val">${p.weeklyKg} kg / week</span></div>
          <div class="cell"><span class="grow">Time to goal</span><span class="val">${p.estWeeks ?? 'n/a'} weeks</span></div>` : ''}
        </div>
        ${paceNote(p, op)}
        <p class="muted small" style="margin:12px 0 18px">Routine: ${tasksFromDraft().length} tasks. Gym: ${days} days, Sunday rest. You can change everything later.</p>`;
    }
    auth.innerHTML = `<form class="card" data-form="ob" novalidate>${steps}${body}
      <div class="row">${back}<button class="btn">${obStep === OB_STEPS - 1 ? 'Start my ritual' : 'Continue'}</button></div></form>`;
    auth.querySelector('input')?.focus({ preventScroll: true });
  }
  function obProfile() {
    const kg = Calc.num(draft.goalKg) || 0;
    return { sex: draft.sex, age: Calc.num(draft.age), heightCm: Calc.num(draft.height), weightKg: Calc.num(draft.weight), goal: draft.goal,
      lossKg: draft.goal === 'lose' ? kg : 0, gainKg: draft.goal === 'build' ? kg : 0, weeks: Calc.num(draft.weeks) || 12,
      activity: Calc.activityFor(draft.gym.filter((g) => exLines(g.ex).length).length || 6) };
  }
  // Honest notes on fast goals: faster is allowed, but the user should know what it means.
  function paceNote(p, op) {
    if (op.goal === 'lose' && p.capped) return `<p class="small t-error" style="margin-top:12px">${op.weeks} weeks would need you to eat below ${op.sex === 'male' ? '1,500' : '1,200'} kcal a day, which is not safe. At the fastest safe pace you reach your goal in about ${p.estWeeks} weeks.</p>`;
    if (op.goal === 'lose' && p.aggressive) return '<p class="small t-error" style="margin-top:12px">Aggressive pace. Fine for a few weeks, but expect hunger and lower energy. Keep protein high, and check with a doctor if you plan to stay this low for long.</p>';
    if (op.goal === 'build' && p.capped) return `<p class="small t-error" style="margin-top:12px">Muscle cannot be built that fast; extra food beyond +700 kcal mostly becomes fat. At the fastest useful pace you reach your goal in about ${p.estWeeks} weeks.</p>`;
    if (op.goal === 'build' && p.aggressive) return '<p class="small t-error" style="margin-top:12px">Fast bulk. Expect some fat gain along with muscle.</p>';
    return '';
  }
  function obPace() {
    const op = obProfile();
    if (!(op.weightKg > 0 && op.heightCm > 0 && Calc.num(draft.goalKg) > 0 && Calc.num(draft.weeks) > 0)) return '<span class="muted">Enter both to see how much to eat.</span>';
    const p = Calc.plan(op);
    return `Eat about <b>${fmt(p.target)} kcal</b> a day for ${p.weeklyKg} kg a week${p.estWeeks ? `, about ${p.estWeeks} weeks to goal` : ''}.${p.capped ? ' <span class="t-error">Faster than is safe, see the next steps.</span>' : p.aggressive ? ' <span class="t-error">Aggressive pace.</span>' : ''}`;
  }
  function obBmi() {
    const w = Calc.num(draft.weight), h = Calc.num(draft.height);
    if (!(w > 20 && h > 100)) return '';
    const b = Calc.bmi(w, h);
    return `BMI ${b}, ${Calc.bmiCategory(b).toLowerCase()}`;
  }

  async function obSubmit(form) {
    const need = (k, ok) => { if (!ok) { shake(form.querySelector(`[data-k="${k}"]`)); throw 0; } };
    try {
      if (obStep === 0) {
        need('name', draft.name.trim());
        need('email', /^\S+@\S+\.\S+$/.test(draft.email.trim()));
        need('pw', draft.pw.length >= 8);
      } else if (obStep === 1) {
        const a = Calc.num(draft.age), h = Calc.num(draft.height), w = Calc.num(draft.weight);
        need('age', a >= 13 && a <= 100);
        need('height', h >= 120 && h <= 230);
        need('weight', w >= 30 && w <= 300);
      } else if (obStep === 2 && draft.goal !== 'maintain') {
        const g = Calc.num(draft.goalKg), wk = Calc.num(draft.weeks);
        need('goalKg', g > 0 && g < Calc.num(draft.weight) * (draft.goal === 'lose' ? 0.4 : 0.25));
        need('weeks', wk >= 1 && wk <= 104);
      } else if (obStep === 3) {
        const field = (i, f) => form.querySelector(`[data-task="${i}"][data-f="${f}"]`);
        if (!draft.tasks.some((t) => t.name.trim())) { shake(field(0, 'name')); throw 0; }
        draft.tasks.forEach((t, i) => { if (t.name.trim() && !t.time) { shake(field(i, 'time')); throw 0; } });
      } else if (obStep === 4) {
        draft.gym.forEach((g, i) => {
          if (!g.title.trim()) { shake(form.querySelector(`[data-gym="${i}"][data-f="title"]`)); throw 0; }
          if (!exLines(g.ex).length) { shake(form.querySelector(`[data-gym="${i}"][data-f="ex"]`)); throw 0; }
        });
      }
    } catch { toast(obStep === 4 ? 'Add a focus and at least one exercise for each day.' : 'Please check the highlighted field.', 'error'); return; }
    // Someone who used the device-only version: create the account and bring their data along, skipping the profile steps.
    const legacy = !me && obStep === 0 ? readLegacy() : null;
    if (obStep < OB_STEPS - 1 && !legacy) { obStep++; return renderAuth(); }
    const btn = form.querySelector('button:not([type])');
    if (!me) {
      btn.disabled = true;
      let r;
      try { r = await api('POST', '/api/signup', { name: draft.name.trim(), email: draft.email.trim(), password: draft.pw }); }
      catch { btn.disabled = false; toast('No connection. Check your internet and try again.', 'error'); return; }
      btn.disabled = false;
      if (r.status === 400 || r.status === 409) { obStep = 0; renderAuth(); shake(auth.querySelector(`[data-k="${/password/i.test(r.body.error) ? 'pw' : 'email'}"]`)); toast(r.body.error, 'error'); return; }
      if (r.status !== 201) { toast(r.body.error || 'Could not create your account.', 'error'); return; }
      me = r.body.user; version = 0;
      localStorage.setItem('ritual.returning', '1');
    }
    if (legacy) {
      S = legacy;
      Object.assign(S.user, { name: draft.name.trim() || S.user.name, email: me.email, pfp: draft.pfp || S.user.pfp });
      draft = null; obStep = 0;
      save(); await flush();
      if (!dirty) { localStorage.removeItem(KEY); toast('Your existing RITUAL data was added to your new account.', 'success'); }
      location.hash = '#/today'; render();
      return;
    }
    const p = obProfile(), t = today();
    S = {
      user: { name: draft.name.trim() || me.name, email: me.email, pfp: draft.pfp,
        sex: p.sex, age: p.age, height: p.heightCm, weight: p.weightKg, startWeight: p.weightKg, goal: p.goal, lossKg: p.lossKg, gainKg: p.gainKg, weeks: p.weeks, goalSetAt: t, stepGoal: 8000, createdAt: t },
      weights: [{ d: t, kg: p.weightKg }], tasks: tasksFromDraft(), gym: gymFromDraft(), days: {},
    };
    draft = null; obStep = 0;
    save(); flush();
    location.hash = '#/today'; render();
  }

  /* ---------- sheet ---------- */
  function openSheet(title, html) {
    $('#sheet-title').textContent = title;
    $('#sheet-body').innerHTML = html;
    sheet.showModal();
  }
  sheet.addEventListener('click', (e) => { if (e.target === sheet) sheet.close(); }); // backdrop tap

  /* ---------- events ---------- */
  document.addEventListener('change', (e) => {
    const k = e.target.dataset?.notify;
    if (S && k) { S.user.notify = { ...(S.user.notify || {}), [k]: e.target.checked }; save(); }
  });

  document.addEventListener('input', (e) => {
    const k = e.target.dataset?.k;
    if (draft && k) { draft[k] = e.target.value; if (obStep === 1) $('#ob-bmi').textContent = obBmi(); }
    const ti = e.target.dataset?.task, gi = e.target.dataset?.gym;
    if (draft && ti != null) draft.tasks[+ti][e.target.dataset.f] = e.target.value;
    if (draft && gi != null) draft.gym[+gi][e.target.dataset.f] = e.target.value;
    if (draft && obStep === 2 && $('#ob-pace')) $('#ob-pace').innerHTML = obPace(); // only numbers and fixed text
    e.target.removeAttribute?.('aria-invalid');
    if (e.target.id === 'f-int') $('#f-out').textContent = e.target.value;
  });

  document.addEventListener('click', async (e) => {
    const el = e.target.closest('[data-act]');
    if (!el) return;
    const a = el.dataset.act, id = el.dataset.id;
    if (el.tagName === 'A') e.preventDefault();
    switch (a) {
      case 'close-sheet': sheet.close(); break;
      case 'draft-set': draft[el.dataset.k] = el.dataset.v; renderAuth(); break;
      case 'ob-back': obStep--; renderAuth(); break;
      case 'ob-task-add': draft.tasks.push({ name: '', time: '' }); renderAuth(); auth.querySelector(`[data-task="${draft.tasks.length - 1}"][data-f="time"]`)?.focus(); break;
      case 'ob-task-del': if (draft.tasks.length > 1) { draft.tasks.splice(+el.dataset.i, 1); renderAuth(); } break;
      case 'pfp-pick': fileFor = { kind: 'pfp' }; fileInput.removeAttribute('capture'); fileInput.click(); break;
      case 'proof-pick':
        openSheet('Add proof', `<p class="muted" style="margin-bottom:18px">Take a photo now, or pick a screenshot from your fitness app. It is checked before the task counts.</p>
          <div style="display:grid;gap:10px"><button class="btn block" data-act="proof-src" data-src="camera" data-id="${id}">Take a photo</button>
          <button class="btn block plain" data-act="proof-src" data-src="library" data-id="${id}">Choose a screenshot or photo</button></div>`);
        break;
      case 'proof-src': // camera first on phones; desktops open the file picker either way
        sheet.close(); fileFor = { kind: 'proof', id };
        el.dataset.src === 'camera' ? fileInput.setAttribute('capture', 'environment') : fileInput.removeAttribute('capture');
        fileInput.click();
        break;
      case 'proof-view': {
        const t = S.tasks.find((x) => x.id === id), pf = day().proofs[id];
        openSheet(t.name, `<img class="proof-img" src="${imgSrc(pf.img)}" alt="Proof for ${esc(t.name)}">${pf.reason ? `<p style="margin-top:14px"><span class="chip success">Verified</span> ${esc(pf.reason)}</p>` : ''}<p class="muted small" style="margin:10px 0 16px">Added ${new Date(pf.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</p>
          <button class="btn danger block" data-act="proof-remove" data-id="${id}">Remove proof</button>`);
        break;
      }
      case 'proof-remove': delete day().proofs[id]; save(); sheet.close(); render(); break;
      case 'task-new': taskSheet(); break;
      case 'task-edit': taskSheet(S.tasks.find((x) => x.id === id)); break;
      case 'task-del':
        if (confirm('Delete this task? Its streak history goes with it.')) { S.tasks = S.tasks.filter((x) => x.id !== id); save(); sheet.close(); render(); }
        break;
      case 'food-del': day().food[el.dataset.meal].splice(+el.dataset.i, 1); save(); render(); break;
      case 'ex-toggle': {
        const d = day();
        if (d.done[id]) delete d.done[id]; else d.done[id] = true;
        save(); render(d.done[id] ? `#ex-${id}` : null);
        const st = stats();
        if (d.done[id] && st.exDone === st.exTotal) { toast('Session complete. How did it feel?', 'success'); setTimeout(feedbackSheet, 650); }
        break;
      }
      case 'fb-open': feedbackSheet(); break;
      case 'chip': {
        const group = el.closest('[data-chips]');
        group.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', b === el));
        group.parentElement.querySelector(`input[name="${group.dataset.chips}"]`).value = el.dataset.v;
        pop(el);
        break;
      }
      case 'gym-edit': gymSheet(+el.dataset.day); break;
      case 'report-day': reportDay = el.dataset.v; render(); break;
      case 'report-dl': if (card.blob) download(card.blob, `ritual-${card.key}.png`); break;
      case 'report-share': {
        if (!card.blob) { toast('Your card is still being made. Try again in a second.', 'info'); break; }
        const file = new File([card.blob], `ritual-${card.key}.png`, { type: 'image/png' });
        // Phones open the share sheet (Instagram, WhatsApp, X...); desktops without file sharing get a download instead.
        if (navigator.canShare?.({ files: [file] })) {
          navigator.share({ files: [file], title: 'My day on RITUAL' }).catch((err) => err.name !== 'AbortError' && toast('Sharing did not work. Use Download instead.', 'error'));
        } else { download(card.blob, file.name); toast('Saved. Post it from your photos.', 'success'); }
        break;
      }
      case 'export': download(new Blob([JSON.stringify(S, null, 2)], { type: 'application/json' }), `ritual-backup-${today()}.json`); break;
      case 'prune': {
        let n = 0;
        for (const [k, d] of Object.entries(S.days)) if (daysSince(k) > 30) { n += Object.keys(d.proofs).length; Object.values(d.proofs).forEach((p) => (p.img = '')); }
        save(); render(); toast(n ? `Removed ${n} old photos. Completion history is kept.` : 'No photos older than 30 days.', 'info');
        break;
      }
      case 'reload': location.reload(); break;
      case 'push-on': el.disabled = true; enablePush().then(() => toast('Reminders on. The first arrives at your next task time.', 'success')).catch((err) => toast(err.message || 'Could not turn reminders on.', 'error')).finally(refreshPush); break;
      case 'push-off': disablePush().then(() => toast('Reminders off on this device.', 'info')).finally(refreshPush); break;
      case 'auth-mode': authMode = el.dataset.v; obStep = 0; renderAuth(); break;
      case 'signout': {
        await flush();
        if (dirty) { toast('Changes have not synced yet. Reconnect before signing out.', 'warning'); break; }
        await api('POST', '/api/logout').catch(() => {});
        S = null; me = null; draft = null; obStep = 0; authMode = 'login'; lastRoute = null;
        render();
        break;
      }
      case 'delete-open':
        openSheet('Delete account', `<form data-form="delete-account" novalidate>
          <p style="margin-bottom:14px">This permanently deletes your account, routines, logs and proof photos. It cannot be undone. Export a backup first if you want to keep anything.</p>
          ${me?.hasPassword === false
            ? '<div class="field"><label for="d-pw">Type DELETE to confirm</label><input id="d-pw" name="pw" autocomplete="off" autocapitalize="characters"></div>'
            : '<div class="field"><label for="d-pw">Enter your password to confirm</label><input id="d-pw" name="pw" type="password" autocomplete="current-password"></div>'}
          <button class="btn block" style="background:var(--red)">Delete my account</button></form>`);
        break;
    }
  });

  fileInput.addEventListener('change', async () => {
    const file = fileInput.files[0]; fileInput.value = '';
    if (!file || !fileFor) return;
    const target = fileFor; fileFor = null;
    try {
      if (target.kind === 'pfp') {
        const img = await compress(file, 256, 0.8);
        if (S) { S.user.pfp = img; save(); render('.avatar'); } else { draft.pfp = img; renderAuth(); }
        return;
      }
      const taken = (await takenDate(file)) || Calc.dayKey(new Date(file.lastModified || Date.now())); // read before compressing strips EXIF
      const img = await compress(file);
      // The server checks the photo before the task counts; it also refuses unverified proofs on save.
      checking.add(target.id); render();
      let r = null;
      try { await flush(); r = await api('POST', '/api/verify', { day: today(), taskId: target.id, image: img, taken }); } catch {}
      checking.delete(target.id);
      if (!r) { render(); toast('No connection. Your proof was not checked.', 'error'); return; }
      if (r.status !== 200) { render(); toast(r.body.error || 'Proof could not be checked. Try again.', 'error'); return; }
      if (!r.body.verified) { render(`#task-${target.id} .btn`); toast(`Not accepted. ${r.body.reason}`, 'error'); return; }
      day().proofs[target.id] = { img, at: Date.now(), reason: r.body.reason };
      save();
      render(`#task-${target.id} .check`);
      const st = stats();
      toast(st.tasksDone === st.tasksTotal ? 'Verified. Every task done today.' : `Verified. ${st.tasksDone} of ${st.tasksTotal} done.`, 'success');
    } catch (err) { checking.clear(); render(); toast(err.message || 'That image could not be used.', 'error'); }
  });

  document.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target, data = Object.fromEntries(new FormData(f));
    switch (f.dataset.form) {
      case 'ob': return obSubmit(f);
      case 'login': {
        const btn = f.querySelector('button');
        btn.disabled = true;
        try {
          const r = await api('POST', '/api/login', { email: data.email, password: data.pw });
          if (r.status !== 200) { shake(f.querySelector('#l-pw')); toast(r.body.error || 'Could not sign in.', 'error'); return; }
          me = r.body.user;
          localStorage.setItem('ritual.returning', '1');
          await loadState();
          render();
        } catch { toast('No connection. Check your internet and try again.', 'error'); }
        finally { btn.disabled = false; }
        return;
      }
      case 'delete-account': {
        const r = await api('DELETE', '/api/account', me?.hasPassword === false ? { confirm: data.pw.trim() } : { password: data.pw }).catch(() => null);
        if (!r) { toast('No connection. Check your internet and try again.', 'error'); return; }
        if (r.status !== 200) { shake(f.pw); toast(r.body.error || 'Could not delete the account.', 'error'); return; }
        clearTimeout(saveTimer); dirty = false;
        S = null; me = null; draft = null; obStep = 0; authMode = 'signup'; lastRoute = null;
        localStorage.removeItem('ritual.returning');
        sheet.close(); render(); toast('Your account and all its data were deleted.', 'info');
        return;
      }
      case 'weight': {
        const kg = Calc.num(data.kg);
        if (!(kg >= 30 && kg <= 300)) return shake(f.kg);
        const t = today();
        S.weights = S.weights.filter((w) => w.d !== t).concat({ d: t, kg: Math.round(kg * 10) / 10 }).sort((a, b) => a.d.localeCompare(b.d));
        save(); render('.big'); toast('Weight logged. BMI updated.', 'success'); return;
      }
      case 'steps': {
        const n = Calc.num(data.steps);
        if (!(n >= 0 && n < 200000)) return shake(f.steps);
        day().steps = Math.round(n); save(); render('#ring');
        toast(n >= S.user.stepGoal ? 'Step goal reached.' : 'Steps saved.', 'success'); return;
      }
      case 'food': {
        const kcal = Calc.num(data.kcal), name = data.name.trim();
        if (!name) return shake(f.name);
        if (!(kcal >= 0 && kcal < 10000)) return shake(f.kcal);
        const m = f.dataset.meal;
        day().food[m].push({ name, qty: data.qty.trim(), kcal: Math.round(kcal) });
        save(); render(`#t-${m}`);
        view.querySelector(`form[data-meal="${m}"] input`)?.focus({ preventScroll: true }); // keep logging fast
        return;
      }
      case 'task': {
        if (!data.name.trim()) return shake(f.name);
        const t = { name: data.name.trim(), time: data.time || '07:00', desc: data.desc.trim() };
        const ex = S.tasks.find((x) => x.id === f.dataset.id);
        if (ex) Object.assign(ex, t); else S.tasks.push({ id: uid(), ...t });
        save(); sheet.close(); render(); return;
      }
      case 'gymday': {
        const g = S.gym[+f.dataset.day];
        const names = data.ex.split('\n').map((s) => s.trim()).filter(Boolean);
        g.title = data.title.trim() || (names.length ? 'Workout' : 'Rest');
        g.exercises = names.map((name) => g.exercises.find((e) => e.name === name) || { id: uid(), name }); // keep ids so history survives edits
        save(); sheet.close(); render(); return;
      }
      case 'feedback': {
        day().feedback = { intensity: +data.intensity, feeling: data.feeling, notes: data.notes.trim() };
        save(); sheet.close(); render(); toast('Feedback saved.', 'success'); return;
      }
      case 'profile': {
        const u = S.user, age = Calc.num(data.age), h = Calc.num(data.height), steps = Calc.num(data.stepGoal);
        if (!data.name.trim()) return shake(f.name);
        if (!(age >= 13 && age <= 100)) return shake(f.age);
        if (!(h >= 120 && h <= 230)) return shake(f.height);
        if (!(steps >= 1000 && steps <= 50000)) return shake(f.stepGoal);
        if (data.goal !== 'maintain') {
          const g = Calc.num(data.goalKg), wk = Calc.num(data.weeks), key = data.goal === 'lose' ? 'lossKg' : 'gainKg';
          if (!(g > 0)) return shake(f.goalKg);
          if (!(wk >= 1 && wk <= 104)) return shake(f.weeks);
          // A new target restarts the clock from today's weight.
          if (u.goal !== data.goal || g !== u[key] || wk !== u.weeks) Object.assign(u, { [key]: g, weeks: wk, startWeight: currentWeight(), goalSetAt: today() });
        }
        Object.assign(u, { name: data.name.trim(), sex: data.sex, age, height: h, goal: data.goal, stepGoal: Math.round(steps) });
        save(); render(); toast('Profile saved. Targets recalculated.', 'success'); return;
      }
    }
  });

  window.addEventListener('hashchange', () => render());
  // Installable app, offline shell, and the place notifications are shown from.
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

  (async function boot() {
    try {
      api('GET', '/api/auth/config').then((c) => { googleOn = !!c.body.google; if (!S) renderAuth(); }).catch(() => {});
      const failed = new URLSearchParams(location.search).get('login') === 'google-failed';
      if (failed) history.replaceState(null, '', location.pathname + location.hash);
      const r = await api('GET', '/api/me');
      if (r.status === 200) { me = r.body.user; localStorage.setItem('ritual.returning', '1'); await loadState(); }
      if (failed) setTimeout(() => toast('Google sign-in did not finish. Try again.', 'error'), 300);
    } catch {
      auth.hidden = false;
      auth.innerHTML = `<div class="card" style="text-align:center"><img class="logo" src="assets/logo.webp" alt="" width="64" height="64">
        <h1 style="font-size:28px">Can't reach RITUAL</h1><p class="muted" style="margin:8px 0 20px">Check your connection, then try again.</p>
        <button class="btn" data-act="reload">Try again</button></div>`;
      return;
    }
    render();
  })();
})();
