// Pure calculation engine: shared by the browser app and the tests.
// Weights are grams, temperatures are °F, durations are hours unless named otherwise.

export const FLOURS = {
  bread: { name: 'Bread flour', protein: 12.7, whole: 0 },
  strong: { name: 'High-gluten flour', protein: 14, whole: 0 },
  ap: { name: 'All-purpose flour', protein: 11.7, whole: 0 },
  t00: { name: 'Tipo 00', protein: 12, whole: 0 },
  ww: { name: 'Whole wheat', protein: 14, whole: 100 },
  spelt: { name: 'Whole spelt', protein: 13, whole: 100 },
  rye: { name: 'Whole rye', protein: 9, whole: 100, rye: true },
  other: { name: 'Other flour', protein: 12, whole: 0 },
};

/**
 * Protein % from a nutrition label. Labels per serving usually round protein to a whole gram,
 * so low and high give the range the true value could be in. Null if the numbers can't be right.
 */
export function labelProtein(proteinG, servingG) {
  if (!(proteinG > 0 && servingG > 0 && proteinG < servingG)) return null;
  const pct = g => g / servingG * 100, rounded = Number.isInteger(proteinG) && servingG < 100;
  return { pct: pct(proteinG), low: pct(proteinG - (rounded ? 0.5 : 0)), high: pct(proteinG + (rounded ? 0.5 : 0)), rounded };
}

export const defaultRecipe = () => ({
  name: '', mode: 'percent',
  loaves: 1, loafWeight: 900, weightMode: 'dough', bakeLoss: 15,
  hydration: 75, salt: 2, saltAt: 'autolyse', // or 'mix': with the levain and a little held-back water
  flours: [{ type: 'bread', pct: 90, protein: 12.7 }, { type: 'ww', pct: 10, protein: 14 }],
  levain: { pct: 20, hydration: 100, ratio: 2, flour: 'bread' },
  roomTempF: 74, fermentTempF: null, riseTarget: null,
  proof: 'cold', fridgeHours: null, // 'room': no fridge, 'cold': final proof in the fridge, 'bulk': bulk in the fridge
  goals: null, // {levainH, bulkH}: work the levain out from these times
  knead: 'hand', // or 'mixer'
  folds: { count: 4, everyMin: 30 }, // stretch and fold sets, the first one everyMin after kneading
  oven: { tempF: null, vessel: 'covered' }, // no-fan temperatures. hereF: in this kitchen, used as it is. tempF: from a sea-level recipe, adjusted for altitude. Neither means 450 at sea level
  mixins: [],
  advanced: { targetDoughTempF: null, flourTempF: null, levainTempF: null, frictionF: 0 },
  notes: '',
});

export const toC = f => (f - 32) / 1.8;
export const toF = c => c * 1.8 + 32;
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const sum = a => a.reduce((x, y) => x + y, 0);

// --- Fermentation model ----------------------------------------------------
// Temperature response of sourdough yeast (C. milleri), relative to its optimum of ~27°C.
// Gänzle et al. 1998, Appl Environ Microbiol 64:2616, Table 2, model 1a.
export function yeastActivity(tempF) {
  const x = 35.9 - toC(tempF);
  return x <= 0 ? 0 : Math.min(1, 0.029 * x ** 3 * Math.exp(-0.34 * x));
}

// Fitted to The Sourdough Journey's 2022 timetables (5-20% starter, 66-74°F) and its
// 2024 dough temping guide (66-80°F): mean error 5.1%, worst case 15.5%.
const RATE = 0.28, TEMP_POWER = 0.6037, GAS = 0.404;
// Matched to King Arthur's 78°F feeding trials (1:1:1 peaks ~5 h, 1:2:2 by 8 h, 1:4:4 by 12 h).
const LEVAIN_GROWTH = 2.9;

const growthRate = tempF => RATE * yeastActivity(tempF) ** TEMP_POWER;

/** Hours of bulk to reach a % rise. levainPct = levain weight / flour added to the dough. */
export const bulkHours = (tempF, levainPct, risePct, speed = 1) =>
  Math.log(1 + risePct / (GAS * levainPct)) / (growthRate(tempF) * speed);

/** Hours for a levain fed 1:ratio to peak. */
export const levainPeakHours = (tempF, ratio, speed = 1) =>
  Math.log(1 + LEVAIN_GROWTH * ratio) / (growthRate(tempF) * speed);

// --- Fridge ---
// Dough moves toward the surrounding temperature exponentially. The 2.5 h time constant is a rule of
// thumb for 1-2 kg in a tub. Yeast growth stops near 8°C / 46°F (Gänzle 1998, Tmin of model 1b).
export const FRIDGE_F = 39;
const COOLING_H = 2.5, STOP_F = 46.4, STEP = 0.02;
const drift = (from, to, h) => to + (from - to) * Math.exp(-h / COOLING_H);
const activeRate = f => f > STOP_F ? growthRate(f) : 0;

/** Growth (in log units) that still happens after warm dough goes into the fridge. */
export function fridgeGrowth(tempF, hours) {
  let g = 0;
  for (let t = STEP / 2; t < Math.min(hours, 24); t += STEP) g += activeRate(drift(tempF, FRIDGE_F, t)) * STEP;
  return g;
}
/** Hours for cold dough to warm up at tempF and complete some growth. */
export function warmUpHours(tempF, growth) {
  let g = 0, t = 0;
  while (g < growth && t < 48) { g += activeRate(drift(FRIDGE_F, tempF, t + STEP / 2)) * STEP; t += STEP; }
  return t;
}

// --- Altitude and baking ---
/** Air pressure relative to sea level (standard atmosphere). */
export const pressureRatio = ft => (1 - 6.8756e-6 * ft) ** 5.2559;
/** Boiling point of water, from the Antoine equation. */
export const boilingF = ft => toF(1730.63 / (8.07131 - Math.log10(760 * pressureRatio(ft))) - 233.426);

export const DEFAULT_OVEN_F = 450;
/** How much hotter than at sea level to set the oven. */
const ovenBoost = ft => ft < 3000 ? 0 : Math.round((15 + Math.min(10, (ft - 3000) / 200)) / 5) * 5;
/**
 * Oven setting, time and doneness for one loaf.
 * - Oven: +15-25°F from about 3,000 ft (King Arthur; The Perfect Loaf uses +25 at 5,000 ft). Fan: 25°F lower (King Arthur).
 * - Time: 43 min for 900 g of dough at 450°F, a rule of thumb, scaled by weight^(2/3) and by the gap between
 *   the oven and the boiling point. At altitude this falls between King Arthur (17-27% shorter) and
 *   The Perfect Loaf (no shorter once the oven is hotter).
 * - hereF: the baker's own temperature for their altitude, without a fan. Replaces the sea-level one.
 * - setF: what the oven's dial is really set to, with the fan on if it has one. Replaces the suggested setting.
 * - Inside: lean bread is done 2-7°F below boiling, which is the usual 205-210°F at sea level.
 */
export function bakePlan({ doughG, altitudeFt = 0, convection = false, seaLevelF = DEFAULT_OVEN_F, hereF = null, vessel = 'covered', setF = null }) {
  const boil = boilingF(altitudeFt);
  const extra = setF != null || hereF != null ? 0 : ovenBoost(altitudeFt);
  const equivalentF = setF != null ? setF + (convection ? 25 : 0) : hereF ?? seaLevelF + extra;
  const minutes = 43 * (doughG / 900) ** (2 / 3) * (DEFAULT_OVEN_F - 212) / (equivalentF - boil);
  return {
    stillF: equivalentF, ovenF: equivalentF - (convection ? 25 : 0), extraF: extra, convection, vessel, altitudeFt, boilF: boil,
    minutes, low: Math.round(minutes * 0.9), high: Math.round(minutes * 1.1),
    firstStage: Math.round(minutes * (vessel === 'covered' ? 2 / 3 : 0.4)), internalF: [boil - 7, boil - 2],
  };
}

