// Run: node test/calc.test.js
const assert = require('assert');
const C = require('../js/calc.js');

assert.strictEqual(C.num('72,5 kg'), 72.5);
assert.strictEqual(C.num(' 8 000 '), 8000);
assert.strictEqual(C.bmi(70, 175), 22.9);
assert.strictEqual(C.bmiCategory(22.9), 'Healthy');
assert.strictEqual(C.bmiCategory(30), 'Obese');

const base = { sex: 'male', age: 30, heightCm: 178, weightKg: 82 };
const m = C.plan({ ...base, goal: 'maintain' });
assert.strictEqual(m.tdee, Math.round((820 + 1112.5 - 150 + 5) * 1.375));
assert.strictEqual(m.target, m.tdee);
assert.strictEqual(C.plan({ ...base, goal: 'build' }).target, m.tdee + 300);

const l = C.plan({ ...base, goal: 'lose', lossKg: 6, weeks: 12 }); // 550 kcal/day wanted
assert.strictEqual(l.deficit, 550);
assert.strictEqual(l.capped, false);
const fast = C.plan({ ...base, goal: 'lose', lossKg: 10, weeks: 4 }); // wants 2750; 1500 kcal floor caps it at tdee-1500
assert.strictEqual(fast.target, 1500);
assert.strictEqual(fast.deficit, fast.tdee - 1500);
assert.ok(fast.capped && fast.estWeeks === 11.6);

assert.strictEqual(C.addDays('2026-03-01', -1), '2026-02-28');
const set = new Set(['2026-11-27', '2026-11-28']);
assert.strictEqual(C.streak(set, '2026-11-29'), 2); // today not done yet keeps streak
assert.strictEqual(C.streak(set, '2026-11-30'), 0);

assert.strictEqual(C.dayScore({ kcal: 2000, target: 2000, steps: 8000, stepGoal: 8000, exDone: 2, exTotal: 2, tasksDone: 5, tasksTotal: 5, weighed: true }), 100);
assert.strictEqual(C.dayScore({ kcal: 0, target: 2000, steps: 0, exDone: 0, exTotal: 0, tasksDone: 3, tasksTotal: 5 }), 15);

assert.ok(Math.abs(C.trend([{ d: '2026-11-01', kg: 80 }, { d: '2026-11-11', kg: 79 }]) + 0.1) < 1e-9);
// Activity comes from the gym plan: 6 training days = 1.56.
assert.ok(Math.abs(C.activityFor(6) - 1.56) < 1e-9);
assert.strictEqual(C.activityFor(0), 1.2);
// A short timeline gets a bigger deficit (beyond 1,000 kcal, flagged aggressive), but never below the floor.
const big = { sex: 'male', age: 30, heightCm: 180, weightKg: 120, goal: 'lose', activity: C.activityFor(6) };
const fastLoss = C.plan({ ...big, lossKg: 8, weeks: 5 });    // wants 1,760 kcal/day; floor allows up to 1,901
assert.strictEqual(fastLoss.deficit, 1760);
assert.ok(fastLoss.aggressive && !fastLoss.capped && fastLoss.target >= 1500);
const tooFast = C.plan({ ...big, lossKg: 20, weeks: 2 });     // wants 11,000/day: held at the 1,500 kcal floor
assert.strictEqual(tooFast.target, 1500);
assert.ok(tooFast.capped);
// Muscle gain: surplus follows the timeline, between 150 and 700 kcal.
const gain = { ...big, goal: 'build' };
assert.strictEqual(C.plan({ ...gain, gainKg: 2, weeks: 10 }).surplus, 220);
const fastGain = C.plan({ ...gain, gainKg: 5, weeks: 4 });
assert.ok(fastGain.surplus === 700 && fastGain.capped && fastGain.aggressive);

const burn = C.dayBurn({ bmr: 1800, kg: 80, steps: 10000, workoutDone: 1, intensity: 6 });
assert.deepStrictEqual(burn, { base: 2160, walk: 400, workout: 306, total: 2866 });
assert.strictEqual(C.dayBurn({ bmr: 1800, kg: 80 }).total, 2160); // rest day, no steps
const eff = C.bodyEffect({ eaten: 2096, burned: 2866, kg: 80, heightCm: 180 }); // 770 kcal deficit = 100 g
assert.deepStrictEqual([eff.balance, eff.grams, eff.dBmi, eff.month, eff.bmi30], [-770, -100, -0.03, -3, 23.8]);
console.log('calc: all checks passed');
