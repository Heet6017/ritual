// Run: node --test test/   (no real push service: only the scheduling rules are tested here)
const { test } = require('node:test');
const assert = require('node:assert');
const { due, localParts } = require('../server/push.js');

const state = {
  user: { name: 'A' },
  tasks: [{ id: 'w', name: 'Morning walk', time: '06:30' }, { id: 'g', name: 'Gym session', time: '18:00' }],
  gym: [{ title: 'Push', exercises: [{ id: 'e1', name: 'Bench' }, { id: 'e2', name: 'Dips' }] }, ...Array(5).fill({ title: 'Pull', exercises: [{ id: 'x' }] }), { title: 'Rest', exercises: [] }],
  days: {},
};
const L = (hm, extra = {}) => ({ day: '2026-12-07', hm, dow: 0, ...extra }); // a Monday

test('local time comes from the device time zone', () => {
  assert.deepStrictEqual(localParts(new Date('2026-12-07T01:00:00Z'), 'Asia/Kolkata'), { day: '2026-12-07', hm: '06:30', dow: 0 });
});

test('routine, gym, streak and evening reminders fire at the right minute only', () => {
  assert.deepStrictEqual(due(state, L('06:30')).map((n) => n.title), ['Morning walk']);
  assert.match(due(state, L('18:00'))[0].body, /Push/);
  assert.deepStrictEqual(due(state, L('07:00')).map((n) => n.title), ['Push today']);
  assert.deepStrictEqual(due(state, L('20:00')).map((n) => n.type), ['streak']);
  assert.deepStrictEqual(due(state, L('21:00')).map((n) => n.type), ['evening']);
  assert.deepStrictEqual(due(state, L('12:34')), []);
});

test('done tasks, rest days and turned-off types stay quiet', () => {
  const done = { ...state, days: { '2026-12-07': { proofs: { w: { img: '' } }, done: { e1: true, e2: true } } } };
  assert.deepStrictEqual(due(done, L('06:30')), []);              // walk proved
  assert.deepStrictEqual(due(done, L('18:00')), []);              // gym finished
  assert.deepStrictEqual(due(done, L('20:00')), []);              // something done, streak safe
  assert.deepStrictEqual(due(state, L('07:00', { dow: 6 })), []); // Sunday rest
  const off = { ...state, user: { name: 'A', notify: { routine: false, evening: false } } };
  assert.deepStrictEqual(due(off, L('06:30')), []);
  assert.deepStrictEqual(due(off, L('21:00')), []);
});
