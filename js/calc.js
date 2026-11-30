/* RITUAL core math. Pure functions, shared by the app and the Node self-check (test/calc.test.js). */
(function (root) {
  const KCAL_PER_KG = 7700;
  const ACTIVITY = 1.375;     // default when no training plan is known ("lightly active")
  const AGGRESSIVE = 1000;    // kcal/day deficit above which the plan is flagged as aggressive
  const MAX_SURPLUS = 700;    // more than this mostly adds fat, not muscle
  const MIN_SURPLUS = 150;

  // Activity multiplier from the weekly gym plan: 1.2 sedentary, plus 0.06 per training day (6 days = 1.56).
  const activityFor = (trainingDays) => 1.2 + 0.06 * Math.max(0, Math.min(7, trainingDays));

  const pad = (n) => String(n).padStart(2, '0');
  const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const addDays = (key, n) => { const d = new Date(key + 'T12:00:00'); d.setDate(d.getDate() + n); return dayKey(d); };

  // Lenient input: accepts "72,5", "72.5 kg", " 8 000 ".
  function num(v) {
    if (v == null) return NaN;
    return parseFloat(String(v).replace(/\s/g, '').replace(',', '.').replace(/[^\d.\-]/g, ''));
  }

  function bmi(kg, cm) { const m = cm / 100; return Math.round((kg / (m * m)) * 10) / 10; }
  function bmiCategory(b) { return b < 18.5 ? 'Underweight' : b < 25 ? 'Healthy' : b < 30 ? 'Overweight' : 'Obese'; }

  // Mifflin-St Jeor
  function bmr({ sex, age, heightCm, weightKg }) {
    return 10 * weightKg + 6.25 * heightCm - 5 * age + (sex === 'male' ? 5 : -161);
  }

  const r1 = (n) => Math.round(n * 10) / 10, r2 = (n) => Math.round(n * 100) / 100;

  // Daily calories for the goal. A shorter timeline means a bigger deficit or surplus, within safety limits:
  // intake never drops below 1,200 kcal (women) / 1,500 kcal (men), and a muscle-gain surplus stays at 150-700 kcal.
  function plan(p) {
    const tdee = Math.round(bmr(p) * (p.activity || ACTIVITY));
    const days = Math.max(7, (p.weeks || 12) * 7);
    if (p.goal === 'maintain') return { tdee, target: tdee };
    if (p.goal === 'build') {
      const wanted = p.gainKg ? (p.gainKg * KCAL_PER_KG) / days : 300;
      const surplus = Math.round(Math.min(MAX_SURPLUS, Math.max(MIN_SURPLUS, wanted)));
      const estDays = p.gainKg ? Math.ceil((p.gainKg * KCAL_PER_KG) / surplus) : null;
      return { tdee, target: tdee + surplus, surplus, weeklyKg: r2((surplus * 7) / KCAL_PER_KG), estWeeks: estDays ? r1(estDays / 7) : null, capped: wanted > MAX_SURPLUS, aggressive: surplus > 500 };
    }
    const floor = p.sex === 'male' ? 1500 : 1200;
    const wanted = ((p.lossKg || 0) * KCAL_PER_KG) / days;
    const deficit = Math.max(0, Math.min(wanted, tdee - floor));
    const estDays = deficit > 0 ? Math.ceil(((p.lossKg || 0) * KCAL_PER_KG) / deficit) : null;
    return {
      tdee,
      target: Math.round(tdee - deficit),
      deficit: Math.round(deficit),
      estWeeks: estDays ? r1(estDays / 7) : null,
      weeklyKg: r2((deficit * 7) / KCAL_PER_KG),
      weeklyLossKg: r2((deficit * 7) / KCAL_PER_KG),
      capped: deficit < wanted - 1,
      aggressive: deficit > AGGRESSIVE,
    };
  }

  // Consecutive days in `set` ending today, or yesterday if today is not done yet.
  function streak(set, today) {
    let k = set.has(today) ? today : addDays(today, -1);
    let n = 0;
    while (set.has(k)) { n++; k = addDays(k, -1); }
    return n;
  }

  // 0..100. Partial credit everywhere: 3 of 5 still scores.
  function dayScore({ kcal, target, steps, stepGoal, exDone, exTotal, rest, tasksDone, tasksTotal, weighed }) {
    let cal = 0;
    if (kcal > 0 && target > 0) { const d = Math.abs(kcal - target) / target; cal = d <= 0.1 ? 25 : d <= 0.25 ? 15 : 5; }
    const st = Math.min(1, (steps || 0) / (stepGoal || 8000)) * 20;
    const wk = rest ? 20 : exTotal ? (exDone / exTotal) * 20 : 0;
    const rt = tasksTotal ? (tasksDone / tasksTotal) * 25 : 0;
    return Math.round(cal + st + wk + rt + (weighed ? 10 : 0));
  }

  // Least-squares slope in kg/day over [{d, kg}]
  function trend(weights) {
    if (weights.length < 2) return 0;
    const t0 = new Date(weights[0].d + 'T12:00:00');
    const xs = weights.map((w) => (new Date(w.d + 'T12:00:00') - t0) / 864e5);
    const ys = weights.map((w) => w.kg);
    const mx = xs.reduce((a, b) => a + b) / xs.length, my = ys.reduce((a, b) => a + b) / ys.length;
    let n = 0, d = 0;
    xs.forEach((x, i) => { n += (x - mx) * (ys[i] - my); d += (x - mx) ** 2; });
    return d ? n / d : 0;
  }

  // Rough energy out for one day: resting (BMR x 1.2) + steps + workout.
  // shortcut: workout assumes a 45 min session with MET 3.35-6.5 from the 1-10 intensity; add a duration field if users want precision.
  function dayBurn({ bmr: rest, kg, steps = 0, workoutDone = 0, intensity = 6 }) {
    const base = rest * 1.2;
    const walk = steps * 0.0005 * kg;                       // about 0.04 kcal per step at 80 kg
    const workout = workoutDone * (3 + intensity * 0.35) * kg * 0.75;
    return { base: Math.round(base), walk: Math.round(walk), workout: Math.round(workout), total: Math.round(base + walk + workout) };
  }

  // What one day's energy balance does to weight and BMI, and the same day repeated for 30 days.
  function bodyEffect({ eaten, burned, kg, heightCm }) {
    const balance = eaten - burned, dKg = balance / KCAL_PER_KG, m2 = (heightCm / 100) ** 2;
    return {
      balance: Math.round(balance),
      grams: Math.round(dKg * 1000),
      dBmi: Math.round((dKg / m2) * 100) / 100,
      month: Math.round(dKg * 30 * 10) / 10,
      bmi30: Math.round(((kg + dKg * 30) / m2) * 10) / 10,
    };
  }

  const Calc = { KCAL_PER_KG, num, bmi, bmiCategory, bmr, plan, activityFor, streak, dayScore, trend, dayKey, addDays, dayBurn, bodyEffect };
  if (typeof module !== 'undefined') module.exports = Calc; else root.Calc = Calc;
})(this);
