'use strict';
/* Free proof checking that runs on this server: no API, no per-photo cost.
   - inspect(): decodes the photo, measures how blank it is, and makes a 64-bit fingerprint (dHash) to catch reused photos.
   - createLocalVerifier(): CLIP (open model, runs locally) compares the photo with what the task should look like and with junk. */
const path = require('node:path');

const MODEL = 'Xenova/clip-vit-base-patch32';
const PASS = 0.5; // share of CLIP's probability that must land on "looks like the task" labels

let tfP = null, clfP = null;
const tf = () => (tfP ??= import('@huggingface/transformers').then((m) => {
  // Weights download once, then stay local. MODEL_DIR lets hosts keep them on a persistent disk.
  m.env.cacheDir = process.env.MODEL_DIR || path.join(__dirname, '..', 'data', 'models');
  return m;
}));
const classifier = () => (clfP ??= tf().then((m) => m.pipeline('zero-shot-image-classification', MODEL, { dtype: 'q8' })));

const MAX_SIDE = 4096; // the app uploads at most 640 px; anything far larger is refused before decoding

// Width and height from a JPEG's frame header, without decoding pixels. Null if not a readable JPEG.
function jpegSize(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  for (let o = 2; o + 9 < buf.length;) {
    if (buf[o] !== 0xff) return null;
    const m = buf[o + 1];
    if (m === 0xd8 || (m >= 0xd0 && m <= 0xd7) || m === 0x01 || m === 0xff) { o += m === 0xff ? 1 : 2; continue; }
    // SOF0-SOF15 carry the frame size; C4 (Huffman), C8 and CC (arithmetic) share the range but are not frames.
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { h: buf.readUInt16BE(o + 5), w: buf.readUInt16BE(o + 7) };
    o += 2 + buf.readUInt16BE(o + 2);
  }
  return null;
}

async function decode(buf) {
  // Guard against decompression bombs: a small file can declare huge dimensions and exhaust memory when decoded.
  const size = jpegSize(buf);
  if (!size || !size.w || !size.h || size.w > MAX_SIDE || size.h > MAX_SIDE) {
    throw Object.assign(new Error('That image could not be read. Try a different photo.'), { status: 422 });
  }
  const { RawImage } = await tf();
  return RawImage.fromBlob(new Blob([buf], { type: 'image/jpeg' }));
}

async function inspect(buf) {
  const img = await decode(buf);
  const g = await img.clone().grayscale().resize(9, 8);
  let bits = 0n;
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) bits = (bits << 1n) | (g.data[y * 9 + x] < g.data[y * 9 + x + 1] ? 1n : 0n);
  const s = await img.clone().grayscale().resize(64, 64); // small enough to be fast, large enough that busy images don't average out to flat grey
  const mean = s.data.reduce((a, v) => a + v, 0) / s.data.length;
  const std = Math.sqrt(s.data.reduce((a, v) => a + (v - mean) ** 2, 0) / s.data.length);
  return { hash: bits.toString(16).padStart(16, '0'), std };
}

// Number of differing bits between two fingerprints; 0-6 means the same picture, even after resizing or recompression.
function distance(a, b) {
  let x = BigInt('0x' + a) ^ BigInt('0x' + b), n = 0;
  while (x) { n += Number(x & 1n); x >>= 1n; }
  return n;
}

// What good proof tends to look like, by task keyword. Unknown tasks fall back to the task's own words.
const SCENES = [
  [/walk|run|jog|step|cardio|hike|cycle|bike|swim/i, ['a screenshot of a fitness app showing steps or distance', 'a smartwatch or fitness band screen', 'a photo taken outdoors on a walk or run', 'a treadmill or running track']],
  [/gym|exercise|workout|lift|train|yoga|push|squat|chest|back|leg|shoulder|bicep|tricep|abs|stretch/i, ['a photo inside a gym', 'gym equipment such as dumbbells, a barbell or machines', 'a workout app or fitness tracker screen', 'a person exercising or stretching', 'a yoga mat']],
  [/breakfast|lunch|dinner|meal|eat|food|snack|protein|cook|diet/i, ['a photo of a plate of food', 'a meal on a table', 'a bowl of food or a drink', 'cooking in a kitchen']],
  [/study|read|book|work|code|focus|learn|class|homework|write|journal|plan/i, ['an open book or handwritten notes', 'a laptop or computer screen with work on it', 'a desk with study or work materials', 'a timer or focus app screen', 'a notebook or planner']],
  [/sleep|night|bed|meditat|wind|relax|skincare|brush/i, ['a bedroom or bed at night', 'a meditation or sleep app screen', 'a calm room with dim lights', 'skincare products or a toothbrush in a bathroom']],
  [/water|hydrat|drink/i, ['a glass or bottle of water']],
];
const JUNK = ['a blank or completely black image', 'an image of a single solid colour', 'an internet meme or cartoon', 'a screenshot of a website, chat or settings page', 'a logo or app icon', 'a photo of a plain wall or floor', 'a random object with no activity'];

function labelsFor(taskName, taskDesc) {
  const text = `${taskName} ${taskDesc || ''}`;
  const pos = SCENES.filter(([re]) => re.test(text)).flatMap(([, l]) => l);
  pos.push(`a photo showing: ${taskName.slice(0, 60)}`);
  return { pos: [...new Set(pos)], neg: JUNK };
}

function createLocalVerifier({ classify } = {}) {
  return async function verify({ taskName, taskDesc, imageBase64 }) {
    const buf = Buffer.from(imageBase64, 'base64');
    const { pos, neg } = labelsFor(taskName, taskDesc);
    let scores;
    try {
      scores = classify ? await classify(buf, [...pos, ...neg]) : await (await classifier())(await decode(buf), [...pos, ...neg]);
    } catch (e) {
      console.error('local-check:', e.message);
      throw Object.assign(new Error('Proof checking is starting up. Try again in a moment.'), { status: 503 });
    }
    const posSet = new Set(pos);
    const mass = scores.filter((s) => posSet.has(s.label)).reduce((a, s) => a + s.score, 0);
    const top = scores[0];
    // Both must hold: most of the probability on task labels, and the single best match is a task label (not junk).
    const verified = mass >= PASS && posSet.has(top.label);
    const reason = verified
      ? `Looks like ${top.label.replace(/^a (photo|screenshot) (of|showing:?) /, '').replace(/^an? /, '')}.`
      : posSet.has(top.label) ? 'Not clear enough to count. Try a closer, clearer photo of the activity.'
        : `This looks like ${top.label.replace(/^an? /, '')}, not the task. Try a photo of the activity or a fitness app screenshot.`;
    return { verified, confidence: Math.round((verified ? mass : 1 - mass) * 100) / 100, reason: reason.slice(0, 200), model: `local:${MODEL}` };
  };
}

// Warm the model in the background so the first proof check is not slow.
function warm() { classifier().catch((e) => console.error('local-check: model load failed:', e.message)); }

module.exports = { inspect, distance, createLocalVerifier, labelsFor, warm, jpegSize, MODEL, PASS };