// The Sourdough Journey 2024: warm dough keeps fermenting in the fridge, so stop it earlier.
const RISE = [[65, 100], [66, 95], [67, 90], [68, 85], [69, 80], [70, 75], [71, 70], [72, 65],
  [73, 60], [74, 55], [75, 50], [76, 50], [77, 40], [78, 40], [79, 30], [80, 30]];
export function targetRise(tempF) {
  if (tempF <= RISE[0][0]) return 100;
  for (let i = 1; i < RISE.length; i++) {
    const [t1, r1] = RISE[i], [t0, r0] = RISE[i - 1];
    if (tempF <= t1) return Math.round(r0 + (r1 - r0) * (tempF - t0) / (t1 - t0));
  }
  return 30;
}

// Baker's rules of thumb, deliberately mild. The published timings used 10% whole wheat, 2% salt.
export const doughSpeed = ({ whole, salt, hydration }) =>
  clamp((1 + 0.003 * (whole - 10)) * (1 - 0.08 * (salt - 2)) * (1 + 0.005 * (hydration - 75)), 0.6, 1.5);
export const levainSpeed = (hydration, whole) =>
  clamp((1 + 0.004 * (hydration - 100)) * (1 + 0.003 * whole), 0.6, 1.5);

/** Rule of thumb: stronger and branier flour takes longer to hydrate; rye has little gluten to develop. */
export function autolyseMinutes({ protein, whole, rye, tempF }) {
  if (rye >= 50) return 0;
  const m = (20 + clamp(protein - 10, 0, 5) * 10 + whole * 0.4) * (1 - rye / 100) * (tempF > 80 ? 0.75 : 1);
  return Math.round(clamp(m, 15, 90) / 5) * 5;
}

// --- Weights mode ------------------------------------------------------------
// The user enters grams; the percentages are derived so everything else works the same way.
export const blankWeights = () => ({ water: null, salt: null, levain: null, seed: null, feedFlour: null, feedWater: null });

function weightErrors(r) {
  const w = r.weights, errors = [];
  const all = [...r.flours.map(f => f.weight), ...r.mixins.map(m => m.weight), ...Object.values(w)];
  if (all.some(v => v != null && !(Number.isFinite(v) && v >= 0))) errors.push('Weights can’t be negative.');
  if (!(sum(r.flours.map(f => f.weight || 0)) > 0)) errors.push('Enter the flour weight.');
  if (!(w.water > 0)) errors.push('Enter the water weight.');
  if (!(w.levain > 0)) errors.push('Enter the weight of levain you added to the dough.');
  return errors;
}

/** Percentages for a recipe entered as weights, or null while weights are missing. */
export function fromWeights(r) {
  if (weightErrors(r).length) return null;
  const w = r.weights, added = sum(r.flours.map(f => f.weight || 0));
  const levain = { ...r.levain, pct: w.levain / added * 100 };
  if (w.seed > 0) {
    levain.ratio = (w.feedFlour || 0) / w.seed;
    levain.hydration = ((w.feedWater || 0) + w.seed / 2) / ((w.feedFlour || 0) + w.seed / 2) * 100;
  }
  const levainFlour = w.levain / (1 + levain.hydration / 100), flour = added + levainFlour;
  const dough = added + w.water + (w.salt || 0) + w.levain + sum(r.mixins.map(m => m.weight || 0));
  return {
    weightMode: 'dough', loafWeight: dough / r.loaves, levain,
    hydration: (w.water + w.levain - levainFlour) / flour * 100, salt: (w.salt || 0) / flour * 100,
    flours: r.flours.map(f => ({ ...f, pct: (f.weight || 0) / added * 100 })),
    mixins: r.mixins.map(m => ({ ...m, pct: (m.weight || 0) / flour * 100 })),
  };
}

/** Switches a percentage recipe to weights, starting from its calculated weights. */
export function toWeights(r, digits = 1) {
  const c = calculate(r), g = x => +x.toFixed(digits);
  if (c.errors.length) return { ...r, mode: 'weights', weights: blankWeights() };
  const L = c.levain, shown = r.flours.filter(f => f.pct > 0);
  return {
    ...r, mode: 'weights',
    flours: shown.map((f, n) => ({ ...f, weight: g(c.flours[n].weight) })),
    mixins: r.mixins.map(m => ({ ...m, weight: g(c.totalFlour * m.pct / 100) })),
    weights: { water: g(c.water), salt: g(c.salt), levain: g(L.weight), seed: g(L.seed), feedFlour: g(L.feedFlour), feedWater: g(L.feedWater) },
  };
}

// --- Plan and practice --------------------------------------------------------
// A recipe is the ideal. A bake keeps a copy of it as its plan (b.recipe) and what was really weighed out (b.used):
// {flours, mixins, weights}, laid out like a recipe in weights mode. A blank weight means "as planned".
const inRange = t => t >= MIN_TEMP && t <= MAX_TEMP;

/** The planned weights for a bake, in weights form. */
export const plannedWeights = (r, digits) => r.mode === 'weights' ? r : toWeights(r, digits);

export const ovenInRange = f => f >= 300 && f <= 1000;
/** The bake's plan with its own folding (b.folds) and the oven it was really baked in: b.oven {vessel, convection} and the setting in b.actual.ovenF. */
function ownSettings(b) {
  const plan = b.folds ? { ...b.recipe, folds: b.folds } : b.recipe, o = b.oven ?? {}, setF = ovenInRange(b.actual?.ovenF) ? b.actual.ovenF : null;
  if (setF == null && o.vessel == null && o.convection == null) return plan;
  return { ...plan, convection: o.convection ?? plan.convection, oven: { ...plan.oven, vessel: o.vessel ?? plan.oven?.vessel, setF } };
}
/** The recipe with the amounts, room temperature and oven that were really used. May not be calculable. */
export function madeRecipe(b) {
  const plan = ownSettings(b), u = b.used, room = b.actual?.roomTempF;
  const r = inRange(room) ? { ...plan, roomTempF: room } : plan;
  if (!u) return r;
  const weighed = plan.mode === 'weights', p = plannedWeights(plan, 6), flourId = f => [f.type, f.brand, f.name, f.protein].join('|');
  const rows = [...u.flours, ...u.mixins, ...Object.values(u.weights).map(weight => ({ weight }))];
  if (rows.every(x => x.weight == null) && u.flours.every((f, i) => !p.flours[i] || flourId(f) === flourId(p.flours[i]))) return r;
  const fill = (list, planned) => list.map((x, i) => ({ ...x, weight: x.weight ?? planned[i]?.weight ?? 0 }));
  const weights = Object.fromEntries(Object.keys(blankWeights()).map(k => [k, u.weights[k] ?? p.weights[k] ?? null]));
  const levain = { ...plan.levain };
  if (!weighed && ['seed', 'feedFlour', 'feedWater'].every(k => u.weights[k] == null)) {
    // Built as planned, so keep the plan's exact ratio.
    weights.seed = weights.feedFlour = weights.feedWater = null;
    levain.hydration = calculate(plan).levain?.hydration ?? levain.hydration;
  }
  const m = { ...r, mode: 'weights', goals: null, levain, flours: fill(u.flours, p.flours), mixins: fill(u.mixins, p.mixins), weights };
  return { ...m, ...fromWeights(m) };
}
/** As madeRecipe, but falls back to the plan while the amounts entered can't be right. */
export function asMade(b) {
  const m = madeRecipe(b);
  return m === b.recipe || !calculate(m).errors.length ? m : ownSettings(b);
}

