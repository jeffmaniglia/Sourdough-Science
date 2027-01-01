import test from 'node:test';
import assert from 'node:assert/strict';
import { calculate, defaultRecipe, FLOURS, bulkHours, levainPeakHours, targetRise, calibrate, advise, autolyseMinutes, toWeights, fromWeights, blankWeights, fridgeGrowth, bakeTimeline, boilingF, bakePlan, pressureRatio, solveLevain, labelProtein, suggestTimeFix, asMade, madeRecipe, recipeChanges, applyChanges, factorValues, doughStages, currentStage, inOven, foldPlan, adaptRecipe, starterPace, recipeFromBake, levainActual } from '../public/calc.js';
import { BRANDS } from '../public/brands.js';

const near = (a, b, tol = 0.01) => assert.ok(Math.abs(a - b) <= tol, `${a} is not within ${tol} of ${b}`);
const recipe = (o = {}) => ({ ...defaultRecipe(), ...o });

test('weights add up and true hydration and salt include the levain', () => {
  for (const lh of [50, 100, 125]) {
    const r = recipe({ loaves: 2, hydration: 78, mixins: [{ name: 'Seeds', pct: 10 }], levain: { pct: 18, hydration: lh, ratio: 3, flour: 'rye' } });
    const c = calculate(r);
    const flour = c.flours.reduce((a, f) => a + f.weight, 0);
    near(flour + c.water + c.salt + c.levain.weight + c.mixins[0].weight, 1800);
    near((c.water + c.levain.water) / (flour + c.levain.flour) * 100, 78);
    near(c.salt / (flour + c.levain.flour) * 100, 2);
    near(c.levain.weight / flour * 100, 18);
    // the build really has the requested hydration, counting the 100% hydration seed
    const L = c.levain;
    near((L.feedWater + L.seed / 2) / (L.feedFlour + L.seed / 2) * 100, lh);
    assert.ok(L.feedWater > 0);
  }
});

test('baked weight target allows for baking loss', () => {
  near(calculate(recipe({ weightMode: 'baked', loafWeight: 850, bakeLoss: 15 })).doughWeight, 1000);
});

test('bulk model reproduces the published timetable within 16%', () => {
  const rows = { 66: [[20, 13, 14.5], [15, 14.5, 16.5], [10, 17, 18.5], [5, 18.5, 20]], 68: [[20, 12, 14], [15, 13.5, 15.5], [10, 15.5, 17.5], [5, 18, 19.5]],
    70: [[20, 11.5, 13], [15, 13, 15], [10, 15, 17], [5, 17.5, 19]], 72: [[20, 10.5, 11.5], [15, 12.5, 13.5], [10, 14, 15], [5, 16.5, 17.5]], 74: [[20, 8.5, 9.5], [15, 10.5, 11.5], [10, 12.5, 14], [5, 14, 15.5]] };
  for (const [t, rs] of Object.entries(rows)) for (const [s, h75, h100] of rs) {
    near(bulkHours(+t, s, 75) / h75, 1, 0.16);
    near(bulkHours(+t, s, 100) / h100, 1, 0.16);
  }
  near(bulkHours(80, 20, 30), 5.5, 0.5);
});

test('levain peaks match the 78°F feeding trials', () => {
  near(levainPeakHours(78, 1), 5, 1);
  assert.ok(levainPeakHours(78, 2) > 4 && levainPeakHours(78, 2) < 8);
  assert.ok(levainPeakHours(78, 4) > 8 && levainPeakHours(78, 4) < 12);
});

test('rise target falls as dough gets warmer', () => {
  assert.equal(targetRise(70), 75); assert.equal(targetRise(75), 50); assert.equal(targetRise(80), 30); assert.equal(targetRise(60), 100);
});

test('autolyse responds to flour', () => {
  const f = o => autolyseMinutes({ protein: 12, whole: 0, rye: 0, tempF: 74, ...o });
  assert.ok(f({ protein: 14 }) > f({ protein: 11 })); assert.ok(f({ whole: 100 }) > f({})); assert.equal(f({ rye: 80 }), 0);
});

test('water is held back only when salt goes in with the levain', () => {
  const a = calculate(recipe()), m = calculate(recipe({ saltAt: 'mix' }));
  assert.equal(a.reserve, 0); near(m.reserve, m.water * 0.05); near(a.water, m.water);
  assert.equal(calculate(recipe({ saltAt: undefined })).reserve, 0);
});

test('each stage lists exactly what goes in, and the mix adds up to the whole dough', () => {
  const keys = s => s.items.map(x => x.key), mixins = [{ name: 'Seeds', pct: 10 }];
  for (const saltAt of ['autolyse', 'mix']) {
    const c = calculate(recipe({ saltAt, mixins })), { autolyse, mix } = doughStages(c);
    near(mix.total, c.doughWeight); near(autolyse.items.find(x => x.key === 'water').weight, c.water - c.reserve);
    assert.deepEqual(keys(autolyse), ['flour', 'flour', 'water', ...(saltAt === 'mix' ? [] : ['salt'])]);
    assert.deepEqual(keys(mix), ['autolyse', 'levain', ...(saltAt === 'mix' ? ['water', 'salt'] : []), 'mixin']);
  }
  const c = calculate(recipe({ saltAt: 'mix', flours: [{ type: 'rye', pct: 100, protein: 9 }] })), rye = doughStages(c);
  assert.equal(rye.autolyse, null); near(rye.mix.total, c.doughWeight); assert.deepEqual(keys(rye.mix), ['flour', 'water', 'levain', 'salt']);
  assert.ok(!keys(doughStages(calculate(recipe({ salt: 0 }))).autolyse).includes('salt'));
});

test('a bake’s own oven settings change its bake time and not its recipe', () => {
  const plan = recipe({ altitudeFt: 5000, convection: false }), before = JSON.stringify(plan), k = o => calculate(asMade({ recipe: plan, ...o })).bake, base = k({});
  const same = k({ actual: { ovenF: base.ovenF } }); near(same.minutes, base.minutes); assert.equal(same.ovenF, base.ovenF);
  assert.ok(k({ actual: { ovenF: 500 } }).minutes < base.minutes && k({ actual: { ovenF: 425 } }).minutes > base.minutes);
  assert.equal(k({ actual: { ovenF: 425 } }).ovenF, 425);
  // The fan bakes faster at the same setting; left to the suggestion, the setting drops instead.
  assert.ok(k({ actual: { ovenF: 450 }, oven: { convection: true } }).minutes < k({ actual: { ovenF: 450 } }).minutes);
  const fan = k({ oven: { convection: true } }); assert.equal(fan.ovenF, base.ovenF - 25); near(fan.minutes, base.minutes);
  assert.ok(k({ oven: { vessel: 'open' } }).firstStage < base.firstStage);
  for (const ovenF of [45, 5000, null]) assert.deepEqual(k({ actual: { ovenF } }), base); // still being typed
  // Kept while the amounts entered can't be right.
  const p = toWeights(plan), bad = { flours: p.flours.map(f => ({ ...f, weight: 0 })), mixins: [], weights: blankWeights() };
  assert.equal(k({ used: bad, actual: { ovenF: 500 } }).ovenF, 500);
  assert.equal(JSON.stringify(plan), before); assert.deepEqual(recipeChanges(plan, asMade({ recipe: plan, actual: { ovenF: 500 }, oven: { vessel: 'open' } })), []);
});

