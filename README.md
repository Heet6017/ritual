<p align="center">
  <img src="assets/logo.webp" width="96" height="96" alt="RITUAL app icon">
</p>

<h1 align="center">RITUAL</h1>
<p align="center"><b>Your body. Your habits. Your progress.</b><br>
A fitness and habit tracker that rewards consistency over perfection.</p>

<p align="center"><a href="https://ritual-production-ef5c4f0b.up.railway.app"><b>Try it live →</b> ritual-production-ef5c4f0b.up.railway.app</a></p>

<p align="center">
  <img alt="Node 22.13+" src="https://img.shields.io/badge/node-%3E%3D22.13-2e7d4f">
  <img alt="No frontend framework" src="https://img.shields.io/badge/frontend-vanilla%20JS-1f6b72">
  <img alt="Tests" src="https://img.shields.io/badge/tests-14%20passing-2e7d4f">
  <img alt="Licence MIT" src="https://img.shields.io/badge/licence-MIT-64666c">
</p>

<p align="center">
  <img src="docs/screenshots/today-light.jpg" width="49%" alt="Today dashboard in light mode: day score ring, calories, steps and routine progress, BMI scale">
  <img src="docs/screenshots/today-dark.jpg" width="49%" alt="The same dashboard in dark mode">
</p>

---

## Why RITUAL

Most people do not quit fitness because one day went badly. They quit because one bad day *feels* like failure, and their calorie log, workout plan and habit list live in three different apps that never agree.

RITUAL puts body metrics, food, workouts and daily routines on one dashboard, and it is built around one rule:

> **3 out of 5 is better than 0 out of 5.** You don't have to win every day. You just have to keep showing up.

Partial days still score, streaks survive imperfect days, and every screen tells you what to do next rather than what you did wrong.

## Features

### Body and goals
- **Personal calorie plan** from height, weight, age, sex and goal (lose fat, build muscle, maintain), using the Mifflin-St Jeor equation.
- **Your own one-time setup:** after signup you build your daily routine (tasks and times) and a 6-day gym plan (Sunday rest). Nothing is pre-filled.
- **Calories that follow your deadline:** a shorter timeline gives a bigger deficit or surplus, with activity taken from your training days. Intake never drops below 1,200 kcal (1,500 for men), muscle-gain surplus stays at 150-700 kcal, and fast plans are flagged as aggressive with the honest timeline.
- **BMI dashboard:** current value, category, a scale with your position, and change since you started.
- **Weight trend** chart from your weigh-ins.

### Daily tracking
- **Food log** for breakfast, lunch, dinner and snacks, with totals and calories left.
- **Steps and workouts**, with a weekly gym planner (Chest + Cardio on Monday, Legs on Wednesday...) and per-exercise check-offs.
- **Workout feedback:** intensity (1-10) and how the session felt, which feeds a progress outlook.
- **Day score (0-100)** that gives partial credit for every area.

### Routines with real proof
- Build your own routine (6 AM walk, 7 AM exercise, 10 AM study...).
- A task only counts when you add **photo proof**, and the proof is **checked automatically on the server** (see below).
- Workout tasks need no photo: they tick themselves when today's Gym session is done.
- Per-task streaks, an overall streak, and an average streak.

### Daily briefing you can share
- A plain-language summary of the day.
- **Effect on your body:** an estimate of today's weight change in grams and BMI change, from calories eaten versus burned (resting, steps, workout), plus "if every day looked like this" for 30 days.
- A **share card** (1080x1350) with activity rings, stat tiles and a weekly score chart, ready for Instagram, X or WhatsApp through the phone's share sheet.

<p align="center">
  <img src="docs/screenshots/share-card.jpg" width="49%" alt="Daily briefing share card with calorie, step and routine rings around a day score of 85, stat tiles and a weekly bar chart">
  <img src="docs/screenshots/body-effect.jpg" width="49%" alt="Effect on your body section showing -88 g and -0.03 BMI for the day, calories eaten versus burned, and a 30-day projection">
</p>

### Accounts and sync
- Sign up and sign in; data syncs across devices.
- Edits save in the background; if two devices edit at once, changes are merged by day instead of being overwritten.
- Export everything as JSON, or delete the account and all its data.

### Design
- Apple-inspired interface with a self-hosted **Satoshi** typeface, warm off-white and deep graphite themes, and Morning Glory as the brand colour.
- **Light, dark and automatic** themes; switching reveals the new theme in a circle from the button you pressed.
- Colour carries meaning only: **green = on track, red = needs attention**.
- Motion built on animation principles (squash and stretch on check-offs, anticipation on presses, staged entrances, springs with follow-through), all disabled when the device asks for reduced motion.
- Built with UX laws in mind: 44 px+ touch targets (Fitts), five tabs and at most three tips (Hick, Miller), responses under 400 ms (Doherty), forgiving number inputs such as "72,5" (Postel).

## The proof verification layer

Proof is what makes a routine streak mean something. Every photo goes through four free checks on the server, with no paid API involved:

| Check | How |
|---|---|
| **Taken today** | The app reads the photo's capture date (EXIF) before compressing it; photos from other days are refused. |
| **Not blank** | Near-empty or black images are rejected by measuring pixel variation. |
| **Not reused** | Each accepted photo gets a 64-bit perceptual fingerprint (dHash). A new photo within 6 bits of an old one is refused, even after resizing or recompression. |
| **Shows the task** | **CLIP**, an open-source vision model, runs locally and compares the photo with what the task should look like ("a fitness band showing steps", "a plate of food") and with junk ("a meme", "a logo", "a blank image"). It passes only if the best match is a task description. |