const asPercent = r => r.mode === 'weights' ? { ...r, ...fromWeights(r) } : r;
const parts = list => list.filter(x => x.pct > 0).map(({ weight, ...x }) => ({ ...x, pct: +x.pct.toFixed(1) }));
const sameParts = (a, b, tol) => a.length === b.length && a.every((x, i) => Math.abs(x.pct - b[i].pct) <= tol && ['type', 'brand', 'name', 'protein'].every(k => (x[k] ?? null) === (b[i][k] ?? null)));
// key, label, unit, decimals, smallest difference worth mentioning when comparing a bake, how to read it
const TRAITS = [
  ['hydration', 'Hydration', '%', 1, 0.5, r => r.hydration],
  ['salt', 'Salt', '%', 2, 0.05, r => r.salt],
  ['levainPct', 'Levain', '%', 1, 0.5, r => r.levain.pct],
  ['ratio', 'Flour per part starter', '', 2, 0.1, r => r.levain.ratio],
  ['levainHydration', 'Levain hydration', '%', 0, 2, r => r.levain.hydration],
  ['loafWeight', 'Weight of each loaf', ' g', 0, 5, r => r.loafWeight],
  ['tempF', 'Fermentation temperature', 'temp', 1, 2, r => r.fermentTempF ?? r.roomTempF],
  ['foldCount', 'Stretch and fold sets', '', 0, 1, r => foldPlan(r).count],
  ['foldEvery', 'Time between folds', ' min', 0, 1, r => foldPlan(r).everyMin],
  ['riseTarget', 'Rise at end of bulk', '%', 0, 1, r => r.riseTarget ?? targetRise(r.fermentTempF ?? r.roomTempF)],
];
/** What differs between two versions of a recipe, as [{key, label, unit, from, to}]. exact: include tiny differences. */
export function recipeChanges(a, b, exact) {
  a = asPercent(a); b = asPercent(b);
  const out = [];
  for (const [key, label, unit, digits, min, read] of TRAITS) {
    if (key === 'riseTarget' && a.riseTarget == null && b.riseTarget == null) continue;
    if (key.startsWith('fold') && (!b.folds || (key === 'foldEvery' && !foldPlan(b).count))) continue; // not recorded, or nothing to space out
    const [from, to] = [a, b].map(r => Number.isFinite(read(r)) ? +read(r).toFixed(digits) : null);
    if (from !== to && (exact || from == null || to == null || Math.abs(from - to) >= min - 1e-9)) out.push({ key, label, unit, from, to });
  }
  for (const [key, label] of [['flours', 'Flour'], ['mixins', 'Mix-ins']]) {
    const from = parts(a[key]), to = parts(b[key]);
    if (!sameParts(from, to, exact ? 0.04 : 0.5)) out.push({ key, label, unit: 'parts', from, to });
  }
  if (a.proof !== b.proof) out.push({ key: 'proof', label: 'Fridge', unit: 'proof', from: a.proof, to: b.proof });
  return out;
}
/** Moves a recipe to the chosen changes, keeping its size and whether it is entered as percentages or weights. */
export function applyChanges(r, changes) {
  const p = asPercent(r), out = { ...p, mode: 'percent', levain: { ...p.levain } }, keys = changes.map(c => c.key);
  for (const { key, to } of changes) {
    if (key === 'levainPct') out.levain.pct = to;
    else if (key === 'ratio') out.levain.ratio = to;
    else if (key === 'levainHydration') out.levain.hydration = to;
    else if (key === 'tempF') out.fermentTempF = to;
    else if (key === 'foldCount') out.folds = { count: to, everyMin: foldPlan(out).everyMin };
    else if (key === 'foldEvery') out.folds = { count: foldPlan(out).count, everyMin: to };
    else if (key === 'flours') { const rest = sum(to.slice(1).map(f => f.pct)); out.flours = to.map((f, i) => ({ ...f, pct: i ? f.pct : +(100 - rest).toFixed(1) })); }
    else if (key === 'mixins') out.mixins = to.map(m => ({ ...m }));
    else out[key] = to;
  }
  // Goal times would work the levain out again and undo these.
  if (keys.includes('levainPct') || keys.includes('ratio')) out.goals = null;
  if (r.mode !== 'weights') return { ...out, mode: r.mode };
  const w = toWeights(out);
  if (!(r.weights.seed > 0)) Object.assign(w.weights, { seed: null, feedFlour: null, feedWater: null });
  else if (!keys.includes('ratio') && !keys.includes('levainHydration')) {
    const k = w.weights.levain / r.weights.levain;
    for (const x of ['seed', 'feedFlour', 'feedWater']) w.weights[x] = r.weights[x] == null ? null : +(r.weights[x] * k).toFixed(1);
  }
  return w;
}

/**
 * A new recipe from what a bake really used: amounts, loaf size, folding and oven. The bake's own recipe is left alone.
 * lessons: extra changes to include, as from recipeChanges. Returns {recipe, changes}, where changes compares it with the bake's plan
 * and oven says whether the oven differs.
 */
export function recipeFromBake(b, lessons = []) {
  const plan = b.recipe, made = asMade(b), skip = ['tempF', 'riseTarget', 'proof'];
  let r;
  if (plan.mode === 'weights') r = { ...made, roomTempF: plan.roomTempF, flours: made.flours.filter(f => f.weight > 0), mixins: made.mixins.filter(m => m.weight > 0) };
  else {
    const changes = recipeChanges(plan, made, true).filter(x => !skip.includes(x.key));
    r = applyChanges(plan, changes);
    if (changes.some(x => x.key === 'loafWeight')) r.weightMode = 'dough'; // what was weighed out is always dough
  }
  if (lessons.length) r = applyChanges(r, lessons);
  // Recipes keep the temperature for a conventional oven, so undo the fan.
  const from = calculate(plan).bake, to = calculate(made).bake, { setF, ...oven } = { ...plan.oven, ...made.oven };
  const hotter = setF != null && from && to && to.stillF !== from.stillF && ovenInRange(to.stillF);
  if (hotter) { oven.hereF = to.stillF; oven.tempF = null; }
  // The kitchen's altitude and oven type are settings, not part of a recipe.
  const { id, updated, history, altitudeFt, convection, ...recipe } = { ...r, oven };
  return { recipe: JSON.parse(JSON.stringify(recipe)), changes: recipeChanges(plan, recipe, true),
    oven: Boolean(hotter) || (oven.vessel ?? 'covered') !== (plan.oven?.vessel ?? 'covered') };
}