test('the section that opens follows the next step that isn’t logged', () => {
  const t0 = Date.parse('2026-12-31T08:00:00Z'), H = 36e5, iso = h => new Date(t0 + h * H).toISOString();
  const at = (times, h, r = {}) => { const b = { recipe: recipe(r), date: '2026-12-31', planStart: iso(0), times: Object.fromEntries(Object.entries(times).map(([k, v]) => [k, iso(v)])), actual: {} }; return currentStage(bakeTimeline(b, undefined, t0 + h * H), t0 + h * H); };
  assert.equal(at({}, 0), 'levain');
  assert.equal(at({}, 30), 'levain'); // late, but still not logged
  assert.equal(at({ fed: 0 }, 1), 'autolyse');
  assert.equal(at({ fed: 0 }, 7.3), 'autolyse'); // due to have started, so it may be resting
  assert.equal(at({ fed: 0 }, 9), 'mix');
  assert.equal(at({ fed: 0, autolyse: 6 }, 6.1), 'mix'); // without waiting for the peak to be logged
  assert.equal(at({ fed: 0, autolyse: 6, peaked: 7 }, 7), 'mix');
  assert.equal(at({ fed: 0, mixed: 8 }, 8.01), 'folds');
  assert.equal(at({ fed: 0, mixed: 8 }, 8.2), 'folds'); assert.equal(at({ fed: 0, mixed: 8 }, 12), 'folds'); // until the last one is logged
  assert.equal(at({ fed: 0, mixed: 8, foldsEnd: 10 }, 10), null);
  assert.equal(at({ fed: 0, mixed: 8 }, 8.2, { folds: { count: 0, everyMin: 30 } }), null);
  assert.equal(at({ mixed: 8, bulkEnd: 16 }, 16), null);
  assert.equal(at({ mixed: 8, bulkEnd: 16, proof: 17 }, 18), 'bake');
  assert.equal(at({ mixed: 8, proof: 17, baked: 31 }, 31.5), 'review');
  assert.equal(at({ mixed: 8, proof: 17, baked: 31 }, 40), 'review');
  const oven = (times, h) => inOven(bakeTimeline({ recipe: recipe({}), date: '2026-12-31', planStart: iso(0), times, actual: {} }, undefined, t0 + h * H), t0 + h * H);
  assert.deepEqual([oven({ mixed: iso(8), baked: iso(31) }, 31.5), oven({ mixed: iso(8), baked: iso(31) }, 34), oven({ mixed: iso(8) }, 31.5)], [true, false, false]);
  assert.equal(at({ fed: 0 }, 1, { flours: [{ type: 'rye', pct: 100, protein: 9 }] }), 'mix');
});

test('folding takes the first two hours of bulk unless changed, on the recipe or on one bake', () => {
  const at = (r, k) => { const c = calculate(recipe(r)), s = x => c.steps.find(y => y.key === x)?.at; return s(k) == null ? null : +(s(k) - s('mix')).toFixed(6); };
  assert.deepEqual([at({}, 'folds'), at({}, 'foldsEnd')], [0.5, 2]); assert.deepEqual([at({ folds: undefined }, 'folds'), at({ folds: undefined }, 'foldsEnd')], [0.5, 2]);
  assert.deepEqual([at({ folds: { count: 3, everyMin: 45 } }, 'folds'), at({ folds: { count: 3, everyMin: 45 } }, 'foldsEnd')], [0.75, 2.25]);
  assert.deepEqual([at({ folds: { count: 1, everyMin: 60 } }, 'folds'), at({ folds: { count: 1, everyMin: 60 } }, 'foldsEnd')], [null, 1]);
  assert.equal(at({ folds: { count: 0, everyMin: 30 } }, 'foldsEnd'), null);
  for (const folds of [{ count: null, everyMin: 30 }, { count: 2.5, everyMin: 30 }, { count: 4, everyMin: null }, { count: 99, everyMin: 1 }]) assert.equal(foldPlan({ folds }).endH, 2);
  const long = calculate(recipe({ folds: { count: 12, everyMin: 60 } })); assert.ok(!long.folds.fits && long.warnings.some(w => w.startsWith('Stretching')));
  assert.ok(long.steps.every((s, i) => !i || s.at >= long.steps[i - 1].at)); assert.ok(calculate(recipe()).folds.fits);

  const plan = recipe(), before = JSON.stringify(plan), b = { recipe: plan, folds: { count: 2, everyMin: 60 }, times: { mixed: '2026-12-31T08:00:00Z', foldsEnd: '2026-12-31T10:00:00Z' } }, value = (x, l) => factorValues(x).find(f => f.label === l).value;
  const changes = recipeChanges(plan, asMade(b)); assert.deepEqual(changes.map(c => [c.key, c.from, c.to]), [['foldCount', 4, 2], ['foldEvery', 30, 60]]);
  for (const r of [plan, toWeights(plan)]) { assert.deepEqual(applyChanges(r, changes).folds, { count: 2, everyMin: 60 }); }
  assert.equal(JSON.stringify(plan), before); assert.deepEqual(['Stretch and fold sets', 'Time between folds', 'Kneading to last fold'].map(l => value(b, l)), [2, 60, 2]);
  // Bakes from before this was recorded don't claim to have used the default.
  const { folds, ...old } = plan; assert.equal(value({ recipe: old }, 'Stretch and fold sets'), null); assert.deepEqual(recipeChanges(recipe({ folds: { count: 3, everyMin: 30 } }), old), []);
});

