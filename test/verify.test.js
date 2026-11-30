// Run: node --test test/   (no network: the SDK client is faked)
const { test } = require('node:test');
const assert = require('node:assert');
const { createVerifier, MODEL } = require('../server/verify.js');

const fakeClient = (reply, seen = {}) => ({ beta: { messages: { create: async (req) => { seen.req = req; if (reply instanceof Error) throw reply; return reply; } } } });
const ok = (obj, extra = {}) => ({ model: MODEL, stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: JSON.stringify(obj) }], ...extra });

test('sends image, task text, schema and fallback, and parses the verdict', async () => {
  const seen = {};
  const verify = createVerifier({ client: fakeClient(ok({ verified: true, confidence: 1.7, reason: 'Step count screen, 8,200 steps.' }), seen) });
  const v = await verify({ taskName: 'Morning walk', taskDesc: 'band screenshot', imageBase64: 'QUJD' });
  assert.deepStrictEqual({ verified: v.verified, confidence: v.confidence }, { verified: true, confidence: 1 }); // clamped to 0..1
  const r = seen.req;
  assert.strictEqual(r.model, 'claude-opus-5-5');
  assert.strictEqual(r.fallbacks, 'default');
  assert.deepStrictEqual(r.betas, ['server-side-fallback-2026-07-01']);
  assert.strictEqual(r.output_config.format.type, 'json_schema');
  assert.strictEqual(r.messages[0].content[0].source.data, 'QUJD');
  assert.match(r.messages[0].content[1].text, /Morning walk/);
});

test('refusal becomes a polite rejection, bad output becomes an error', async () => {
  const refused = await createVerifier({ client: fakeClient({ model: MODEL, stop_reason: 'refusal', content: [] }) })({ taskName: 'x', imageBase64: 'QQ==' });
  assert.strictEqual(refused.verified, false);
  await assert.rejects(createVerifier({ client: fakeClient(ok({}, { content: [{ type: 'text', text: 'not json' }] })) })({ taskName: 'x', imageBase64: 'QQ==' }), { status: 502 });
  await assert.rejects(createVerifier({ client: fakeClient(ok({}, { stop_reason: 'max_tokens' })) })({ taskName: 'x', imageBase64: 'QQ==' }), { status: 502 });
});

test('missing credentials fail closed with a clear 503', async () => {
  const noAuth = createVerifier({ client: fakeClient(new Error('Could not resolve authentication method.')) });
  await assert.rejects(noAuth({ taskName: 'x', imageBase64: 'QQ==' }), { status: 503, message: /not set up/ });
});