// --- Validation -------------------------------------------------------------
// Only values that can't be calculated are errors. Unusual values get a suggestion instead.
const MIN_TEMP = 33, MAX_TEMP = 95;
export function validate(r) {
  const errors = [];
  const check = (v, label, positive) => {
    if (typeof v !== 'number' || !Number.isFinite(v)) errors.push(`Enter a number for ${label}.`);
    else if (v < 0 || (positive && v === 0)) errors.push(`The ${label} must be ${positive ? 'more than 0' : '0 or more'}.`);
  };
  check(r.loaves, 'number of loaves', true);
  check(r.loafWeight, 'loaf weight', true);
  if (r.weightMode === 'baked') { check(r.bakeLoss, 'baking loss'); if (r.bakeLoss >= 100) errors.push('The baking loss must be less than 100%.'); }
  check(r.hydration, 'hydration', true);
  check(r.salt, 'salt');
  check(r.levain.pct, 'levain amount', true);
  check(r.levain.hydration, 'levain hydration', true);
  check(r.levain.ratio, 'levain feeding ratio');
  if (r.proof !== 'room' && r.fridgeHours != null) check(r.fridgeHours, 'hours in the fridge', true);
  if (r.riseTarget != null) check(r.riseTarget, 'rise target', true);
  for (const f of r.flours) { check(f.pct, 'flour share'); check(f.protein, 'flour protein'); }
  for (const m of r.mixins) check(m.pct, 'mix-in amount');
  if (r.altitudeFt != null && !(r.altitudeFt >= -1500 && r.altitudeFt <= 20000)) errors.push('Enter an altitude between -1,500 and 20,000 ft (-450 and 6,100 m).');
  const ovenF = r.oven?.tempF ?? r.oven?.hereF;
  if (ovenF != null && !ovenInRange(ovenF)) errors.push('Enter an oven temperature between 300 and 1,000°F (150 and 540°C).');
  const total = sum(r.flours.map(f => f.pct));
  if (Math.abs(total - 100) > 0.05) errors.push(`Flour percentages add up to ${+total.toFixed(1)}%. They need to total 100%.`);
  const t = r.fermentTempF ?? r.roomTempF;
  if (!Number.isFinite(t) || t < MIN_TEMP || t > MAX_TEMP) errors.push('Enter a fermentation temperature between 33 and 95°F (1 and 35°C). Yeast can’t raise dough outside that.');
  return errors;
}

// The mix step is logged when the dough is mixed and kneaded. The published bulk timings count from the levain going in,
// 5-10 minutes earlier, which is well inside their margin.
/** Stretch and fold sets for a recipe. Anything missing or still being typed counts as the usual 4 sets, 30 min apart. endH: from the end of kneading to the last set. */
export function foldPlan(r) {
  const { count: n, everyMin: m } = r.folds ?? {}, count = Number.isInteger(n) && n >= 0 && n <= 12 ? n : 4, everyMin = m >= 5 && m <= 180 ? m : 30;
  return { count, everyMin, endH: count * everyMin / 60 };
}