test('a new recipe from a bake reproduces the bake and leaves its recipe alone', () => {
  for (const mode of ['percent', 'weights']) {
    const base = { ...recipe({ name: 'Base', loaves: 2, mixins: [{ name: 'Seeds', pct: 5 }], goals: { levainH: 8, bulkH: null } }), id: 'x', updated: 'y', history: [1], altitudeFt: 5000, convection: false };
    const plan = mode === 'percent' ? base : toWeights(base), p = toWeights(plan), before = JSON.stringify(plan);
    const used = { flours: [...p.flours.map(f => ({ ...f, weight: null })), { type: 'rye', protein: 9, weight: 60 }], mixins: [{ name: 'Seeds', weight: 0 }, { name: 'Raisins', weight: 80 }], weights: { ...blankWeights(), water: 720 } };
    const b = { recipe: plan, used, folds: { count: 3, everyMin: 45 }, oven: { vessel: 'open', convection: true }, actual: { ovenF: 475, roomTempF: 80 } };
    const { recipe: n, changes, oven } = recipeFromBake(b), was = calculate(asMade(b)), c = calculate({ ...n, altitudeFt: 5000, convection: true });
    near(c.doughWeight, was.doughWeight, 2); near(c.water, was.water, 3); near(c.salt, was.salt, 0.3); near(c.levain.weight, was.levain.weight, 2);
    assert.deepEqual(c.flours.map(f => f.name), was.flours.map(f => f.name)); assert.deepEqual(c.mixins.map(m => m.name), ['Raisins']);
    assert.equal(c.bake.ovenF, 475); assert.equal(n.oven.vessel, 'open'); assert.deepEqual(n.folds, { count: 3, everyMin: 45 }); assert.equal(n.roomTempF, plan.roomTempF);
    for (const k of ['id', 'updated', 'history', 'altitudeFt', 'convection']) assert.ok(!(k in n), k);
    assert.ok(!('setF' in n.oven) && oven && changes.length > 3); assert.equal(JSON.stringify(plan), before);
    assert.equal(recipeFromBake(b, [{ key: 'riseTarget', to: 60 }]).recipe.riseTarget, 60);
    const same = recipeFromBake({ recipe: plan, actual: {} }); assert.deepEqual(same.changes, []); assert.equal(same.oven, false);
  }
  const baked = recipe({ weightMode: 'baked', loafWeight: 850 }), b = { recipe: baked, used: { flours: toWeights(baked).flours.map(f => ({ ...f, weight: null })), mixins: [], weights: { ...blankWeights(), water: 400 } } };
  near(calculate(recipeFromBake(b).recipe).doughWeight, calculate(asMade(b)).doughWeight, 1);
});

test('boiling point and doneness fall with altitude', () => {
  near(boilingF(0), 212, 0.1); near(boilingF(2000), 208.3, 0.4); near(boilingF(5000), 202.9, 0.4); near(boilingF(7500), 198.3, 0.5);
  const at = ft => bakePlan({ doughG: 900, altitudeFt: ft });
  near(at(0).internalF[0], 205, 0.2); near(at(0).internalF[1], 210, 0.2);
  // Reported by readers of The Perfect Loaf: can't pass 197 at 7,500 ft; aims for 190-195 at 9,000 ft.
  assert.ok(at(7500).internalF[1] <= 197); assert.ok(at(9000).internalF[0] < 195 && at(9000).internalF[1] > 190);
});

test('oven setting and time respond to altitude, fan and weight', () => {
  const k = o => bakePlan({ doughG: 900, ...o });
  assert.equal(k({}).ovenF, 450); assert.equal(k({ altitudeFt: 2500 }).ovenF, 450); assert.equal(k({ altitudeFt: 3000 }).ovenF, 465); assert.equal(k({ altitudeFt: 5000 }).ovenF, 475); assert.equal(k({ altitudeFt: 9000 }).ovenF, 475);
  assert.equal(k({ convection: true }).ovenF, 425); near(k({ convection: true }).minutes, k({}).minutes);
  assert.ok(k({ altitudeFt: 5000 }).minutes < k({}).minutes && k({ altitudeFt: 5000 }).minutes > k({}).minutes * 0.73);
  assert.ok(k({ doughG: 500 }).minutes < k({}).minutes);
});

test('altitude shortens bulk, and calibration accounts for it', () => {
  const lo = calculate(recipe()), hi = calculate(recipe({ altitudeFt: 5000 }));
  assert.equal(hi.rise, lo.rise); assert.ok(hi.bulk.hours < lo.bulk.hours && hi.bulk.hours > lo.bulk.hours * 0.85); near(hi.water, lo.water);
  assert.deepEqual(calculate(recipe({ altitudeFt: undefined, oven: undefined })).errors, []);
  const b = bake(hi.bulk.hours, { recipe: recipe({ altitudeFt: 5000 }) }); b.actual.risePct = hi.rise; near(calibrate([b]).bulk, 1, 0.01);
  const cb = calculate(recipe({ altitudeFt: 5000, proof: 'bulk' })); assert.ok(cb.fridgeRise > 0 && cb.fridgeRise < cb.rise);
  assert.ok(calculate(recipe({ altitudeFt: 90000 })).errors.length);
});

test('water temperature satisfies the heat balance', () => {
  const c = calculate(recipe({ roomTempF: 76, advanced: { targetDoughTempF: 76 } }));
  near(c.waterTempF, 76);
  assert.ok(calculate(recipe({ roomTempF: 68, advanced: { targetDoughTempF: 76 } })).waterTempF > 76);
});

test('bad input is reported, not calculated', () => {
  assert.match(calculate(recipe({ flours: [{ type: 'bread', pct: 80, protein: 12 }] })).errors[0], /total 100%/);
  assert.ok(calculate(recipe({ hydration: null })).errors.length);
  assert.ok(calculate(recipe({ hydration: 45, levain: { pct: 60, hydration: 150, ratio: 2, flour: 'bread' } })).errors.length === 0);
});

test('unusual values calculate with a suggestion instead of an error', () => {
  const lev = o => ({ pct: 20, hydration: 100, ratio: 2, flour: 'bread', ...o });
  for (const o of [{ levain: lev({ ratio: 0.25 }) }, { levain: lev({ ratio: 0 }) }, { levain: lev({ pct: 80 }) }, { levain: lev({ pct: 0.5 }) }, { levain: lev({ ratio: 50 }) }, { salt: 8 }, { hydration: 130 }, { roomTempF: 40 }]) {
    const c = calculate(recipe(o));
    assert.deepEqual(c.errors, [], JSON.stringify(o)); assert.ok(c.warnings.length, JSON.stringify(o));
    assert.ok(Number.isFinite(c.bulk.hours) && Number.isFinite(c.peak.hours) && c.levain.feedWater >= 0);
  }
  const L = calculate(recipe({ levain: lev({ ratio: 0.5 }) })).levain;
  near(L.feedFlour / L.seed, 0.5); near(L.seed + L.feedFlour + L.feedWater, L.build);
});