The server is the authority: it records every verdict, and when the app saves, any proof the server did not verify is removed. Editing the app's data by hand cannot fake a completed task.

An optional mode (`RITUAL_VERIFIER=claude`) sends proof photos to Anthropic's Claude API instead, for much more detailed judgement (for example, reading the number on a step counter).

## How AI is used

**Inside the product**
- **CLIP (open-source, runs on the server):** zero-shot image classification for proof checks, through Transformers.js and ONNX Runtime. No data leaves the server and no per-photo cost.
- **Claude API (optional):** a stricter verifier that returns a structured verdict (verified, confidence, reason) and ignores instructions written inside photos.

**In building it**
RITUAL was built by me with **Claude Code** as an AI pair programmer. I set the product vision, the feature set, the design language and its constraints, and made each product call along the way (dark mode, red/green feedback, a free verification layer, gym-linked routines, the share card). Claude Code wrote and refactored the code to that direction, ran the tests, and checked each change in a browser. Every feature here went through that loop of direction, implementation and verification.

## Tech stack

| Layer | Choice | Why |
|---|---|---|
| Frontend | Vanilla JavaScript, HTML, CSS custom properties | No framework, no build step; loads fast and works anywhere |
| Typography | Satoshi, self-hosted WOFF2 (about 100 KB) | Premium feel without calling a third-party font CDN |
| Backend | Node.js `node:http` | One small server for both the site and the JSON API |
| Database | SQLite through libSQL: a local file in development, Turso (free cloud SQLite) in production | Same SQL everywhere; the free cloud database survives redeploys |
| Auth | scrypt password hashing, HttpOnly session cookies | Built-in `node:crypto`, no auth service needed |
| Proof AI | Transformers.js + CLIP ViT-B/32 (quantized ONNX) | Free and local |
| Optional AI | Anthropic SDK (`@anthropic-ai/sdk`) | Higher-accuracy proof checks |
| Tests | `node:test` | Built in, no test framework to install |

## By the numbers

- **About 2,700 lines** of code: 2,200 in the 7 core files, the rest in pages and tests. **No frontend dependencies** and **2 runtime packages** on the server.
- **14 automated tests**, including signup and login, oversized-image (decompression bomb) rejection, sync conflicts, CSRF and private-file protection, proof enforcement, duplicate detection and the calorie maths.
- **Proof check:** 0.2-0.6 s per photo on a normal CPU after a one-time 149 MB model download.
- **Calibration:** 12 of 12 invalid test images (logos, screenshots, blank images) rejected. Accuracy on genuine proof photos still needs measuring with real users.
- **Share card:** 1080x1350 PNG, the 4:5 size the major social apps show without cropping.

## Security

- Passwords hashed with scrypt; session tokens stored only as SHA-256 hashes; cookies are HttpOnly and SameSite=Lax.
- Strict Content-Security-Policy with no inline scripts; every user string is escaped before it reaches the page.
- Cross-site requests blocked by requiring JSON and checking the Origin header.
- Only public files are served; server code, the database and tests return 404.
- Rate limits on sign-in and on proof checks; oversized images are refused from the JPEG header before decoding.

## Run it locally

Requires **Node.js 22.13 or newer**.

```bash
git clone https://github.com/Heet6017/ritual.git
cd ritual
npm install
npm start          # http://localhost:3000
npm test
```

The first proof check downloads the CLIP model (about 149 MB) into `data/models/`; after that everything runs offline.

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | Port to listen on |
| `DB_FILE` | `data/ritual.db` | SQLite database file |
| `COOKIE_SECURE` | off | Set to `1` in production behind HTTPS |
| `TRUST_PROXY` | off | Set to `1` behind a hosting proxy (Railway, Render...) so rate limits see real visitor addresses |
| `MODEL_DIR` | `data/models` | Where the CLIP model is cached; point it at a persistent disk in production |
| `DB_URL` | local file | `libsql://...` for a Turso database (with `DB_AUTH_TOKEN`) |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `PUBLIC_URL` | off | Turn on Google Sign-In |
| `RITUAL_VERIFIER` | local | Set to `claude` to use the Claude API for proof checks (needs `ANTHROPIC_API_KEY`) |

## Project structure

```
index.html, app.html        Public site and the app shell
js/app.js                   App: screens, sync, proof flow, share card
js/calc.js                  Calorie, BMI, streak, score and body-effect maths
js/theme.js                 Light / dark / automatic theme
css/app.css                 Design system
server/server.js            HTTP server, API, auth, proof enforcement
server/local-check.js       Free proof checks: CLIP, fingerprint, blank detection
server/verify.js            Optional Claude API verifier
test/                       Automated tests
```

## Roadmap

- Password reset by email
- Health data import (Apple Health, Google Fit) to fill in steps automatically
- Store proof photos in object storage instead of inside the state record
- Push reminders at each routine's scheduled time

## Disclaimer

RITUAL gives general fitness estimates, not medical advice. Talk to a doctor or registered dietitian before major changes to diet or exercise.

## Licence

[MIT](LICENSE) © 2026 HEET PATEL