// --- Recipe -----------------------------------------------------------------
/** calibration: {bulk, levain, bulkN, levainN}; time multipliers learned from logged bakes. */
export function calculate(r, calibration = { bulk: 1, levain: 1, bulkN: 0, levainN: 0 }) {
  const weighed = r.mode === 'weights';
  if (weighed) {
    const missing = weightErrors(r);
    if (missing.length) return { errors: missing };
    r = { ...r, ...fromWeights(r) };
  }
  const errors = validate(r);
  if (errors.length) return { errors };

  const tempF = r.fermentTempF ?? r.roomTempF;
  const H = r.hydration / 100, S = r.salt / 100;
  const p = r.levain.pct / 100, minLh = 0.5 / (0.5 + r.levain.ratio);
  // The starter's own water sets a floor on how stiff the levain can be.
  const lh = Math.max(r.levain.hydration / 100, minLh);
  const mix = sum(r.mixins.map(m => m.pct)) / 100;

  const loafDough = r.weightMode === 'baked' ? r.loafWeight / (1 - r.bakeLoss / 100) : r.loafWeight;
  const doughWeight = loafDough * r.loaves;
  const totalFlour = doughWeight / (1 + H + S + mix);
  const addedFlour = totalFlour / (1 + p / (1 + lh));
  const levain = addedFlour * p;
  const levainFlour = levain / (1 + lh), levainWater = levain - levainFlour;
  const water = totalFlour * H - levainWater;
  if (water <= 0) return { errors: ['The levain already holds more water than this hydration allows. Use less levain or raise the hydration.'] };
  const salt = totalFlour * S;

  const flours = r.flours.filter(f => f.pct > 0).map(f => ({
    ...f, name: f.name || FLOURS[f.type].name, weight: addedFlour * f.pct / 100,
  }));
  const wavg = fn => sum(r.flours.map(f => fn(f) * f.pct / 100));
  // A chosen brand overrides the generic flour's name and protein.
  const lf = { ...FLOURS[r.levain.flour] };
  if (r.levain.flourProtein != null) lf.protein = r.levain.flourProtein;
  if (r.levain.flourName) lf.name = r.levain.flourName;
  const blend = (dough, lev) => (dough * addedFlour + lev * levainFlour) / totalFlour;
  const protein = blend(wavg(f => f.protein), lf.protein);
  const whole = blend(wavg(f => FLOURS[f.type].whole), lf.whole);
  const rye = blend(wavg(f => FLOURS[f.type].rye ? 100 : 0), lf.rye ? 100 : 0);

  // Levain build, 10% extra for what sticks to the jar. The seed is assumed to be 100% hydration.
  const build = levain * 1.1;
  const planned = build / ((0.5 + r.levain.ratio) * (1 + lh));
  const plan = { build, seed: planned, feedFlour: planned * r.levain.ratio, feedWater: Math.max(0, build - planned * (1 + r.levain.ratio)) };
  const w = r.weights;
  const made = weighed && w.seed > 0 ? { build: w.seed + (w.feedFlour || 0) + (w.feedWater || 0), seed: w.seed, feedFlour: w.feedFlour || 0, feedWater: w.feedWater || 0 } : plan;

  const uncertainty = n => n >= 3 ? 0.1 : n ? 0.15 : 0.2;
  const band = (h, n) => ({ hours: h, low: h * (1 - uncertainty(n)), high: h * (1 + uncertainty(n)) });
  const basePeak = levainPeakHours(tempF, r.levain.ratio, levainSpeed(lh * 100, lf.whole));
  const peak = band(basePeak * calibration.levain, calibration.levainN);
  const rise = r.riseTarget ?? targetRise(tempF);
  const speed = doughSpeed({ whole, salt: r.salt, hydration: r.hydration });
  // Thinner air lets the same gas take up more room, so dough reaches a given rise with less fermentation.
  const air = pressureRatio(r.altitudeFt ?? 0);
  const fullBulk = bulkHours(tempF, r.levain.pct, rise * air, speed) * calibration.bulk;
  let warmBulk = fullBulk;
  let roomProof = bulkHours(tempF, r.levain.pct, rise * 1.6 * air, speed) * calibration.bulk - fullBulk;
  const fridgeHours = r.proof === 'room' ? 0 : r.fridgeHours ?? (r.proof === 'bulk' ? 12 : 14);
  let fridgeRise = null;
  if (r.proof === 'bulk') {
    // Refrigerate early, so that the rise while cooling brings the dough to its target.
    const pace = speed / calibration.bulk, rate = growthRate(tempF) * pace;
    warmBulk = Math.max(Math.min(1, fullBulk), fullBulk - fridgeGrowth(tempF, fridgeHours) * pace / rate);
    fridgeRise = Math.round(GAS * r.levain.pct * (Math.exp(warmBulk * rate) - 1) / air);
    // Shaping takes the first hour out of the fridge, while the dough is already warming.
    roomProof = Math.max(1, warmUpHours(tempF, roomProof * rate / pace) - 1);
  }
  const bulk = band(warmBulk, calibration.bulkN);

  const reserve = r.saltAt === 'mix' ? Math.min(water * 0.05, 50) : 0;
  const autolyseHydration = (water - reserve) / addedFlour * 100;
  const autolyseMin = autolyseMinutes({ protein, whole, rye, tempF });

  const a = r.advanced ?? {};
  let waterTempF = null;
  if (a.targetDoughTempF != null) {
    // Heat balance: specific heat relative to water is ~0.43 for flour.
    const fc = addedFlour * 0.43, lc = levainFlour * 0.43 + levainWater;
    const goal = a.targetDoughTempF - (a.frictionF || 0);
    waterTempF = (goal * (fc + lc + water) - fc * (a.flourTempF ?? r.roomTempF) - lc * (a.levainTempF ?? tempF)) / water;
  }

  const lowH = Math.round(60 + (protein - 10) * 3 + whole * 0.08);
  const warnings = [];
  if (r.hydration > lowH + 10) warnings.push(`${r.hydration}% hydration is high for this flour. Expect slack, sticky dough. A comfortable range is about ${lowH}–${lowH + 10}%.`);
  if (r.hydration < lowH - 5) warnings.push(`${r.hydration}% hydration is low for this flour. Expect stiff dough and a tight crumb. A comfortable range is about ${lowH}–${lowH + 10}%.`);
  if (tempF < 65 || tempF > 80) warnings.push('This temperature is outside the 65–80°F (18–27°C) range of the published timings. Treat the times as rough and watch the dough.');
  if (r.levain.pct < 5 || r.levain.pct > 20) warnings.push('The published bulk timings cover 5–20% levain. Outside that range the bulk time is an extrapolation.');
  if (lh > r.levain.hydration / 100 + 1e-6) warnings.push(`With this much starter the levain can’t be stiffer than ${Math.round(lh * 100)}% hydration, so that is used. Feed more flour to go lower.`);
  if (r.levain.ratio === 0) warnings.push('The starter isn’t being fed, so it needs to be at its peak when you use it.');
  else if (r.levain.ratio < 1 || r.levain.ratio > 10) warnings.push('The levain peak time is matched to feeds of 1 to 10 parts flour per part starter. Outside that it is a rough estimate.');
  if (lh < 0.5 || lh > 1.5) warnings.push('Levain hydration is usually 50–150%. Outside that the peak is hard to see and the timing is rough.');
  if (made !== plan && made.build < levain - 0.5) warnings.push('The levain added to the dough weighs more than the levain you built. Check those weights.');
  if (r.proof === 'bulk' && fridgeHours < 6) warnings.push('Dough takes about 4 hours to chill through. With under 6 hours in the fridge, go by the rise.');
  if (r.proof === 'bulk' && tempF < 60) warnings.push('At this temperature cold dough warms and proofs very slowly. The final proof time is rough.');
  const bake = bakePlan({ doughG: loafDough, altitudeFt: r.altitudeFt ?? 0, convection: r.convection, seaLevelF: r.oven?.tempF ?? DEFAULT_OVEN_F, hereF: r.oven?.tempF == null ? r.oven?.hereF : null, vessel: r.oven?.vessel, setF: r.oven?.setF });
  if (bake.ovenF > 500) warnings.push('The suggested oven setting is above 500°F (260°C). Check that your oven, pot and lid handle are rated for it.');
  if (waterTempF != null && r.knead === 'mixer' && rye < 50 && !a.frictionF) warnings.push('A stand mixer warms the dough. Enter that under Mixer friction in Advanced, or the dough will end up warmer than your target.');
  if (rye >= 50) warnings.push('Mostly-rye dough does not rise like wheat dough. Judge bulk by surface cracks and bubbles, not % rise.');
  if (r.salt > 2.5) warnings.push('More than 2.5% salt tastes salty to most people and slows fermentation.');
  if (r.salt < 1.5) warnings.push('Less than 1.5% salt gives weaker dough and faster fermentation.');
  if (autolyseMin && autolyseHydration < 50) warnings.push('Most of the water is in the levain, so the autolyse would be very dry. Skip it, or use less levain.');
  if (waterTempF != null && (waterTempF < 33 || waterTempF > 110)) warnings.push('The target dough temperature needs water that is icy or hot enough to harm the levain. Adjust the target, or warm or cool the flour.');

  const folds = foldPlan(r);
  folds.fits = folds.endH <= bulk.hours;
  if (!folds.fits) warnings.push(`Stretching and folding would take longer than the ${r.proof === 'bulk' ? 'time before the fridge' : 'bulk ferment'}. Use fewer sets, or do them closer together.`);

  // Timeline, in hours from feeding the levain. The autolyse ends as the levain peaks.
  const mixAt = Math.max(peak.hours, autolyseMin / 60);
  const bulkEnd = mixAt + bulk.hours;
  const cold = r.proof === 'bulk';
  const shapeAt = bulkEnd + (cold ? fridgeHours : 0);
  const proofStart = shapeAt + (cold ? 1 : 0.75);
  const steps = [
    { at: mixAt - peak.hours, key: 'levain' },
    ...(autolyseMin ? [{ at: mixAt - autolyseMin / 60, key: 'autolyse' }] : []),
    { at: mixAt, key: 'mix' },
    ...(folds.count > 1 ? [{ at: Math.min(mixAt + folds.everyMin / 60, bulkEnd), key: 'folds' }] : []),
    ...(folds.count ? [{ at: Math.min(mixAt + folds.endH, bulkEnd), key: 'foldsEnd' }] : []),
    ...(cold ? [{ at: bulkEnd, key: 'fridge' }] : []),
    { at: shapeAt, key: 'shape' },
    { at: proofStart, key: 'proof' },
    { at: proofStart + (r.proof === 'cold' ? fridgeHours : roomProof), key: 'bake' },
  ];

  return {
    errors: [], warnings, tempF, doughWeight, loafDough, totalFlour, addedFlour, flours, water, salt, reserve,
    mixins: r.mixins.filter(m => m.pct > 0).map(m => ({ ...m, weight: totalFlour * m.pct / 100 })),
    levain: { weight: levain, flour: levainFlour, water: levainWater, ...made, recorded: made !== plan, hydration: lh * 100, flourName: lf.name },
    prefermentedPct: levainFlour / totalFlour * 100, protein, whole, rye,
    comfortableHydration: [lowH, lowH + 10],
    peak, bulk, rise, roomProof, bake, fridgeRise, fridgeHours, autolyseMin, autolyseHydration, waterTempF, folds, steps, ready: readyAfter(steps, bake, rye),
  };
}

/**
 * What goes into the bowl at each stage, as {items: [{key, name, weight}], total}. autolyse is null when there isn't one.
 * The mix starts from the autolysed dough, so its total is the whole dough.
 */
export function doughStages(c) {
  const stage = items => { const used = items.filter(x => x.weight > 0); return { items: used, total: sum(used.map(x => x.weight)) }; };
  const flours = c.flours.map(f => ({ key: 'flour', name: f.name, weight: f.weight }));
  const levain = { key: 'levain', name: 'Ripe levain', weight: c.levain.weight }, salt = { key: 'salt', name: 'Salt', weight: c.salt };
  const mixins = c.mixins.map(m => ({ key: 'mixin', name: m.name || 'Mix-in', weight: m.weight }));
  if (!c.autolyseMin) return { autolyse: null, mix: stage([...flours, { key: 'water', name: 'Water', weight: c.water }, levain, salt, ...mixins]) };
  const held = c.reserve > 0;
  const autolyse = stage([...flours, { key: 'water', name: 'Water', weight: c.water - c.reserve }, ...(held ? [] : [salt])]);
  return { autolyse, mix: stage([{ key: 'autolyse', name: 'Autolysed dough', weight: autolyse.total }, levain, ...(held ? [{ key: 'water', name: 'Water you kept back', weight: c.reserve }, salt] : []), ...mixins]) };
}

// --- Planning from goal times -----------------------------------------------
/** Finds x in [lo, hi] where the steadily rising or falling f reaches goal. */
function bisect(f, lo, hi, goal) {
  const rising = f(hi) > f(lo);
  for (let i = 0; i < 40; i++) {
    const mid = Math.sqrt(lo * hi);
    if ((f(mid) < goal) === rising) lo = mid; else hi = mid;
  }
  return Math.sqrt(lo * hi);
}