test('a levain too stiff for its starter uses the stiffest possible and still adds up', () => {
  const c = calculate(recipe({ levain: { pct: 20, hydration: 50, ratio: 0.25, flour: 'bread' } })), L = c.levain;
  near(L.hydration, 66.67); near(L.feedWater, 0); near(L.seed + L.feedFlour, L.build);
  near((c.water + L.water) / c.totalFlour * 100, 75);
});

const weighed = (o = {}) => recipe({ mode: 'weights', loaves: 2, flours: [{ type: 'bread', protein: 12.7, weight: 800 }, { type: 'ww', protein: 14, weight: 200 }],
  weights: { water: 700, salt: 20, levain: 200, seed: 100, feedFlour: 50, feedWater: 50 }, ...o });

test('weights mode derives true percentages and returns the entered weights', () => {
  const p = fromWeights(weighed()), c = calculate(weighed());
  near(p.hydration, 800 / 1100 * 100); near(p.salt, 20 / 1100 * 100); near(p.levain.pct, 20); near(p.levain.ratio, 0.5); near(p.levain.hydration, 100);
  assert.deepEqual(c.errors, []);
  near(c.water, 700); near(c.salt, 20); near(c.levain.weight, 200); near(c.flours[0].weight, 800); near(c.doughWeight, 1920); near(c.loafDough, 960);
  assert.equal(c.levain.seed, 100);
});

test('weights mode copes with gaps and reports what is missing', () => {
  const w = weighed().weights;
  assert.equal(calculate(weighed({ weights: { ...w, seed: null, feedFlour: null, feedWater: null } })).errors.length, 0);
  assert.equal(calculate(weighed({ weights: blankWeights() })).errors.length, 2);
  assert.match(calculate(weighed({ weights: { ...w, levain: 300 } })).warnings.join(), /more than the levain you built/);
});

test('percentages convert to weights and back', () => {
  const r = recipe({ hydration: 78, mixins: [{ name: 'Seeds', pct: 8 }] }), p = fromWeights(toWeights(r));
  near(p.hydration, 78, 0.1); near(p.salt, 2, 0.05); near(p.levain.pct, 20, 0.1); near(p.levain.ratio, 2, 0.02); near(p.mixins[0].pct, 8, 0.05); near(p.loafWeight, 900, 0.5);
});

const bake = (hours, o = {}) => {
  const t0 = Date.parse('2026-01-01T08:00Z');
  return { date: '2026-01-01', recipe: recipe(), actual: { doughTempF: 74, risePct: 55 }, times: { mixed: new Date(t0).toISOString(), bulkEnd: new Date(t0 + hours * 36e5).toISOString() }, ...o };
};

test('calibration learns a fast starter and ignores incomplete bakes', () => {
  const base = calculate(recipe()).bulk.hours;
  const cal = calibrate(Array(5).fill(bake(base * 0.8)));
  assert.ok(cal.bulk > 0.8 && cal.bulk < 0.86); assert.equal(cal.bulkN, 5);
  assert.ok(calculate(recipe(), cal).bulk.hours < base);
  assert.equal(calibrate([bake(5, { actual: {} })]).bulkN, 0);
});

test('a levain used early, or a bake left out, doesn’t teach the starter’s timing', () => {
  const base = calculate(recipe()).bulk.hours, at = h => new Date(Date.parse(bake(base).times.mixed) + h * 36e5).toISOString();
  const full = o => { const b = bake(base * 0.8); return { ...b, ...o, times: { ...b.times, fed: at(-6), peaked: at(-1), ...o?.times } }; }, n = o => { const c = calibrate([full(o)]); return [c.bulkN, c.levainN]; };
  assert.deepEqual(n(), [1, 1]); assert.deepEqual(n({ levainPeak: 'yes', skipTiming: false }), [1, 1]);
  assert.deepEqual(n({ levainPeak: 'early' }), [1, 0]); assert.deepEqual(n({ levainPeak: 'unsure' }), [1, 0]);
  for (const levainPeak of [undefined, 'yes', 'early', 'unsure']) assert.deepEqual(n({ levainPeak, skipTiming: true }), [0, 0]);
  const rest = [bake(base * 0.8), bake(base * 0.8)]; assert.deepEqual(calibrate([...rest, { ...bake(base * 3), skipTiming: true }]), calibrate(rest));
  // Without a peak time of its own, a bake where the levain had peaked uses the mixing time.
  const hrs = (times, levainPeak) => levainActual({ levainPeak, times: Object.fromEntries(Object.entries(times).map(([k, h]) => [k, at(h)])) });
  assert.deepEqual(['yes', 'early', 'unsure', undefined].map(v => hrs({ fed: -6, mixed: 0 }, v)), [6, null, null, null]);
  assert.equal(hrs({ fed: -6, peaked: -1, mixed: 0 }, 'yes'), 5); assert.equal(hrs({ fed: -6, peaked: -1, mixed: 0 }), 5); assert.equal(hrs({ fed: -6, peaked: 1, mixed: 0 }, 'yes'), 6);
  assert.equal(calibrate([{ ...bake(base), levainPeak: 'yes', times: { ...bake(base).times, fed: new Date(Date.parse(bake(base).times.mixed) - 6 * 36e5).toISOString() } }]).levainN, 1);
  for (const levainPeak of [undefined, 'yes', 'early']) { const tl = live({ fed: 0, peaked: 6, mixed: 5 }, { levainPeak }); assert.ok(!tl.steps.some(s => s.key === 'peak')); assert.equal(tl.outOfOrder, null); }
});

test('fridge options change the schedule', () => {
  const get = (proof, o) => calculate(recipe({ proof, ...o })), at = (c, k) => c.steps.find(s => s.key === k)?.at;
  const room = get('room'), cold = get('cold'), bulk = get('bulk');
  near(at(cold, 'bake') - at(cold, 'proof'), 14); near(at(get('cold', { fridgeHours: 20 }), 'bake') - at(cold, 'bake'), 6);
  assert.ok(at(room, 'bake') < at(cold, 'bake')); assert.equal(at(room, 'fridge'), undefined); assert.equal(at(cold, 'fridge'), undefined);
  near(at(bulk, 'shape') - at(bulk, 'fridge'), 12);
  assert.ok(bulk.bulk.hours < room.bulk.hours && bulk.fridgeRise > 0 && bulk.fridgeRise < bulk.rise);
  assert.ok(bulk.roomProof > room.roomProof, 'cold dough proofs longer');
  for (const t of [40, 55, 65, 74, 80, 95]) for (const p of [2, 20, 60]) {
    const c = get('bulk', { roomTempF: t, levain: { pct: p, hydration: 100, ratio: 2, flour: 'bread' } });
    assert.ok(c.errors.length === 0 && c.bulk.hours > 0 && Number.isFinite(c.roomProof) && c.fridgeRise <= c.rise, `${t}F ${p}%`);
  }
});

