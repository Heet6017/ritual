// Run: node --test test/   (no model download: CLIP scores are faked)
const { test } = require('node:test');
const assert = require('node:assert');
const { createLocalVerifier, labelsFor, distance } = require('../server/local-check.js');

const fake = (best, rest) => async (buf, labels) => labels.map((label) => ({ label, score: label === best ? 0.9 : rest / (labels.length - 1) })).sort((a, b) => b.score - a.score);

test('labels follow the task, and junk labels are always present', () => {
  const { pos, neg } = labelsFor('Morning walk', 'band screenshot');
  assert.ok(pos.some((l) => /steps/.test(l)) && pos.some((l) => /Morning walk/.test(l)));
  assert.ok(neg.some((l) => /blank/.test(l)));
});

test('passes only when the best match is a task label', async () => {
  const pos = labelsFor('Breakfast', '').pos[0];
  const ok = await createLocalVerifier({ classify: fake(pos, 0.1) })({ taskName: 'Breakfast', imageBase64: 'QQ==' });
  assert.strictEqual(ok.verified, true);
  const junk = await createLocalVerifier({ classify: fake('a logo or app icon', 0.1) })({ taskName: 'Breakfast', imageBase64: 'QQ==' });
  assert.strictEqual(junk.verified, false);
  assert.match(junk.reason, /logo/);
});

test('fingerprint distance counts differing bits', () => {
  assert.strictEqual(distance('ffffffffffffffff', 'ffffffffffffffff'), 0);
  assert.strictEqual(distance('ffffffffffffffff', 'fffffffffffffff0'), 4);
});

test('oversized images are refused before decoding (decompression bomb guard)', async () => {
  const { inspect, jpegSize } = require('../server/local-check.js');
  const sharp = require('sharp');
  const small = await sharp({ create: { width: 8, height: 6, channels: 3, background: '#3a7' } }).jpeg().toBuffer();
  assert.deepStrictEqual(jpegSize(small), { w: 8, h: 6 });
  // Same tiny file, but the header now claims 30000 x 30000 pixels.
  const bomb = Buffer.from(small);
  const sof = bomb.indexOf(Buffer.from([0xff, 0xc0]));
  bomb.writeUInt16BE(30000, sof + 5); bomb.writeUInt16BE(30000, sof + 7);
  await assert.rejects(inspect(bomb), { status: 422 });
  assert.strictEqual(jpegSize(Buffer.from('not a jpeg')), null);
  assert.strictEqual(jpegSize(Buffer.alloc(0)), null);
});