/**
 * Works out the feeding ratio and levain % that meet r.goals, by running calculate() in reverse.
 * A blank goal leaves its value alone. missed lists goals that no amount can reach, with the reachable range;
 * the closest amount is used. warmerF/coolerF is a fermentation temperature that would meet the bulk goal
 * with a usual 5-20% levain, when the solved amount is outside that.
 */
export function solveLevain(r, calibration) {
  const levain = { ...r.levain, pct: r.levain.pct > 0 ? r.levain.pct : 20, ratio: r.levain.ratio > 0 ? r.levain.ratio : 2 };
  const missed = [], out = { levain, missed, altTempF: null, altPct: null };
  const read = (what, patch, more) => {
    const c = calculate({ ...r, ...more, mode: 'percent', levain: { ...levain, ...patch } }, calibration);
    return c.errors.length ? null : c[what].hours;
  };
  const solve = (key, what, goal, lo, hi) => {
    if (!(goal > 0)) return;
    const f = x => read(what, { [key]: x });
    while (hi > lo && f(hi) == null) hi *= 0.8; // a very large levain can hold more water than the dough allows
    if (hi <= lo || f(lo) == null) return;
    const ends = [f(lo), f(hi)], shortest = Math.min(...ends), longest = Math.max(...ends);
    if (goal < shortest || goal > longest) {
      missed.push({ key, short: goal < shortest, shortest, longest });
      levain[key] = +((goal < shortest) === (ends[0] < ends[1]) ? lo : hi).toFixed(2);
    } else levain[key] = +bisect(f, lo, hi, goal).toFixed(2);
  };
  solve('ratio', 'peak', r.goals?.levainH, 0.05, 50);
  solve('pct', 'bulk', r.goals?.bulkH, 0.5, 100);
  const usual = clamp(levain.pct, 5, 20), goal = r.goals?.bulkH;
  if (goal > 0 && usual !== levain.pct) {
    const f = t => read('bulk', { pct: usual }, { fermentTempF: t });
    if (f(65) != null && goal <= f(65) && goal >= f(80)) { out.altTempF = bisect(f, 65, 80, goal); out.altPct = usual; }
  }
  return out;
}

// --- Learning from bakes ----------------------------------------------------
export const hoursBetween = (a, b) => {
  const h = (new Date(b) - new Date(a)) / 36e5;
  return a && b && h > 0 ? h : null;
};
/** Bulk time outside the fridge. */
export const bulkActual = b => hoursBetween(b.times?.mixed, b.recipe.proof === 'bulk' ? b.times?.fridge : b.times?.bulkEnd);
/**
 * From feeding the levain to its peak. Saying it had peaked when mixing (b.levainPeak 'yes') makes the mixing time the peak.
 * Older bakes may have their own time for the peak, which is more exact.
 */
export function levainActual(b) {
  const { fed, peaked, mixed } = b.times ?? {};
  if (b.levainPeak === 'early') return null;
  if (b.levainPeak === 'yes' && mixed && !(peaked && Date.parse(peaked) <= Date.parse(mixed))) return hoursBetween(fed, mixed);
  return hoursBetween(fed, peaked);
}

/**
 * Compares logged times with the uncalibrated model at the temperature and rise actually measured.
 * b.skipTiming leaves a bake out. b.levainPeak is 'yes', 'early' (mixed before it peaked) or 'unsure'; only a peak someone is sure of counts.
 */
export function calibrate(bakes) {
  const bulk = [], lev = [];
  for (const b of bakes.filter(x => !x.skipTiming).sort((x, y) => y.date.localeCompare(x.date))) {
    const r = asMade(b), base = calculate(r);
    if (base.errors.length) continue;
    const bh = bulkActual(b), rise = r.proof === 'bulk' ? b.actual?.fridgeRisePct : b.actual?.risePct;
    if (bh && rise > 0 && b.actual.doughTempF) {
      const tempF = clamp(b.actual.doughTempF, MIN_TEMP, MAX_TEMP);
      bulk.push(Math.log(bh / bulkHours(tempF, r.levain.pct, rise * pressureRatio(r.altitudeFt ?? 0), doughSpeed({ whole: base.whole, salt: r.salt, hydration: r.hydration }))));
    }
    const lvh = b.levainPeak === 'unsure' ? null : levainActual(b);
    if (lvh && base.peak.hours > 0) lev.push(Math.log(lvh / base.peak.hours));
  }
  // Latest 10 bakes, pulled toward 1 while there is little data; mistyped times are capped.
  const factor = v => { const x = v.slice(0, 10).map(k => clamp(k, -0.7, 0.7)); return Math.exp(sum(x) / (x.length + 1)); };
  return { bulk: factor(bulk), levain: factor(lev), bulkN: Math.min(10, bulk.length), levainN: Math.min(10, lev.length) };
}

/**
 * The speeds to plan with: the chosen starter's own, or until it has logged bakes, everything the person has baked.
 * Bakes from before altitude was recorded were made in the same kitchen; kitchen(recipe) fills that in, or altitude would count twice.
 */
export function starterPace(bakes, starterId, kitchen = r => r) {
  const from = list => calibrate(list.map(b => b.recipe.altitudeFt == null ? { ...b, recipe: kitchen(b.recipe) } : b)), all = from(bakes);
  if (!starterId) return all;
  const own = from(bakes.filter(b => b.recipe.starterId === starterId));
  return { ...(own.bulkN ? { bulk: own.bulk, bulkN: own.bulkN } : { bulk: all.bulk, bulkN: all.bulkN }), ...(own.levainN ? { levain: own.levain, levainN: own.levainN } : { levain: all.levain, levainN: all.levainN }) };
}

/**
 * Fits someone else's recipe to your starter and kitchen. Starters differ in how fast they work, so the same amounts take a different time.
 * This keeps the times, by changing how the levain is fed and how much goes in, and sets the oven for your altitude.
 * theirs and mine are {pace, altitudeFt, convection}, with pace from starterPace(). Times are hours, as {levainH, bulkH}:
 * theirs, sameAmounts (the recipe unchanged, with your starter) and adapted. missed lists times your starter can't match.
 * known says whether each starter has any logged bakes behind its speed. Returns null if the recipe can't be calculated.
 */
export function adaptRecipe(r, theirs, mine) {
  const at = k => ({ altitudeFt: k.altitudeFt ?? 0, convection: Boolean(k.convection) });
  let recipe = { ...r, levain: { ...r.levain }, oven: { ...r.oven } };
  if (r.mode === 'weights') {
    const d = fromWeights(r); if (!d) return null;
    const { weights, ...rest } = recipe;
    recipe = { ...rest, mode: 'percent', hydration: d.hydration, salt: d.salt, weightMode: 'dough', loafWeight: d.loafWeight, levain: { ...recipe.levain, ...d.levain },
      flours: r.flours.map((f, n) => ({ ...f, pct: d.flours[n].pct })), mixins: r.mixins.map((m, n) => ({ ...m, pct: d.mixins[n].pct })) };
  }
  const times = (x, k) => { const c = calculate({ ...x, ...at(k) }, k.pace); return c.errors.length ? null : { levainH: c.peak.hours, bulkH: c.bulk.hours }; };
  const before = times(recipe, theirs), sameAmounts = times(recipe, mine);
  if (!before || !sameAmounts) return null;
  const fed = recipe.levain.ratio > 0, off = k => Math.abs(sameAmounts[k] / before[k] - 1) >= 0.02; // closer than that isn't worth changing
  const goals = { levainH: fed && off('levainH') ? before.levainH : null, bulkH: off('bulkH') ? before.bulkH : null };
  const { levain, missed } = solveLevain({ ...recipe, ...at(mine), goals }, mine.pace), tidy = x => +x.toPrecision(3);
  if (goals.levainH) recipe.levain.ratio = tidy(levain.ratio);
  if (goals.bulkH) recipe.levain.pct = tidy(levain.pct);
  // Their own oven temperature suits their altitude. One from sea level is converted anyway.
  const was = recipe.oven.tempF == null ? recipe.oven.hereF : null, now = was == null ? null : was - ovenBoost(theirs.altitudeFt ?? 0) + ovenBoost(mine.altitudeFt ?? 0);
  if (now != null) recipe.oven.hereF = now;
  return { recipe, theirs: before, sameAmounts, adapted: times(recipe, mine) ?? sameAmounts, changed: Boolean(goals.levainH || goals.bulkH), missed,
    oven: was != null && now !== was ? { from: was, to: now } : null, known: { theirs: Boolean(theirs.pace?.bulkN || theirs.pace?.levainN), mine: Boolean(mine.pace?.bulkN || mine.pace?.levainN) } };
}