test('dough stops rising once chilled', () => {
  near(fridgeGrowth(74, 8), fridgeGrowth(74, 24)); assert.ok(fridgeGrowth(80, 12) > fridgeGrowth(68, 12)); assert.equal(fridgeGrowth(40, 12), 0);
});

test('fridge time never counts as fermentation speed', () => {
  const r = recipe({ proof: 'bulk' }), c = calculate(r), b = bake(20, { recipe: r });
  assert.equal(calibrate([b]).bulkN, 0);
  b.times.fridge = new Date(Date.parse(b.times.mixed) + c.bulk.hours * 36e5).toISOString(); b.actual.fridgeRisePct = c.fridgeRise;
  const k = calibrate([b]); assert.equal(k.bulkN, 1); near(k.bulk, 1, 0.02);
});

const H = 36e5, T0 = Date.parse('2026-03-01T08:00Z');
const live = (times, o = {}) => bakeTimeline({ recipe: recipe(o.recipe), actual: o.actual ?? {}, planStart: o.planStart, levainPeak: o.levainPeak, times: Object.fromEntries(Object.entries(times).map(([k, h]) => [k, new Date(T0 + h * H).toISOString()])) }, undefined, o.now ?? T0);
const step = (tl, k) => tl.steps.find(s => s.key === k), hour = (tl, k) => (step(tl, k).time - T0) / H;

test('bake timeline follows logged times', () => {
  const c = calculate(recipe()), planned = live({}, { planStart: new Date(T0).toISOString() });
  c.steps.forEach(s => near(hour(planned, s.key), s.at, 1e-6)); assert.equal(planned.steps[0].next, true);
  const late = live({ fed: 0, mixed: 12 });
  near(hour(late, 'mix'), 12); near(hour(late, 'shape'), 12 + c.bulk.hours, 1e-6); near(hour(late, 'autolyse'), 12 - c.autolyseMin / 60, 1e-6);
  assert.ok(step(late, 'autolyse').done && !step(late, 'autolyse').logged); assert.ok(step(late, 'folds').next);
  assert.ok(step(live({ fed: 0, mixed: 12 }, { now: T0 + 13 * H }), 'foldsEnd').next, 'the first fold passes on its own, and the last is asked for');
  assert.ok(step(live({ fed: 0, mixed: 12, foldsEnd: 14 }, { now: T0 + 14 * H }), 'shape').next);
  near(hour(live({ fed: 0, peaked: 5 }), 'mix'), 5);
});

test('bake timeline works back from later steps and uses the measured temperature', () => {
  const c = calculate(recipe());
  near(hour(live({ bulkEnd: 20 }), 'mix'), 20 - c.bulk.hours, 1e-6); near(hour(live({ baked: 40 }), 'proof'), 26, 1e-6);
  assert.ok(hour(live({ mixed: 0 }, { actual: { doughTempF: 80 } }), 'shape') < hour(live({ mixed: 0 }), 'shape'));
  const cold = live({ mixed: 0, fridge: 5 }, { recipe: { proof: 'bulk' } }); near(hour(cold, 'shape'), 17, 1e-6); assert.ok(step(cold, 'shape').next);
  assert.ok(live({ mixed: 5, bulkEnd: 2 }).outOfOrder); assert.equal(live({}).unanchored, true); assert.equal(live({ fed: 0 }).unanchored, false);
  assert.ok(live({ autolyse: 9, mixed: 8 }).outOfOrder);
  near(hour(live({ autolyse: 3 }), 'mix'), 3 + c.autolyseMin / 60, 1e-6); near(hour(live({ folds: 3 }), 'mix'), 2.5, 1e-6); near(hour(live({ foldsEnd: 3 }), 'mix'), 1, 1e-6); near(hour(live({ knead: 3 }), 'mix'), 3, 1e-6); assert.ok(step(live({ knead: 3 }), 'mix').logged); near(hour(live({ mixed: 2, knead: 3 }), 'mix'), 2, 1e-6);
  assert.deepEqual(live({ fed: 0, peaked: 5, mixed: 12 }).steps.slice(0, 4).map(s => s.key), ['levain', 'autolyse', 'mix', 'folds']);
  for (const times of [{ fed: 0 }, { autolyse: 7 }, { peaked: 8 }, { folds: 9 }, { fed: 0, bulkEnd: 10 }, { fed: 0, folds: 4 }, { mixed: 8 }, { fridge: 15 }, { bulkEnd: 27 }, { proof: 28 }, { baked: 31 }]) for (const proof of ['room', 'cold', 'bulk']) {
    if (times.fridge && proof !== 'bulk') continue;
    const tl = live(times, { recipe: { proof } }); tl.steps.forEach((s, i) => assert.ok(Number.isFinite(s.time) && (!i || s.time >= tl.steps[i - 1].time), JSON.stringify([times, proof, s.key])));
  }
});

test('estimates always fall between the logged steps around them', () => {
  const keys = ['fed', 'mixed', 'folds', 'foldsEnd', 'fridge', 'bulkEnd', 'proof', 'baked'];
  for (const proof of ['room', 'cold', 'bulk']) for (const spacing of [0.1, 3, 40]) for (const a of keys) for (const z of [...keys, 'autolyse']) {
    if (proof !== 'bulk' && [a, z].includes('fridge')) continue;
    if (z !== 'autolyse' && keys.indexOf(z) <= keys.indexOf(a)) continue;
    const times = z === 'autolyse' ? (a === 'fed' ? { fed: 0, autolyse: spacing } : a === 'mixed' ? { autolyse: 0, mixed: spacing } : null) : { [a]: 0, [z]: spacing };
    if (!times) continue;
    const tl = live(times, { recipe: { proof } }); assert.equal(tl.outOfOrder, null);
    tl.steps.forEach((s, i) => assert.ok(!i || s.time >= tl.steps[i - 1].time, JSON.stringify([times, proof, s.key])));
    for (const [k, v] of Object.entries(times)) near(hour(tl, { fed: 'levain', mixed: 'mix', bulkEnd: 'shape', baked: 'bake' }[k] ?? k), v, 1e-6);
  }
});

test('mixing and kneading are one step, with the first fold 30 minutes later', () => {
  const keys = c => c.steps.map(s => s.key), k = keys(calculate(recipe()));
  assert.equal(k[k.indexOf('mix') + 1], 'folds'); assert.ok(!k.includes('knead'));
  near(hour(live({ mixed: 3 }), 'folds'), 3.5, 1e-6); near(hour(live({ mixed: 3 }), 'foldsEnd'), 5, 1e-6);
});

test('mixer friction reminder appears only when it matters', () => {
  const has = o => calculate(recipe(o)).warnings.some(w => w.includes('Mixer friction'));
  const advanced = { targetDoughTempF: 76, frictionF: 0 };
  assert.ok(has({ knead: 'mixer', advanced })); assert.ok(!has({ knead: 'hand', advanced })); assert.ok(!has({ knead: 'mixer' }));
  assert.ok(!has({ knead: 'mixer', advanced: { ...advanced, frictionF: 4 } }));
});

test('goal times solve for the ratio and levain amount', () => {
  const cals = [undefined, { bulk: 0.8, levain: 1.2, bulkN: 5, levainN: 5 }];
  for (const cal of cals) for (const o of [{}, { roomTempF: 68, altitudeFt: 6000 }, { proof: 'bulk' }, { hydration: 85, salt: 2.4, levain: { pct: 20, hydration: 60, ratio: 2, flour: 'rye' } }]) {
    const base = calculate(recipe(o), cal), goals = { levainH: base.peak.hours * 1.2, bulkH: base.bulk.hours * 1.15 };
    const r = recipe({ ...o, goals }), s = solveLevain(r, cal), c = calculate({ ...r, levain: s.levain }, cal);
    assert.equal(s.missed.length, 0); near(c.peak.hours, goals.levainH, 0.05); near(c.bulk.hours, goals.bulkH, 0.05);
    assert.ok(s.levain.ratio > r.levain.ratio && s.levain.pct < r.levain.pct);
  }
});

test('goals: blanks, out of reach, and the temperature alternative', () => {
  const s = goals => solveLevain(recipe({ goals }));
  assert.deepEqual(s({ levainH: null, bulkH: null }).levain, recipe().levain);
  assert.equal(s({ levainH: 6, bulkH: null }).levain.pct, 20);
  const quick = s({ levainH: null, bulkH: 0.5 }); assert.equal(quick.missed[0].key, 'pct'); assert.ok(quick.missed[0].short && quick.levain.pct > 90);
  const slow = s({ levainH: 300, bulkH: null }); assert.ok(!slow.missed[0].short); assert.equal(slow.levain.ratio, 50);
  const fast = s({ levainH: null, bulkH: 6.5 }); assert.ok(fast.levain.pct > 20 && fast.altPct === 20 && fast.altTempF > 74);
  near(calculate(recipe({ fermentTempF: fast.altTempF })).bulk.hours, 6.5, 0.4);
  assert.ok(solveLevain(recipe({ goals: { levainH: 6, bulkH: 6 }, hydration: null })).levain.pct > 0, 'survives a half-typed recipe');
  assert.ok(solveLevain(recipe({ goals: { levainH: 6, bulkH: 3 }, hydration: 50, levain: { pct: 20, hydration: 150, ratio: 2, flour: 'bread' } })).levain.pct > 0);
});

test('protein from a nutrition label', () => {
  const us = labelProtein(4, 30); near(us.pct, 13.33); near(us.low, 11.67); near(us.high, 15); assert.ok(us.rounded);
  const eu = labelProtein(12.5, 100); near(eu.pct, 12.5); near(eu.low, 12.5); assert.ok(!eu.rounded); assert.ok(!labelProtein(13, 100).rounded);
  for (const bad of [[null, 30], [4, null], [0, 30], [40, 30], [4, 0], [-1, 30]]) assert.equal(labelProtein(...bad), null);
});

test('autolyse sits between feeding and mixing', () => {
  const s = (times, k, o) => step(live(times, o), k);
  assert.ok(s({ fed: 0, autolyse: 3 }, 'mix').next); assert.ok(!s({ fed: 0, autolyse: 12 }, 'mix').done); assert.ok(s({ fed: 0, mixed: 12 }, 'autolyse').done);
  assert.ok(s({ fed: 0 }, 'autolyse', { now: T0 + 30 * H }).done); assert.ok(s({ fed: 0 }, 'mix', { now: T0 + 30 * H }).next);
  near(hour(live({ fed: 0, mixed: 12 }), 'autolyse'), hour(live({ fed: 0, mixed: 12, peaked: 11.8 }), 'autolyse'), 1e-6);
  assert.equal(live({ fed: 0, autolyse: 6, mixed: 9 }).outOfOrder, null); assert.deepEqual(live({ fed: 0, autolyse: 9.5, mixed: 9 }).outOfOrder, ['autolyse', 'mix']);
});

test('out-of-order times get the likely correction', () => {
  const at = (d, h, m = 0) => new Date(2026, 11, d, h, m).getTime(), h = 36e5;
  const planned = { levain: 0, autolyse: 7 * h, mix: 7.8 * h, folds: 8.5 * h, shape: 16 * h, proof: 17 * h, bake: 31 * h };
  const fix = T => suggestTimeFix(T, planned);
  // 12:30 and 12:45 AM entered for early afternoon
  assert.deepEqual(fix({ levain: at(31, 8), autolyse: at(31, 11), mix: at(31, 0, 30), folds: at(31, 0, 45) }), [{ key: 'mix', to: at(31, 12, 30) }, { key: 'folds', to: at(31, 12, 45) }]);
  // overnight levain with the next morning's date missed
  assert.deepEqual(fix({ levain: at(30, 22), mix: at(30, 7) }), [{ key: 'mix', to: at(31, 7) }]);
  assert.equal(fix({ levain: at(30, 8), mix: at(10, 8) }), null);
  const b = { recipe: recipe(), actual: {}, times: { fed: new Date(at(31, 8)).toISOString(), mixed: new Date(at(31, 0, 45)).toISOString() } }, tl = bakeTimeline(b);
  assert.deepEqual(tl.outOfOrder, ['levain', 'mix']); assert.equal(tl.fix.length, 1);
});

test('brand list is consistent', () => {
  assert.equal(new Set(BRANDS.map(b => b.id)).size, BRANDS.length);
  for (const b of BRANDS) {
    assert.ok(FLOURS[b.type] && !FLOURS[b.id] && b.brand && b.name && ['miller', 'other'].includes(b.basis), b.id);
    assert.ok(b.protein > 5 && b.protein < 16, b.id);
    if (b.range) near(b.protein, (b.range[0] + b.range[1]) / 2, 0.06);
  }
});