// --- Following a bake -------------------------------------------------------
/** Which logged time belongs to each timeline step. */
export const STEP_TIME = { levain: 'fed', autolyse: 'autolyse', mix: 'mixed', folds: 'folds', foldsEnd: 'foldsEnd', fridge: 'fridge', shape: 'bulkEnd', proof: 'proof', bake: 'baked' };
// Easy to forget to log, so these pass on their own once their estimated time is gone. The last fold is asked for.
const PASSES = ['autolyse', 'folds'];
const ORDER = ['levain', 'autolyse', 'mix', 'folds', 'foldsEnd', 'fridge', 'shape', 'proof', 'bake'];

/** When the bread can be cut: baked (the middle of its range), then cooled for 2 h, or a day for mostly rye. Hours, counted like the steps. */
function readyAfter(steps, bake, rye) {
  const bakeH = (bake.low + bake.high) / 120, coolH = rye >= 50 ? 24 : 2;
  return { at: steps.find(s => s.key === 'bake').at + bakeH + coolH, bakeH, coolH };
}

/** The first pair of logged steps in the wrong order, as [earlier step, later step], or null. */
function clash(T) {
  const logged = ORDER.filter(k => T[k] != null), i = logged.findIndex((k, n) => n && T[k] < T[logged[n - 1]]);
  return i > 0 ? [logged[i - 1], logged[i]] : null;
}
/**
 * The fewest AM/PM or one-day corrections (up to 3) that put logged steps back in order. Where several would do,
 * picks the one whose gaps are nearest the plan, then the one that moves later steps. T and planned map step keys to ms. Returns [{key, to}] or null.
 */
export function suggestTimeFix(T, planned) {
  const keys = Object.keys(T), H12 = 432e5;
  const options = k => [T[k] + (new Date(T[k]).getHours() < 12 ? H12 : -H12), T[k] + 2 * H12, T[k] - 2 * H12];
  const misfit = t => {
    const s = keys.filter(k => planned[k] != null).sort((a, b) => planned[a] - planned[b]);
    return sum(s.slice(1).map((k, i) => Math.abs((t[k] - t[s[i]]) - (planned[k] - planned[s[i]]))));
  };
  for (let size = 1; size <= 3; size++) {
    let best = null;
    const walk = (from, t, changed) => {
      if (changed.length === size) {
        if (!clash(t)) { const score = misfit(t); if (!best || score <= best.score) best = { score, fix: changed.map(key => ({ key, to: t[key] })) }; }
        return;
      }
      for (let i = from; i < keys.length; i++) for (const to of options(keys[i])) walk(i + 1, { ...t, [keys[i]]: to }, [...changed, keys[i]]);
    };
    walk(0, T, []);
    if (best) return best.fix;
  }
  return null;
}

/**
 * Timeline for a logged bake: logged times where there are any, estimates around them.
 * A measured dough temperature replaces the planned one from mixing onward.
 * unanchored: nothing says when the bake happened, so the times are placeholders.
 * b.pin {step, time} plans one step, or 'ready', for a set time. With nothing logged, every step moves with it. After that the dough
 * sets the pace, so the fridge time changes to fit (or, without one, the wait before that step). Logged steps never move.
 */
export function bakeTimeline(b, calibration, now = Date.now()) {
  const made = asMade(b), plan = calculate(made, calibration);
  if (plan.errors.length) return null;
  const measured = b.actual?.doughTempF;
  const useMeasured = measured >= MIN_TEMP && measured <= MAX_TEMP;
  const live = useMeasured ? calculate({ ...made, fermentTempF: measured }, calibration) : plan;
  const T = Object.fromEntries(Object.entries(b.times ?? {}).filter(([, v]) => v).map(([k, v]) => [k, Date.parse(v)]));
  T.mixed ??= T.knead; // kneading used to be logged on its own
  for (const k of ['mixed', 'knead']) if (k === 'knead' || T[k] == null) delete T[k];
  if (b.levainPeak === 'early') delete T.peaked; // it never got there
  const started = Object.keys(T).length > 0, unanchored = !b.planStart && !b.pin && !started;
  const start = b.planStart ? Date.parse(b.planStart) : new Date(`${b.date}T08:00`).getTime() || now;

  const at = (c, k) => c.steps.find(s => s.key === k).at * 36e5;
  const gap = (c, from, to) => at(c, to) - at(c, from);
  const cold = b.recipe.proof === 'bulk';
  const bulkMs = live.bulk.hours * 36e5;
  // Work back from the earliest logged step when the ones before it weren't logged.
  const proof0 = T.proof ?? (T.baked != null ? T.baked - gap(live, 'proof', 'bake') : null);
  const shape0 = T.bulkEnd ?? (proof0 != null ? proof0 - gap(live, 'shape', 'proof') : null);
  const bulkStop = cold ? T.fridge ?? (shape0 != null ? shape0 - gap(live, 'fridge', 'shape') : null) : shape0;
  const peakGap = gap(plan, 'levain', 'mix'), restMs = plan.autolyseMin * 6e4;
  const rested = T.autolyse != null ? T.autolyse + restMs : -Infinity;
  const firstFold = plan.folds.everyMin * 6e4;
  const mix = T.mixed ?? (T.folds != null ? T.folds - firstFold
    : T.foldsEnd != null ? T.foldsEnd - plan.folds.endH * 36e5
    : T.peaked != null ? Math.max(T.peaked, rested)
    : T.fed != null ? Math.min(Math.max(T.fed + peakGap, rested), bulkStop ?? Infinity)
    : T.autolyse != null ? rested
    : bulkStop != null ? bulkStop - bulkMs : start + peakGap);

  // First estimate for each step, then hold every estimate between the logged steps around it.
  const t = { mix };
  t.levain = Math.min(mix - peakGap, T.autolyse ?? Infinity, T.peaked ?? Infinity);
  t.autolyse = mix - restMs;
  t.folds = mix + firstFold;
  t.foldsEnd = (T.folds ?? t.folds) + (plan.folds.count - 1) * firstFold;
  if (cold) t.fridge = bulkStop ?? mix + bulkMs;
  t.shape = cold ? (T.fridge ?? t.fridge) + gap(live, 'fridge', 'shape') : bulkStop ?? mix + bulkMs;
  t.proof = proof0 ?? (T.bulkEnd ?? t.shape) + gap(live, 'shape', 'proof');
  t.bake = (T.proof ?? t.proof) + gap(live, 'proof', 'bake');

  const keys = plan.steps.map(s => s.key);
  const readyMs = ((b.actual?.bakeMin > 0 ? b.actual.bakeMin / 60 : live.ready.bakeH) + live.ready.coolH) * 36e5;
  let pin = null;
  if (b.pin) {
    const key = b.pin.step === 'ready' ? 'bake' : b.pin.step, time = Date.parse(b.pin.time), i = keys.indexOf(key), last = keys.findLastIndex(k => T[STEP_TIME[k]] != null);
    const goal = time - (b.pin.step === 'ready' ? readyMs : 0);
    if (i > last && goal) {
      pin = { step: b.pin.step, time, late: started && goal < Math.max(...Object.values(T)) };
      if (!pin.late) {
        // The first step that moves: everything from it on keeps its spacing.
        const chill = keys.indexOf(cold ? 'fridge' : b.recipe.proof === 'cold' ? 'proof' : ''), flex = chill >= 0 && chill < i && last <= chill;
        const first = !started ? 0 : Math.max(last + 1, flex ? chill + 1 : key === 'mix' && keys.includes('autolyse') ? keys.indexOf('autolyse') : key === 'proof' ? keys.indexOf('shape') : i);
        const by = goal - t[key], before = first && (T[STEP_TIME[keys[first - 1]]] ?? t[keys[first - 1]]);
        if (first) pin.gap = { from: keys[first - 1], to: keys[first], needH: (t[keys[first]] - before) / 36e5, haveH: (t[keys[first]] + by - before) / 36e5, chill: flex && first === chill + 1 };
        // Sooner than the dough can get there: leave the estimates alone, and say when it could be.
        if (pin.gap?.haveH < 0) pin.soonest = time + (pin.gap.chill ? Math.min(8, pin.gap.needH) - pin.gap.haveH : pin.gap.needH - pin.gap.haveH) * 36e5;
        else for (const k of keys.slice(first)) t[k] += by;
        if (!started && t[keys[0]] < now - 15 * 6e4) pin.missed = t[keys[0]];
      }
    }
  }
  const steps = keys.map(key => ({ key, time: T[STEP_TIME[key]] ?? t[key], logged: T[STEP_TIME[key]] != null }));
  let limit = Infinity;
  for (const s of [...steps].reverse()) { if (!s.logged) s.time = Math.min(s.time, limit); limit = Math.min(limit, s.time); }
  limit = -Infinity;
  for (const s of steps) { if (!s.logged) s.time = Math.max(s.time, limit); limit = Math.max(limit, s.time); }

  // Logging a step means the ones before it are over.
  const last = steps.findLastIndex(s => s.logged);
  steps.forEach((s, i) => { s.done = s.logged || i < last || (!unanchored && PASSES.includes(s.key) && s.time <= now && Boolean(steps[i - 1]?.done)); });
  const next = steps.find(s => !s.done);
  if (next) next.next = true;
  const byStep = Object.fromEntries(steps.filter(s => s.logged).map(s => [s.key, T[STEP_TIME[s.key]]]));
  const outOfOrder = clash(byStep);
  const planned = Object.fromEntries(live.steps.map(s => [s.key, s.at * 36e5]));
  const fix = outOfOrder && suggestTimeFix(byStep, planned);
  const held = pin && !pin.late && !pin.soonest;
  if (held && pin.step !== 'ready') steps.find(s => s.key === pin.step).pinned = true;
  const ready = { time: steps.at(-1).time + readyMs, pinned: Boolean(held) && pin.step === 'ready', coolH: live.ready.coolH };
  return { steps, ready, pin, plan, live, measured: useMeasured && measured !== plan.tempF ? measured : null, outOfOrder, fix, unanchored };
}