test('a branded levain flour overrides the generic one', () => {
  const lev = o => ({ pct: 20, hydration: 100, ratio: 2, flour: 'bread', ...o });
  const plain = calculate(recipe()), brand = calculate(recipe({ levain: lev({ flourName: 'Mill X', flourProtein: 14 }) }));
  assert.equal(brand.levain.flourName, 'Mill X'); assert.ok(brand.protein > plain.protein);
  assert.equal(calculate(recipe({ levain: lev({ flourName: null, flourProtein: null }) })).protein, plain.protein);
  assert.equal(FLOURS.bread.name, 'Bread flour');
});

test('advice moves the rise target the right way', () => {
  assert.equal(advise(bake(8, { proofing: 'under' })).changes.riseTarget, 65);
  assert.equal(advise(bake(8, { proofing: 'over' })).changes.riseTarget, 45);
});

const usedBlank = r => ({ flours: toWeights(r).flours.map(f => ({ type: f.type, protein: f.protein, weight: null })), mixins: [], weights: blankWeights() });

test('a bake with no amounts entered is the plan', () => {
  const recipe = defaultRecipe();
  assert.equal(asMade({ recipe }), recipe);
  assert.equal(asMade({ recipe, used: usedBlank(recipe) }), recipe);
});

test('amounts entered on a bake change only what they should', () => {
  const recipe = defaultRecipe(), used = usedBlank(recipe), plan = calculate(recipe);
  used.weights.water = plan.water + 20;
  const m = asMade({ recipe, used });
  near(m.hydration, (75 / 100 * plan.totalFlour + 20) / plan.totalFlour * 100); near(m.salt, 2, 0.02); near(m.levain.pct, 20, 0.02); assert.equal(m.levain.ratio, 2);
  near(factorValues({ recipe, used, times: {} })[0].value, m.hydration);
  used.weights.seed = 50; used.weights.feedFlour = 50; used.weights.feedWater = 50;
  assert.equal(asMade({ recipe, used }).levain.ratio, 1);
  used.weights.water = -5;
  assert.ok(calculate(madeRecipe({ recipe, used })).errors.length); assert.equal(asMade({ recipe, used }), recipe);
});

test('the actual room temperature moves the timeline, and amounts feed calibration', () => {
  const recipe = defaultRecipe(), b = { recipe, date: '2026-01-02', planStart: '2026-01-02T08:00:00Z', times: {}, actual: {} };
  const end = x => bakeTimeline(x, undefined, 0).steps.find(s => s.key === 'shape').time;
  assert.ok(end({ ...b, actual: { roomTempF: 66 } }) > end(b));
  assert.equal(end({ ...b, actual: { roomTempF: 7 } }), end(b));
  const logged = { ...b, times: { mixed: '2026-01-02T08:00:00Z', bulkEnd: '2026-01-02T15:00:00Z' }, actual: { doughTempF: 74, risePct: 55 } }, used = usedBlank(recipe);
  used.weights.levain = calculate(recipe).levain.weight * 2;
  assert.ok(calibrate([{ ...logged, used }]).bulk > calibrate([logged]).bulk);
});

test('a recipe takes on chosen changes in either form', () => {
  const r = defaultRecipe(), ch = [{ key: 'hydration', to: 78 }, { key: 'levainPct', to: 15 }, { key: 'riseTarget', to: 60 }];
  const p = applyChanges({ ...r, goals: { levainH: 5, bulkH: 6 } }, ch);
  assert.deepEqual([p.hydration, p.levain.pct, p.riseTarget, p.goals, p.mode], [78, 15, 60, null, 'percent']); assert.equal(r.levain.pct, 20);
  const src = toWeights(r); Object.assign(src.weights, { seed: 30, feedFlour: 60, feedWater: 60 });
  const w = applyChanges(src, ch), d = fromWeights(w);
  near(d.hydration, 78, 0.05); near(d.levain.pct, 15, 0.05); near(d.levain.ratio, 2, 0.01); near(d.loafWeight, 900, 0.3); assert.equal(w.mode, 'weights');
  assert.deepEqual(recipeChanges(src, w).map(c => c.key), ['hydration', 'levainPct', 'riseTarget']);
  const f = applyChanges(r, [{ key: 'flours', to: [{ type: 'bread', protein: 12.7, pct: 66.7 }, { type: 'ww', protein: 14, pct: 16.7 }, { type: 'rye', protein: 9, pct: 16.7 }] }]);
  assert.equal(calculate(f).errors.length, 0);
});

test('comparing a recipe with itself finds nothing, in either form', () => {
  const r = defaultRecipe();
  assert.deepEqual(recipeChanges(r, r, true), []); assert.deepEqual(recipeChanges(r, toWeights(r)), []);
});

test('planning a step for a set time moves the rest of the timeline around it', () => {
  const at0 = Date.parse('2026-12-31T08:00:00Z'), H = 36e5, iso = h => new Date(at0 + h * H).toISOString();
  const run = (pin, times = {}, r = {}, now = 0, actual = {}) => { const tl = bakeTimeline({ recipe: recipe(r), date: '2026-12-31', planStart: iso(0), pin: pin && { step: pin[0], time: iso(pin[1]) }, times: Object.fromEntries(Object.entries(times).map(([k, v]) => [k, iso(v)])), actual }, undefined, at0 + now * H);
    return { ...tl, h: k => ((k === 'ready' ? tl.ready : tl.steps.find(s => s.key === k)).time - at0) / H }; };
  const c = calculate(recipe({ proof: 'cold' })), cold = { proof: 'cold' }, plain = run(null, {}, cold), keys = c.steps.map(s => s.key);
  near(plain.h('ready') - plain.h('bake'), (c.bake.low + c.bake.high) / 120 + 2); assert.equal(plain.pin, null);
  near(calculate(recipe({ flours: [{ type: 'rye', pct: 100, protein: 9 }] })).ready.coolH, 24);
  // Nothing logged: every gap stays as it was, whichever step is set.
  for (const k of ['ready', ...keys]) { const x = run([k, 60], {}, cold); near(x.h(k), 60); for (const j of [...keys, 'ready']) near(x.h(j) - plain.h(j), 60 - plain.h(k)); }
  assert.ok(run(['ready', 5], {}, cold).pin.missed); assert.equal(run(['ready', 90], {}, cold).pin.missed, undefined);
  // Mixed: bulk runs as it would, and the fridge takes up the difference.
  const free = run(null, { mixed: 8 }, cold), held = run(['ready', free.h('ready') + 5], { mixed: 8 }, cold);
  near(held.h('mix'), 8); near(held.h('shape'), free.h('shape')); near(held.h('proof'), free.h('proof')); near(held.h('bake'), free.h('bake') + 5);
  assert.ok(held.pin.gap.chill); near(held.pin.gap.haveH - held.pin.gap.needH, 5);
  const bulk = { proof: 'bulk' }, f2 = run(null, { mixed: 8 }, bulk), h2 = run(['bake', f2.h('bake') + 4], { mixed: 8 }, bulk);
  near(h2.h('fridge'), f2.h('fridge')); near(h2.h('shape'), f2.h('shape') + 4); near(h2.h('proof'), f2.h('proof') + 4); assert.ok(h2.pin.gap.chill);
  // No fridge: the wait before the step changes, and the steps after it follow.
  const f3 = run(null, { mixed: 8 }, { proof: 'room' }), h3 = run(['shape', f3.h('shape') - 1], { mixed: 8 }, { proof: 'room' });
  near(h3.h('bake'), f3.h('bake') - 1); assert.equal(h3.pin.gap.chill, false); near(h3.pin.gap.haveH - h3.pin.gap.needH, -1);
  const f4 = run(null, { fed: 0 }, cold), h4 = run(['mix', f4.h('mix') + 2], { fed: 0 }, cold); near(h4.h('mix') - h4.h('autolyse'), f4.h('mix') - f4.h('autolyse')); near(h4.h('levain'), 0);
  // A logged time always wins, and a plan that's already been passed is left out.
  const done = run(['mix', 20], { mixed: 8 }, cold); near(done.h('mix'), 8); assert.equal(done.pin, null);
  const late = run(['bake', 7], { mixed: 8 }, cold); assert.ok(late.pin.late); near(late.h('bake'), free.h('bake'));
  const soon = run(['bake', 10], { mixed: 8 }, cold); near(soon.h('bake'), free.h('bake')); near((soon.pin.soonest - at0) / H, free.h('proof') + 8); assert.ok(!soon.steps.some(s => s.pinned));
  assert.equal(run(['fridge', 20], {}, cold).pin, null); // a step this recipe no longer has
  for (const s of [held, h2, h3, h4]) s.steps.reduce((a, b) => { assert.ok(b.time >= a.time); return b; });
  const out = run(['ready', 60], { mixed: 8, baked: 30 }, cold, 31, { bakeMin: 60 }); near(out.h('ready'), 33); assert.equal(out.ready.pinned, false);
});