/**
 * The group of ingredients (or the bake) someone following this timeline needs now: 'levain', 'autolyse', 'mix', 'folds', 'bake', 'review' or null.
 * It follows the timeline's next step, except where that would hide something still in use.
 */
export function currentStage(tl, now = Date.now()) {
  const step = k => tl.steps.find(s => s.key === k), rest = step('autolyse'), bake = step('bake'), next = tl.steps.find(s => s.next)?.key;
  if (bake.logged) return 'review';
  if (next === 'mix') {
    // An autolyse nobody logged passes on its own when it's due to start; keep it up until the rest is over.
    const resting = rest && !rest.logged && (!rest.done || now < rest.time + tl.plan.autolyseMin * 6e4);
    return resting ? 'autolyse' : 'mix';
  }
  if (next === 'foldsEnd') return 'folds';
  return ['levain', 'autolyse', 'folds', 'bake'].includes(next) ? next : null;
}

/** Bake is logged as the loaf goes into the oven, so its times are needed for a while after that. */
export function inOven(tl, now = Date.now()) {
  const bake = tl.steps.find(s => s.key === 'bake');
  return Boolean(bake.logged) && now >= bake.time && now - bake.time < 2 * 36e5;
}

export const RATINGS = { crumb: 'Crumb', spring: 'Oven spring', crust: 'Crust', flavor: 'Flavor' };
export function score(b) {
  const v = Object.keys(RATINGS).map(k => b.ratings?.[k]).filter(Boolean);
  return v.length ? sum(v) / v.length : null;
}

/** Next-bake advice. The ±10 point rise step follows The Sourdough Journey's two-factor method. */
export function advise(b) {
  const out = [], c = calculate(b.recipe);
  if (c.errors.length) return { tips: out, changes: {} };
  const changes = {}, a = b.actual ?? {}, reached = a.risePct || c.rise;
  if (b.proofing === 'under') { changes.riseTarget = clamp(Math.round(reached + 10), 10, 200); out.push(`Underproofed at ${reached}% rise. Let bulk run to about ${changes.riseTarget}% next time.`); }
  if (b.proofing === 'over') { changes.riseTarget = clamp(Math.round(reached - 10), 10, 200); out.push(`Overproofed at ${reached}% rise. End bulk at about ${changes.riseTarget}% next time.`); }
  if (b.proofing === 'right') { changes.riseTarget = clamp(Math.round(reached), 10, 200); out.push(`Fermentation was right at ${reached}% rise. Keep that target and change only one other thing.`); }
  if (a.doughTempF && Math.abs(a.doughTempF - c.tempF) >= 2 && a.doughTempF >= MIN_TEMP && a.doughTempF <= MAX_TEMP) {
    changes.fermentTempF = a.doughTempF;
    out.push({ planned: c.tempF, measured: a.doughTempF });
  }
  return { tips: out, changes };
}

export const FACTORS = [
  ['Hydration', '%', b => b.recipe.hydration],
  ['Salt', '%', b => b.recipe.salt],
  ['Levain', '%', b => b.recipe.levain.pct],
  ['Protein', '%', (b, c) => c.protein],
  ['Whole grain', '%', (b, c) => c.whole],
  ['Dough temperature', 'temp', b => b.actual?.doughTempF],
  ['Rise at end of bulk', '%', b => b.actual?.risePct],
  ['Bulk time outside the fridge', 'h', b => bulkActual(b)],
  ['Stretch and fold sets', '', b => b.recipe.folds ? foldPlan(b.recipe).count : null],
  ['Time between folds', ' min', b => b.recipe.folds && foldPlan(b.recipe).count ? foldPlan(b.recipe).everyMin : null],
  ['Kneading to last fold', 'h', b => hoursBetween(b.times?.mixed, b.times?.foldsEnd)],
  ['Indoor humidity', '%', b => b.actual?.humidity],
  ['Oven setting', 'temp', b => b.actual?.ovenF],
  ['Bake time', ' min', b => b.actual?.bakeMin],
  ['Temperature inside the loaf', 'temp', b => b.actual?.internalF],
  ['pH at end of bulk', '', b => b.actual?.ph],
];
export const factorValues = b => {
  b = { ...b, recipe: asMade(b) };
  const c = calculate(b.recipe);
  return FACTORS.map(([label, unit, fn]) => ({ label, unit, value: c.errors.length ? null : fn(b, c) ?? null }));
};