test('a recipe’s oven temperature is for your kitchen, or converted from sea level', () => {
  const k = (oven, o = {}) => calculate(recipe({ altitudeFt: 5000, oven: { vessel: 'covered', ...oven }, ...o }));
  assert.equal(k({}).bake.ovenF, 475); // suggested
  assert.equal(k({ hereF: 460 }).bake.ovenF, 460); assert.equal(k({ hereF: 460 }).bake.extraF, 0); // used as it is
  assert.equal(k({ tempF: 460 }).bake.ovenF, 485); assert.equal(k({ tempF: 460, hereF: 400 }).bake.ovenF, 485); // from sea level, as older recipes were
  near(k({ hereF: 485 }).bake.minutes, k({ tempF: 460 }).bake.minutes);
  const fan = k({ hereF: 460 }, { convection: true }); assert.equal(fan.bake.ovenF, 435); near(fan.bake.minutes, k({ hereF: 460 }).bake.minutes);
  assert.equal(k({ hereF: 45 }).errors.length, 1); assert.deepEqual(k({ hereF: null, tempF: null }).errors, []);
  const plan = { ...recipe({ altitudeFt: 5000, oven: { vessel: 'covered', tempF: 460 } }), convection: false }, n = recipeFromBake({ recipe: plan, actual: { ovenF: 500 } });
  assert.ok(n.oven); assert.equal(n.recipe.oven.hereF, 500); assert.equal(n.recipe.oven.tempF, null);
  const same = recipeFromBake({ recipe: plan, actual: { ovenF: 485 } }); assert.equal(same.oven, false); assert.equal(same.recipe.oven.tempF, 460);
});

test('someone else’s recipe keeps its timing with your starter', () => {
  const pace = (bulk, levain, n = 5) => ({ bulk, levain, bulkN: n, levainN: n }), fast = { pace: pace(0.8, 0.8), altitudeFt: 0 }, slow = { pace: pace(1.2, 1.25), altitudeFt: 0 };
  for (const extra of [{}, { proof: 'room' }, { proof: 'bulk' }]) {
    const r = recipe(extra), before = JSON.stringify(r), a = adaptRecipe(r, fast, slow);
    assert.ok(a.changed && a.sameAmounts.bulkH > a.theirs.bulkH * 1.1 && a.sameAmounts.levainH > a.theirs.levainH * 1.1); // a slower starter, left alone, takes longer
    near(a.adapted.bulkH / a.theirs.bulkH, 1, 0.01); near(a.adapted.levainH / a.theirs.levainH, 1, 0.01);
    assert.ok(a.recipe.levain.pct > r.levain.pct && a.recipe.levain.ratio < r.levain.ratio); // so it gets more levain, fed less
    assert.deepEqual([a.recipe.hydration, a.recipe.salt, a.recipe.flours], [r.hydration, r.salt, r.flours]); assert.equal(JSON.stringify(r), before);
  }
  const same = adaptRecipe(recipe(), fast, fast); assert.equal(same.changed, false); assert.deepEqual(same.recipe.levain, recipe().levain);
  const far = adaptRecipe(recipe(), { pace: pace(0.5, 0.5), altitudeFt: 0 }, { pace: pace(2, 2), altitudeFt: 0 }); assert.ok(far.missed.length);
  const unfed = adaptRecipe(recipe({ levain: { ...recipe().levain, ratio: 0 } }), fast, slow); assert.equal(unfed.recipe.levain.ratio, 0);
  const none = { bulk: 1, levain: 1, bulkN: 0, levainN: 0 }; assert.deepEqual(adaptRecipe(recipe(), fast, { pace: none, altitudeFt: 0 }).known, { theirs: true, mine: false });
  // By weight: turned into percentages first
  const w = adaptRecipe(toWeights(recipe()), fast, slow); assert.equal(w.recipe.mode, 'percent'); assert.ok(!('weights' in w.recipe)); near(w.adapted.bulkH / w.theirs.bulkH, 1, 0.01);
  // Their oven temperature moves to your altitude; one from sea level stays as written
  const high = k => ({ ...k, altitudeFt: 5000 }), oven = (o, a, b) => adaptRecipe(recipe({ oven: { vessel: 'covered', ...o } }), a, b);
  assert.deepEqual(oven({ hereF: 475 }, high(fast), fast).oven, { from: 475, to: 450 }); assert.equal(oven({ hereF: 450 }, fast, high(fast)).recipe.oven.hereF, 475); assert.equal(oven({ tempF: 450 }, fast, high(fast)).recipe.oven.tempF, 450);
  assert.equal(adaptRecipe(recipe({ hydration: null }), fast, slow), null);
});
