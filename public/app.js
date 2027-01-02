import {
  FLOURS, RATINGS, calculate, calibrate, defaultRecipe, targetRise, score, inOven, advise, factorValues,
  bulkActual, levainActual, toC, toF, blankWeights, fromWeights, toWeights, bakeTimeline, STEP_TIME, labelProtein, solveLevain, DEFAULT_OVEN_F, bakePlan, starterPace, adaptRecipe,
  plannedWeights, madeRecipe, asMade, recipeChanges, applyChanges, doughStages, ovenInRange, currentStage, foldPlan, recipeFromBake,
} from './calc.js';

import { BRANDS } from './brands.js';
import { scheduleError } from './calendar.js';

const main = document.getElementById('main');
const state = { recipes: [], bakes: [], starters: [], flours: [], settings: {}, shared: { recipes: [], bakes: [], starters: [] }, backup: null, user: null, users: null };
const uid = () => crypto.randomUUID?.() ?? '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, c => (+c ^ crypto.getRandomValues(new Uint8Array(1))[0] & 15 >> +c / 4).toString(16)); // plain http on a LAN has no randomUUID
const clone = x => JSON.parse(JSON.stringify(x));

// --- DOM and formatting -----------------------------------------------------
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k in el && k !== 'list') el[k] = v;
    else el.setAttribute(k, v);
  }
  el.append(...kids.flat(Infinity).filter(k => k != null && k !== false));
  return el;
}
const celsius = () => state.settings.unit === 'C';
const deg = () => celsius() ? '°C' : '°F';
const temp = f => f == null ? '–' : `${Math.round(celsius() ? toC(f) : f)}${deg()}`;
const num = (v, d = 1) => v == null ? '–' : String(+v.toFixed(d));
const grams = g => `${g < 20 ? num(g) : Math.round(g)} g`;
const dur = hrs => { if (hrs == null) return '–'; const m = Math.round(hrs * 60); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`; };
const rough = hrs => num(Math.round(hrs * 2) / 2);
const range = b => `${rough(b.low)}–${rough(b.high)} h`;
const localInput = d => { const x = new Date(d); return new Date(x - x.getTimezoneOffset() * 6e4).toISOString().slice(0, 16); };
const clock = d => new Date(d).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });
/** With the date too, as a bake can be planned more than a week ahead. */
const dated = d => `${new Date(d).toLocaleDateString([], { weekday: 'short', month: 'numeric', day: 'numeric' })}, ${new Date(d).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
const day = s => new Date(s + 'T12:00').toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric' });
// Altitude and oven type belong to the kitchen, so they live in settings and are stamped onto each bake.
const kitchen = r => ({ ...r, altitudeFt: state.settings.altitudeFt ?? 0, convection: Boolean(state.settings.convection) });
const learn = (bakes, starterId) => starterPace(bakes, starterId, kitchen);
const cal = r => learn(state.bakes, r?.starterId);
const ovenTemp = f => celsius() ? `${Math.round(toC(f) / 5) * 5}°C` : `${Math.round(f / 5) * 5}°F`;
const height = ft => celsius() ? `${Math.round(ft * 0.3048).toLocaleString()} m` : `${Math.round(ft).toLocaleString()} ft`;
const scoreText = b => { const s = score(b); return s ? `${num(s)} / 5` : 'Not rated'; };

let statusTimer;
function say(msg, sticky) {
  const el = document.getElementById('status'); el.textContent = msg;
  clearTimeout(statusTimer); if (!sticky) statusTimer = setTimeout(() => { el.textContent = ''; }, 3500);
}
async function api(method, path, body, raw) {
  let res;
  try { res = await fetch('api/' + path, { method, body: raw ? body : body && JSON.stringify(body) }); }
  catch { throw new Error('Can’t reach the server. Check that the app is still running.'); }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && state.user) { state.user = null; visit++; refreshBake = refreshMenus = () => {}; signInView(); }
  if (!res.ok) throw Object.assign(new Error(data.error || 'The server could not complete that.'), { need: data.need });
  return data;
}
const attempt = fn => async e => { try { await fn(e); } catch (err) { if (!err.cancelled) say(err.message, true); } };
/** Runs something only an administrator can do, asking for a code first if the tools have locked again. */
async function asAdmin(fn) {
  try { return await fn(); } catch (e) { if (e.need !== 'code') throw e; }
  await new Promise((done, stop) => {
    const f = { code: '' }, wrong = h('p', { className: 'error', role: 'alert' }); let ok = false;
    const box = h('dialog', { className: 'ask', 'aria-labelledby': 'code-title', onclose: () => { box.remove(); if (ok) done(); else stop(Object.assign(new Error('Cancelled'), { cancelled: true })); } },
      h('form', { onsubmit: async e => { e.preventDefault(); try { await api('POST', 'twostep/unlock', f); ok = true; box.close(); } catch (err) { wrong.textContent = err.message; } } },
        h('h2', { id: 'code-title' }, 'Confirm it’s you'), h('p', null, 'Administrator tools lock after 15 minutes. Enter a code from your authenticator app to open them again.'), codeField(f), wrong,
        h('div', { className: 'row' }, h('button', { className: 'primary' }, 'Continue'), h('button', { type: 'button', onclick: () => box.close() }, 'Cancel'))));
    document.querySelector('main').append(box); box.showModal();
  });
  return fn();
}
const codeField = (f, hint = 'Or one of your recovery codes') => field('Code', f, 'code', { type: 'text', autocomplete: 'one-time-code', autocapitalize: 'none', spellcheck: false, required: true, hint });
let settingsTimer;
function saveSettings() {
  clearTimeout(settingsTimer);
  settingsTimer = setTimeout(attempt(sendSettings), 500);
}
const sendSettings = () => { settingsTimer = null; return api('PUT', 'settings', { altitudeFt: state.settings.altitudeFt ?? null, convection: Boolean(state.settings.convection) }); };
async function flushSettings() { if (settingsTimer) { clearTimeout(settingsTimer); await sendSettings(); } }
async function load() {
  const data = await api('GET', 'state');
  if (state.user && state.user.id !== data.user.id) { location.reload(); return new Promise(() => {}); } // someone else signed in from another tab
  if (!state.user) openSavedDraft(data.user.id);
  Object.assign(state, data);
  document.querySelector('nav').hidden = false;
  // A server from before this check doesn't send it, which also means it needs restarting.
  document.getElementById('restart').hidden = data.restart === false;
}
const upsert = (list, item) => { const i = list.findIndex(x => x.id === item.id); if (i < 0) list.push(item); else list[i] = item; };

// --- Form fields ------------------------------------------------------------
function field(label, obj, key, { unit, hint, onchange, type = 'number', ...props } = {}) {
  const isTemp = unit === 'temp', v = obj[key];
  const shown = v == null ? '' : isTemp ? num(celsius() ? toC(v) : v) : v;
  const input = h(type === 'textarea' ? 'textarea' : 'input', {
    ...(type === 'textarea' ? {} : { type }), ...(type === 'number' ? { step: 'any', inputMode: 'decimal' } : {}), ...props, value: shown,
    oninput: () => {
      let x = input.value;
      if (type === 'number') { x = x === '' ? null : Number(x); if (isTemp && x != null && celsius()) x = toF(x); }
      obj[key] = x; onchange?.(x);
    },
  });
  return h('label', null, label, unit && h('span', { className: 'unit' }, ` (${isTemp ? deg() : unit})`), input, hint && h('small', null, hint));
}
function select(label, obj, key, options, onchange, hint) {
  const el = h('select', { onchange: () => { obj[key] = el.value; onchange?.(el.value); } }, Object.entries(options).map(([v, t]) => h('option', { value: v }, t)));
  el.value = obj[key];
  return h('label', null, label, el, hint && h('small', null, hint));
}
function choices(label, obj, key, options, onchange) {
  const name = uid();
  return h('fieldset', null, h('legend', null, label), h('div', { className: 'choices' }, options.map(([v, t]) =>
    h('label', null, h('input', { type: 'radio', name, checked: obj[key] === v, onchange: () => { obj[key] = v; onchange?.(); } }), h('span', null, t)))));
}
// What each score and proofing level looks like. The pictures are public/examples/<key>-<position, from 1>.svg.
const EXAMPLES = {
  proofing: { note: 'Look at how the holes are spread as well as how big they are. A few huge holes in tight crumb means underproofed, not open.', levels: [
    ['Underproofed', 'A few large tunnels surrounded by tight, dense crumb. It can feel gummy, and the loaf may have burst at the side.'],
    ['Just right', 'Holes of different sizes spread all the way through, in a light, springy crumb and a well-risen loaf.'],
    ['Overproofed', 'Many small holes crowded together, in a flatter loaf that barely rose in the oven. It may taste quite sour.']] },
  crumb: { note: 'Judge it against what you were making. Whole grain and sandwich loaves are meant to have smaller holes.', levels: [
    ['Dense and gummy', 'Hardly any holes, with a damp, sticky band along the bottom.'], ['Tight, with big gaps', 'Dense overall, with a few large holes under the crust.'],
    ['Even but close', 'Small, regular holes. Light enough to enjoy.'], ['Open', 'A good mix of small and medium holes, all the way through.'], ['Open and airy', 'Holes of many sizes, spread evenly, with thin walls and no gummy patches.']] },
  spring: { note: 'Oven spring is how much the loaf rises in the first part of the bake.', levels: [
    ['Flat', 'Spread out, with cuts that never opened.'], ['Low', 'A little rise. The cuts opened slightly.'], ['Moderate', 'A rounded top, with cuts that opened partway.'],
    ['Tall', 'A high, rounded loaf with wide open cuts.'], ['Tall, with an ear', 'Full and round, with a crisp flap lifted along the cut.']] },
  crust: { note: 'Burnt and bitter scores low too. Stop at deep brown, before black.', levels: [
    ['Pale and soft', 'No real color, and it bends instead of cracking.'], ['Light and patchy', 'Uneven tan, with a thin or leathery crust.'], ['Golden', 'Even color and some crispness.'],
    ['Deep golden brown', 'Crisp, with a few blisters.'], ['Rich and blistered', 'Deep reddish brown, crackly, with small blisters all over.']] },
};
function showExamples(key) {
  const { note, levels } = EXAMPLES[key], title = h('h2', { id: 'examples-title' }, `${RATINGS[key] ?? 'Proofing'} examples`);
  const box = h('dialog', { className: 'examples', 'aria-labelledby': title.id, onclose: () => box.remove(), onclick: e => { if (e.target === box) box.close(); } }, // the box itself: outside its contents
    h('div', null, h('div', { className: 'examples-head' }, title, h('button', { type: 'button', onclick: () => box.close() }, 'Close')),
      h('p', { className: 'muted' }, note),
      h('ol', { className: key === 'proofing' ? 'three' : '' }, levels.map(([name, text], i) => h('li', null, h('img', { src: `examples/${key}-${i + 1}.svg`, alt: '', width: 320, height: 220 }),
        h('div', null, h('strong', null, RATINGS[key] ? `${i + 1}. ${name}` : name), h('p', null, text)))))));
  document.querySelector('main').append(box); box.showModal();
}
const examplesLink = (key, name) => h('button', { type: 'button', className: 'link', 'aria-label': `${name} examples`, 'aria-haspopup': 'dialog', onclick: () => showExamples(key) }, 'Examples');
const FRIDGE = { room: 'No fridge, same-day bake', cold: 'Final proof in the fridge', bulk: 'Bulk in the fridge' };
const flourNames = Object.fromEntries(Object.entries(FLOURS).map(([k, f]) => [k, f.name]));
const fullName = f => [f.brand, f.name].filter(Boolean).join(' ');
/** Built-in and saved flours together, as [brand, flours] pairs; brands you've added to come first. */
function flourBrands() {
  const groups = new Map();
  const add = f => { const k = f.brand.trim().toLowerCase(); if (!groups.has(k)) groups.set(k, { title: f.brand.trim() || 'No brand', flours: [] }); groups.get(k).flours.push(f); };
  BRANDS.forEach(add); state.flours.forEach(f => add({ ...f, mine: true }));
  const own = g => g.flours.some(f => f.mine) ? 0 : 1;
  return [...groups.values()].sort((a, b) => own(a) - own(b) || a.title.localeCompare(b.title)).map(g => [g.title, g.flours.sort((a, b) => a.name.localeCompare(b.name))]);
}
const flourName = f => f.name || FLOURS[f.type].name;
/** Finds a flour by key: a generic type, a brand id or a saved flour's id. */
function findFlour(key) {
  if (FLOURS[key]) return { type: key, protein: FLOURS[key].protein };
  const b = state.flours.find(f => f.id === key) ?? BRANDS.find(f => f.id === key);
  return b && { type: b.type, protein: b.protein, name: fullName(b), brand: key };
}
/** Flour menu: generic, then by brand. A flour that has since been deleted stays listed for the recipe using it. */
function flourSelect(label, { key, name }, onpick) {
  const opt = (value, text) => h('option', { value }, text), group = (title, items) => items.length > 0 && h('optgroup', { label: title }, items);
  const el = h('select', { onchange: () => { const f = findFlour(el.value); if (f) onpick(f); } },
    !findFlour(key) && opt(key, name || 'Deleted flour'),
    group('Any brand', Object.entries(flourNames).map(([k, t]) => opt(k, t))),
    flourBrands().map(([title, flours]) => group(title, flours.map(f => opt(f.id, `${fullName(f)} (${f.range ? '~' : ''}${num(f.protein)}%)`)))));
  el.value = key;
  return h('label', null, label, el);
}
function proteinSource(f) {
  const b = BRANDS.find(x => x.id === f.brand);
  if (!b || f.protein !== b.protein) return null;
  if (b.basis === 'miller') return b.range ? `The miller gives ${b.range.join('–')}%, so this is the middle.` : null;
  return `${b.range ? `Reported as ${b.range.join('–')}%` : 'Reported by reviewers or retailers'}, not confirmed by the miller. Check your bag.`;
}

// --- Calculator -------------------------------------------------------------
let draft = defaultRecipe(), draftKey = null;
/** The recipe being worked on is remembered per person, as people may share a browser. */
function openSavedDraft(userId) {
  draftKey = `sourdough-draft-${userId}`;
  try {
    const old = localStorage.getItem('sourdough-draft'); // from before accounts
    if (old) { if (!localStorage.getItem(draftKey)) localStorage.setItem(draftKey, old); localStorage.removeItem('sourdough-draft'); }
    const d = JSON.parse(localStorage.getItem(draftKey));
    if (d?.levain && d.flours && d.advanced && d.mixins) draft = d;
  } catch { /* start fresh */ }
}
const keepDraft = () => { try { localStorage.setItem(draftKey, JSON.stringify(draft)); } catch { /* private mode */ } };
const blankDraft = mode => mode === 'weights'
  ? { ...defaultRecipe(), mode, weights: blankWeights(), flours: defaultRecipe().flours.map(f => ({ ...f, weight: null })) } : defaultRecipe();
function setMode(mode) {
  delete draft.schedule;
  if (mode === 'weights') {
    // An untouched recipe has nothing worth converting, so start blank rather than with example weights.
    const untouched = JSON.stringify({ ...draft, mode: 'percent' }) === JSON.stringify(defaultRecipe());
    draft = untouched ? blankDraft(mode) : toWeights({ ...draft, mode: 'percent', goals: null });
  } else {
    const r2 = o => (k => { o[k] = +o[k].toFixed(2); });
    ['hydration', 'salt', 'loafWeight'].forEach(r2(draft)); ['pct', 'hydration', 'ratio'].forEach(r2(draft.levain));
    for (const x of [...draft.flours, ...draft.mixins]) if (x.pct != null) r2(x)('pct');
    draft.mode = mode;
  }
  keepDraft(); render();
}
// Which half of the calculator is showing. Kept for this browser tab, so reloading stays on the same one.
let calcTab = 'design'; try { calcTab = sessionStorage.getItem('calcTab') === 'recipe' ? 'recipe' : 'design'; } catch { /* private mode */ }
const keepTab = tab => { calcTab = tab; try { sessionStorage.setItem('calcTab', tab); } catch { /* private mode */ } };
/** Opens a recipe in the calculator: a saved one on its Recipe tab, a new one on Design. */
function openDraft({ history, ...r }, tab = r.id ? 'recipe' : 'design') { keepTab(tab); draft = clone(r); keepDraft(); if (location.hash === '#/' || !location.hash) render(); else location.hash = '#/'; }

const changeValue = (c, v) => v == null ? '–' : c.unit === 'temp' ? temp(v) : c.unit === 'proof' ? FRIDGE[v]
  : c.unit === 'parts' ? v.map(x => `${num(x.pct)}% ${x.type ? flourName(x) : x.name || 'mix-in'}`).join(', ') || 'none' : num(v, 2) + c.unit;
const changeText = c => `${c.label}: ${changeValue(c, c.from)} → ${changeValue(c, c.to)}`;

/** Saves a recipe and adds what changed to its history. Reads the saved copy first, as another device may have changed it. */
async function saveRecipe(next, { bake, check } = {}) {
  state.recipes = (await api('GET', 'state')).recipes;
  const old = state.recipes.find(x => x.id === next.id), { history, ...rest } = clone(next);
  if (check && old && old.updated !== next.updated && !confirm('This recipe has changed since you opened it. Replace it with this version?')) return null;
  const changes = old ? recipeChanges(old, next, true) : [], now = new Date().toISOString();
  const copy = { ...rest, updated: now, history: [...(old?.history ?? []), ...(changes.length ? [{ date: now, ...(bake && { bakeId: bake.id, bakeName: bakeName(bake), bakeDate: bake.date }), changes }] : [])] };
  await api('PUT', `recipes/${copy.id}`, copy); upsert(state.recipes, copy);
  return copy;
}
function recipeHistory(r) {
  const list = [...(state.recipes.find(x => x.id === r.id)?.history ?? [])].reverse();
  return list.length > 0 && h('details', null, h('summary', null, `How this recipe has changed (${list.length})`),
    h('ul', { className: 'notes' }, list.map(e => h('li', null, h('strong', null, new Date(e.date).toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric' })),
      e.bakeId && [e.created ? ', created from ' : ', from ', state.bakes.some(b => b.id === e.bakeId) ? h('a', { href: `#/bakes/${e.bakeId}` }, e.bakeName) : e.bakeName],
      e.changes.map(c => h('div', null, changeText(c)))))));
}

/** Goals to start from: what the current amounts already give, to the nearest half hour. */
function currentTimes(r) {
  const c = calculate(kitchen(r), cal(r)), half = x => Math.round(x * 2) / 2;
  return c.errors.length ? { levainH: null, bulkH: null } : { levainH: half(c.peak.hours), bulkH: half(c.bulk.hours) };
}
function goalText(r, { missed, altTempF, altPct }) {
  const c = calculate(kitchen(r), cal(r));
  if (c.errors.length) return [];
  const L = c.levain, out = [h('p', null), h('p', null, h('strong', null, `Use ${num(r.levain.pct)}% levain, fed 1 : ${num(L.feedFlour / L.seed)} : ${num(L.feedWater / L.seed)}`), ' (starter : flour : water).')];
  for (const m of missed) {
    out.push(h('p', { className: 'warn' }, `${m.key === 'ratio' ? 'The levain can peak' : r.proof === 'bulk' ? 'Bulk before the fridge can take' : 'Bulk can take'} from ${dur(m.shortest)} to ${dur(m.longest)} at ${temp(c.tempF)}, so this uses the closest amount. Try somewhere ${m.short ? 'warmer' : 'cooler'} to get nearer your goal.`));
  }
  if (altTempF != null) out.push(h('p', { className: 'muted' }, `That’s ${r.levain.pct > altPct ? 'more' : 'less'} levain than the usual 5–20%. To meet your bulk goal with ${altPct}%, ferment at about ${temp(altTempF)} instead.`));
  else if (r.goals.bulkH > 0 && r.levain.pct > 20) out.push(h('p', { className: 'warn' }, `That’s well above the usual 5–20% levain, so expect a more sour, weaker dough and a rougher estimate. Even at ${temp(80)}, 20% levain wouldn’t be this quick, so a longer bulk is the safer plan.`));
  else if (r.goals.bulkH > 0 && r.levain.pct < 5) out.push(h('p', { className: 'warn' }, `That’s very little levain, so the time is a rougher estimate. For a long bulk, using the fridge is more dependable.`));
  return out;
}

function calculatorView() {
  const r = draft, results = h('div'), weighed = r.mode === 'weights', timeline = schedulePanel(r), schedule = h('div', { className: 'schedule' }, timeline.panel);
  const goalNote = h('div'), flag = h('span');
  const fitNote = h('div', { 'aria-live': 'polite' });
  /** After changing starter: the same amounts may now take a different time, so offer to keep the timing instead. Goal times do that by themselves. */
  const offerFit = was => {
    if (weighed || r.goals) return;
    const k = kitchen(r), a = adaptRecipe(k, { ...k, pace: was }, { ...k, pace: cal(r) }); if (!a?.changed) return;
    fitNote.replaceChildren(h('p', { className: 'warn' }, `With this starter, the same amounts take ${dur(a.sameAmounts.levainH)} for the levain to peak and ${dur(a.sameAmounts.bulkH)} for bulk, instead of ${dur(a.theirs.levainH)} and ${dur(a.theirs.bulkH)}.`),
      h('button', { type: 'button', onclick: () => { Object.assign(r.levain, { pct: a.recipe.levain.pct, ratio: a.recipe.levain.ratio }); keepDraft(); render(); say('Levain changed to keep the timing.'); } }, `Keep the timing with ${num(a.recipe.levain.pct)}% levain, fed 1 : ${num(a.recipe.levain.ratio)}`));
  };
  const update = () => {
    fitNote.replaceChildren();
    if (!weighed && r.goals) {
      const solved = solveLevain(kitchen(r), cal(r));
      Object.assign(r.levain, solved.levain);
      goalNote.replaceChildren(...goalText(r, solved));
    }
    if (weighed) {
      const d = fromWeights(r);
      // Write percentages onto the existing rows, which the form fields are bound to.
      if (d) { r.flours.forEach((f, i) => { f.pct = d.flours[i].pct; }); r.mixins.forEach((m, i) => { m.pct = d.mixins[i].pct; }); Object.assign(r.levain, d.levain); Object.assign(r, { hydration: d.hydration, salt: d.salt, weightMode: 'dough', loafWeight: d.loafWeight }); }
      setTotal();
    }
    drawOvenNotes(); keepDraft(); results.replaceChildren(...resultPanels(r, () => tabs.show('design'))); timeline.draw();
    const { errors, warnings } = calculate(kitchen(r), cal(r)), fix = new Set(errors).size;
    flag.textContent = fix ? `${fix} to fix` : warnings.length ? `${warnings.length} ${warnings.length === 1 ? 'warning' : 'warnings'}` : ''; flag.className = fix ? 'flag bad' : 'flag'; };
  const setTotal = () => { total.textContent = weighed ? `Total ${num(r.flours.reduce((a, f) => a + (f.weight || 0), 0))} g` : `Total ${num(r.flours.reduce((a, f) => a + (f.pct || 0), 0))}%`; };
  const total = h('span', { className: 'muted' });
  const flourRows = h('div'), mixRows = h('div');

  const drawFlours = () => {
    flourRows.replaceChildren(...r.flours.map((f, i) => h('div', { className: 'line' },
      flourSelect('Flour', { key: f.brand ?? f.type, name: f.name }, picked => { delete f.name; delete f.brand; Object.assign(f, picked); drawFlours(); update(); }),
      weighed ? field('Weight', f, 'weight', { unit: 'g', min: 0, onchange: update }) : field('Share', f, 'pct', { unit: '%', min: 0, onchange: () => { setTotal(); update(); } }),
      field('Protein', f, 'protein', { unit: '%', min: 0, onchange: update }),
      h('button', { type: 'button', 'aria-label': `Remove ${flourName(f)}`, disabled: r.flours.length === 1, onclick: () => { r.flours.splice(i, 1); drawFlours(); update(); } }, '×'),
      proteinSource(f) && h('small', null, proteinSource(f)),
      f.type === 'other' && !f.brand && h('input', { 'aria-label': 'Flour name', placeholder: 'Flour name', value: f.name ?? '', oninput: e => { f.name = e.target.value; update(); } }))));
    setTotal();
  };
  const drawMix = () => mixRows.replaceChildren(...r.mixins.map((m, i) => h('div', { className: 'line mix' },
    field('Mix-in', m, 'name', { type: 'text', onchange: update }),
    weighed ? field('Weight', m, 'weight', { unit: 'g', min: 0, onchange: update }) : field('Amount', m, 'pct', { unit: '%', min: 0, onchange: update }),
    h('button', { type: 'button', 'aria-label': 'Remove mix-in', onclick: () => { r.mixins.splice(i, 1); drawMix(); update(); } }, '×'))));
  drawFlours(); drawMix();

  const levainFlour = h('div');
  const drawLevainFlour = () => levainFlour.replaceChildren(flourSelect('Levain flour', { key: r.levain.flourBrand ?? r.levain.flour, name: r.levain.flourName }, f => {
    Object.assign(r.levain, { flour: f.type, flourBrand: f.brand ?? null, flourName: f.name ?? null, flourProtein: f.brand ? f.protein : null }); update();
  }));
  drawLevainFlour();
  refreshMenus = () => { drawFlours(); drawLevainFlour(); };

  const save = attempt(async () => {
    if (!r.name.trim()) { say('Give the recipe a name first.'); tabs.show('design'); nameField.querySelector('input').focus(); return; }
    const errs = calculate(kitchen(r)).errors; if (errs.length) return say(errs[0]);
    const copy = await saveRecipe({ ...r, id: r.id ?? uid() }, { check: true }); if (!copy) return;
    r.id = copy.id; r.updated = copy.updated; keepDraft(); if (stale) stale.remove(); past.replaceChildren(...[recipeHistory(r)].filter(Boolean)); say('Recipe saved.');
  });
  // start: when the levain is fed. set: the time planned around, as {step, time}. mixed: for a dough already made, when.
  const addBake = attempt(async ({ start, set, mixed }) => {
    const c = calculate(kitchen(r), cal(r)); if (c.errors.length) return say(c.errors[0]);
    const b = {
      id: uid(), date: localInput(mixed ?? (set ? start : Date.now())).slice(0, 10), recipe: kitchen(clone(r)),
      predicted: { peakH: c.peak.hours, bulkH: c.bulk.hours, rise: c.rise, fridgeRise: c.fridgeRise, cal: cal(r) },
      starter: clone(state.starters.find(s => s.id === r.starterId) ?? null),
      planStart: new Date(start).toISOString(), ...(set && { pin: { step: set.step, time: new Date(set.time).toISOString() } }),
      times: mixed ? { mixed: new Date(mixed).toISOString() } : {}, actual: {}, ratings: {}, proofing: null, worked: '', didnt: '', next: '',
    };
    await api('PUT', `bakes/${b.id}`, b); state.bakes.push({ ...b, photos: [] }); location.hash = `#/bakes/${b.id}`;
  });
  const startBake = () => {
    const c = calculate(kitchen(r), cal(r)); if (c.errors.length) return say(c.errors[0]);
    const { plan, t0, offset } = planned(r, c); if (!plan) return addBake({ start: t0 });
    // A recipe only says a weekday and time, so ask which date. Suggest the last one for a dough already made, otherwise the first that leaves enough time.
    const made = weighed && plan.step === 'mix', first = weekdayTime(plan.day, plan.time), now = Date.now();
    if (weighed && (made || first - now > 3.5 * 864e5)) first.setDate(first.getDate() - 7);
    if (!weighed) while (first - offset < now - 30 * 6e4) first.setDate(first.getDate() + 7);
    const feeds = c.steps[0].key === 'levain' ? 'feed the levain' : 'start', note = h('p', { 'aria-live': 'polite' }), input = h('input', { type: 'datetime-local', required: true, value: localInput(first), oninput: () => check() });
    const check = () => {
      const time = Date.parse(input.value), start = time - offset, late = !weighed && start < Date.now() - 30 * 6e4;
      note.className = late ? 'warn' : 'muted';
      note.textContent = !time ? 'Enter a date and time.' : made ? time > Date.now() ? 'That hasn’t happened yet, so it’s planned rather than logged.' : 'This is logged as when you finished mixing.'
        : late ? `To make that, you’d have had to ${feeds} by ${dated(start)}. Choose a later date, or start anyway and adjust the timeline.` : weighed ? `The levain would have been fed about ${dated(start)}.` : `You’ll need to ${feeds} by ${dated(start)}.`;
    };
    check();
    const box = h('dialog', { className: 'ask', 'aria-labelledby': 'ask-title', onclose: () => box.remove() }, h('form', { onsubmit: e => {
      e.preventDefault(); const time = Date.parse(input.value), log = made && time <= Date.now();
      box.close(); addBake({ start: time - offset, mixed: log ? time : null, set: log ? null : { step: plan.step, time } });
    } }, h('h2', { id: 'ask-title' }, 'Which date is this bake for?'), h('label', null, made ? 'When you finished mixing' : plan.step === 'mix' ? mixTitle(c) : SHORT[plan.step], input), note,
      h('div', { className: 'row' }, h('button', { className: 'primary' }, weighed ? 'Log bake' : 'Start bake'), h('button', { type: 'button', onclick: () => box.close() }, 'Cancel'))));
    document.querySelector('main').append(box); box.showModal();
  };
  const nameField = field('Recipe name', r, 'name', { type: 'text', placeholder: 'e.g. Weekday country loaf', onchange: keepDraft });
  const lossField = field('Baking loss', r, 'bakeLoss', { unit: '%', onchange: update, hint: 'Water lost in the oven' });
  const fridgeField = field('Hours in the fridge', r, 'fridgeHours', { unit: 'h', min: 0, onchange: update, hint: 'Suggested 8–24' });
  const drawFridge = () => { fridgeField.hidden = r.proof === 'room'; fridgeField.querySelector('input').placeholder = r.proof === 'bulk' ? '12' : '14'; };
  drawFridge();
  lossField.hidden = r.weightMode !== 'baked';

  r.saltAt ??= 'autolyse'; r.knead ??= 'hand'; r.folds ??= { count: 4, everyMin: 30 }; r.oven ??= { tempF: null, vessel: 'covered' };
  const alt = state.settings.altitudeFt, place = { alt: alt == null ? null : celsius() ? Math.round(alt * 0.3048) : alt, oven: state.settings.convection ? 'fan' : 'still' };
  // The oven temperature is the baker's own, as set on the dial, unless they're converting one from a sea-level recipe.
  const ovenBox = h('div'), seaNote = h('p', { className: 'muted' }), fanF = () => state.settings.convection ? 25 : 0;
  const ovenHere = o => bakePlan({ doughG: 900, altitudeFt: state.settings.altitudeFt ?? 0, convection: Boolean(state.settings.convection), ...o }).ovenF;
  const seaBox = h('input', { type: 'checkbox', checked: r.oven.tempF != null, onchange: () => {
    // Switching back keeps the converted temperature as your own.
    if (!seaBox.checked && ovenInRange(r.oven.tempF)) r.oven.hereF = ovenHere({ seaLevelF: r.oven.tempF }) + fanF(); else delete r.oven.hereF;
    r.oven.tempF = null; drawOven(); update();
  } });
  const drawOven = () => {
    const own = { v: r.oven.hereF == null ? null : r.oven.hereF - fanF() };
    ovenBox.replaceChildren(seaBox.checked ? field('Sea-level temperature', r.oven, 'tempF', { unit: 'temp', onchange: update, placeholder: ovenTemp(DEFAULT_OVEN_F).replace(/\D+$/, ''), hint: 'From the recipe, without a fan' })
      : field('Oven temperature', own, 'v', { unit: 'temp', onchange: v => { if (v == null) delete r.oven.hereF; else r.oven.hereF = v + fanF(); update(); }, hint: 'What you set your oven to. Blank uses the suggestion.' }));
  };
  const drawOvenNotes = () => {
    if (!seaBox.checked) ovenBox.querySelector('input').placeholder = ovenTemp(ovenHere({})).replace(/\D+$/, '');
    const sea = r.oven.tempF ?? DEFAULT_OVEN_F, ft = state.settings.altitudeFt;
    seaNote.hidden = !seaBox.checked || !ovenInRange(sea);
    seaNote.replaceChildren(ft == null ? 'Enter your altitude to convert it. At sea level' : `At ${height(ft)}`, ', set your oven to ', h('strong', null, ovenTemp(ovenHere({ seaLevelF: sea }))), fanF() ? ' with the fan on.' : '.', ft != null && ft < 3000 ? ' Below about 3,000 ft (900 m), altitude makes no difference.' : '');
  };
  drawOven();
  const starterPick = { id: state.starters.some(s => s.id === r.starterId) ? r.starterId : '' };
  const plan = { by: r.goals ? 'times' : 'amounts' };
  const mode = { v: r.mode ?? 'percent' }, w = r.weights;
  const now = state.recipes.find(x => x.id === r.id), past = h('div', null, recipeHistory(r));
  const stale = now && now.updated !== r.updated && h('p', { className: 'warn' }, 'This recipe has been updated since you opened it here. ', h('button', { type: 'button', onclick: () => openDraft(now, 'design') }, 'Load the latest'));
  const form = h('form', { onsubmit: e => e.preventDefault() }, stale, h('div', { className: 'split' }, h('div', null,
    h('section', { className: 'panel' }, nameField, r.from?.name && h('small', null, `Based on ${r.from.name}${r.from.by ? ` by ${r.from.by}` : ''}`), h('p', null), field('Recipe notes', r, 'notes', { type: 'textarea', onchange: keepDraft }),
      h('p', null), h('small', null, 'A recipe is your ideal. Record what you really used on each bake’s page, then update the recipe from there as you learn.'), past),
    h('section', { className: 'panel' }, choices('Enter the dough as', mode, 'v', [['percent', 'Percentages'], ['weights', 'Weights']], () => setMode(mode.v)),
      h('small', null, weighed ? 'For a dough you’ve already started, or to record a past bake. The percentages are worked out for you.' : 'For planning a dough from a target weight. Switch to weights if you’ve already mixed it.')),
    h('section', { className: 'panel' }, h('h2', null, 'What you’re making'),
      h('div', { className: 'fields' },
        field('Loaves', r, 'loaves', { min: 1, onchange: update }),
        !weighed && [field('Weight of each', r, 'loafWeight', { unit: 'g', min: 0, onchange: update }),
          select('Weight is for', r, 'weightMode', { dough: 'Raw dough', baked: 'Baked loaf' }, v => { lossField.hidden = v !== 'baked'; update(); }), lossField],
        field('Room temperature', r, 'roomTempF', { unit: 'temp', onchange: update }),
        field('Proofer temperature', r, 'fermentTempF', { unit: 'temp', onchange: update, placeholder: 'Same as room', hint: 'Only if you ferment somewhere warmer or cooler' }),
        select('Fridge', r, 'proof', FRIDGE, () => { drawFridge(); update(); }), fridgeField)),
    h('section', { className: 'panel' }, h('h2', null, 'Kitchen and oven'),
      h('div', { className: 'fields' },
        field('Altitude', place, 'alt', { unit: celsius() ? 'm' : 'ft', placeholder: '0', hint: 'Saved for all recipes', onchange: v => { state.settings.altitudeFt = v == null ? null : celsius() ? v / 0.3048 : v; saveSettings(); update(); } }),
        select('Oven', place, 'oven', { still: 'Conventional', fan: 'Convection (fan)' }, v => { state.settings.convection = v === 'fan'; saveSettings(); drawOven(); update(); }, 'Saved for all recipes'),
        select('Baked', r.oven, 'vessel', { covered: 'In a covered pot', open: 'On a stone with steam' }, update),
        ovenBox), h('div', { className: 'ticks' }, h('label', null, seaBox, h('span', null, 'Convert the oven temperature from a sea-level recipe'))), seaNote)),
    h('div', null, h('section', { className: 'panel' }, h('h2', null, weighed ? 'Dough' : 'Formula'),
      h('div', { className: 'fields' }, weighed ? [
        field('Water', w, 'water', { unit: 'g', min: 0, onchange: update, hint: 'Not counting the levain' }),
        field('Levain', w, 'levain', { unit: 'g', min: 0, onchange: update, hint: 'Amount added to the dough' }),
        field('Salt', w, 'salt', { unit: 'g', min: 0, onchange: update })] : [
        field('Hydration', r, 'hydration', { unit: '%', min: 0, onchange: update, hint: 'Includes the levain. Suggested 65–85.' }),
        field('Salt', r, 'salt', { unit: '%', min: 0, onchange: update, hint: 'Of all flour. Suggested 1.8–2.2.' })]),
      h('p', null), h('div', { className: 'fields wide' },
        select('Add the salt', r, 'saltAt', { autolyse: 'In the autolyse', mix: 'With the levain, using 5% of the water' }, update),
        select('Knead', r, 'knead', KNEAD, update), foldFields(r.folds, update)),
      h('h3', null, 'Flour'), flourRows,
      h('div', { className: 'row' },
        h('button', { type: 'button', onclick: () => { r.flours.push({ type: 'ww', pct: 0, weight: null, protein: FLOURS.ww.protein }); drawFlours(); update(); } }, 'Add flour'),
        !weighed && h('button', { type: 'button', onclick: () => { const rest = r.flours.slice(1).reduce((a, f) => a + (f.pct || 0), 0); r.flours[0].pct = +Math.max(0, 100 - rest).toFixed(2); drawFlours(); update(); } }, 'Fill first to 100%'), total),
      h('p', { className: 'flour-link' }, h('a', { href: '#/flours' }, 'Add or edit flours')),
      h('details', { open: r.mixins.length > 0 }, h('summary', null, 'Seeds, nuts and other mix-ins'), mixRows,
        h('button', { type: 'button', onclick: () => { r.mixins.push({ name: '', pct: weighed ? 0 : 10, weight: null }); drawMix(); update(); } }, 'Add mix-in'))),
    h('section', { className: 'panel' }, h('h2', null, weighed ? 'How you built the levain' : 'Levain'),
      !weighed && choices('Plan it by', plan, 'by', [['amounts', 'Amounts'], ['times', 'Goal times']], () => { r.goals = plan.by === 'times' ? currentTimes(r) : null; keepDraft(); render(); }),
      state.starters.length > 0 && h('div', { className: 'fields wide' }, select('Your starter', starterPick, 'id', { '': 'Not chosen', ...Object.fromEntries(state.starters.map(s => [s.id, s.name])) }, v => { const was = cal(r); r.starterId = v || null; update(); offerFit(was); }, 'Timing learns from this starter’s own bakes'), fitNote),
      h('div', { className: 'fields' }, weighed ? [
        field('Starter', w, 'seed', { unit: 'g', min: 0, onchange: update, hint: 'Leave blank if you don’t know' }),
        field('Flour fed', w, 'feedFlour', { unit: 'g', min: 0, onchange: update }),
        field('Water fed', w, 'feedWater', { unit: 'g', min: 0, onchange: update })] : r.goals ? [
        field('Levain peaks in', r.goals, 'levainH', { unit: 'h', min: 0, onchange: update, placeholder: 'No goal', hint: 'Sets the feeding ratio' }),
        field('Bulk ferment for', r.goals, 'bulkH', { unit: 'h', min: 0, onchange: update, placeholder: 'No goal', hint: 'Sets the levain amount. Leave out any fridge time.' }),
        field('Levain hydration', r.levain, 'hydration', { unit: '%', min: 0, onchange: update, hint: 'Suggested 50–125' })] : [
        field('Amount', r.levain, 'pct', { unit: '%', min: 0, onchange: update, hint: 'Of the flour you add to the dough. Suggested 5–20.' }),
        field('Levain hydration', r.levain, 'hydration', { unit: '%', min: 0, onchange: update, hint: 'Suggested 50–125' }),
        field('Flour per part starter', r.levain, 'ratio', { min: 0, onchange: update, hint: 'Suggested 1–10. 0.5 is half as much flour as starter. Higher peaks later.' })],
        levainFlour), goalNote),
    h('details', { className: 'panel' }, h('summary', null, 'Advanced'),
      h('p', { className: 'muted' }, 'Set a target dough temperature to get the water temperature to use.'),
      h('div', { className: 'fields' },
        field('Target dough temp', r.advanced, 'targetDoughTempF', { unit: 'temp', onchange: update, placeholder: 'Not set' }),
        field('Flour temp', r.advanced, 'flourTempF', { unit: 'temp', onchange: update, placeholder: 'Same as room' }),
        field('Levain temp', r.advanced, 'levainTempF', { unit: 'temp', onchange: update, placeholder: 'Same as proofer' }),
        // a temperature difference, so it is converted without the 32° offset
        (() => { const o = { v: celsius() ? +((r.advanced.frictionF || 0) / 1.8).toFixed(2) : r.advanced.frictionF || 0 }; return field('Mixer friction', o, 'v', { unit: deg(), hint: '0 when mixing by hand', onchange: v => { r.advanced.frictionF = (v || 0) * (celsius() ? 1.8 : 1); update(); } }); })(),
        field('Rise target', r, 'riseTarget', { unit: '%', onchange: update, placeholder: 'Automatic', hint: 'Overrides the temperature-based target' }))))));
  const tabs = calcTabs(form, results, flag, schedule);

  update();
  return [
    h('div', { className: 'top' },
      h('div', null, h('h1', null, r.name || 'New recipe'), h('p', { className: 'muted' }, weighed ? 'Enter what you weighed under Design. Recipe has the percentages and timing.' : 'Set up your dough under Design and watch the timeline change. Recipe has the weights, timing and baking.')),
      h('div', { className: 'row' },
        h('button', { onclick: () => openDraft(blankDraft(r.mode)) }, 'New'),
        r.id && h('button', { onclick: () => { const c = clone(r); delete c.id; c.name += ' (copy)'; openDraft(c); } }, 'Duplicate'),
        now && shareButton('recipes', r.id), h('button', { onclick: save }, 'Save recipe'), h('button', { className: 'primary', onclick: startBake }, weighed ? 'Log this bake' : 'Start a bake'))),
    h('div', { className: 'calc' }, tabs.top, tabs.panels),
  ];
}
/** The calculator's two tabs, under its timeline: what you enter, and what it works out. Both stay up to date, and only the recipe prints. */
function calcTabs(design, recipe, flag, schedule) {
  const list = [['design', 'Design', design], ['recipe', 'Recipe', recipe]].map(([key, name, body]) => ({ key,
    tab: h('button', { type: 'button', role: 'tab', id: `tab-${key}`, 'aria-controls': `panel-${key}`, onclick: () => show(key) }, name, key === 'recipe' && flag),
    panel: h('div', { role: 'tabpanel', id: `panel-${key}`, className: 'tab-panel', 'aria-labelledby': `tab-${key}` }, body) }));
  const bar = h('div', { className: 'tabs', role: 'tablist', 'aria-label': 'Calculator', onkeydown: e => {
    if (!['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
    const next = list.find(x => x.key !== calcTab); show(next.key); next.tab.focus();
  } }, list.map(x => x.tab)), panels = h('div', null, list.map(x => x.panel)), top = h('div', { className: 'calc-top' }, schedule, bar);
  // The tabs stay in view while scrolling, and so does the timeline itself (not the boxes above it) where there's room for it.
  const roomy = matchMedia('(min-width: 861px) and (min-height: 700px)');
  const stick = () => { const first = roomy.matches ? schedule.querySelector('.timeline') : bar; top.style.top = `${Math.min(0, top.getBoundingClientRect().top - first.getBoundingClientRect().top)}px`; };
  new ResizeObserver(stick).observe(top); roomy.onchange = stick;
  const draw = () => { for (const { key, tab, panel } of list) { const on = key === calcTab; tab.setAttribute('aria-selected', on); tab.tabIndex = on ? 0 : -1; panel.hidden = !on; } };
  const show = key => {
    if (key === calcTab) return;
    keepTab(key); draw();
    // The bar stays in view while scrolling, so start the other tab from its top.
    const over = panels.getBoundingClientRect().top - bar.getBoundingClientRect().bottom; if (over < 0) scrollBy(0, over);
  };
  draw();
  return { top, panels, show };
}

const inside = k => `${temp(k.internalF[0]).replace(/°.$/, '')}–${temp(k.internalF[1])}`;
/** Time left after the lid comes off or the steam ends. */
const secondStage = k => `${Math.max(1, k.low - k.firstStage)}–${k.high - k.firstStage} min`;
function bakeText(k) {
  const rest = secondStage(k), done = `That’s ${k.low}–${k.high} min in total. Done when deep brown and ${inside(k)} inside.`;
  if (k.vessel === 'covered') return `Preheat the pot at ${ovenTemp(k.ovenF)}${k.convection ? ' with the fan on' : ''}. Bake ${k.firstStage} min with the lid on. Take the lid off and bake ${rest} more. ${done}`;
  return k.convection ? `Preheat to ${ovenTemp(k.stillF)}. Bake ${k.firstStage} min with steam and the fan off, then ${rest} with the fan on at ${ovenTemp(k.ovenF)}. ${done}`
    : `Preheat to ${ovenTemp(k.ovenF)}. Bake ${k.firstStage} min with steam, then ${rest} without. ${done}`;
}
function bakeNotes(c) {
  const k = c.bake, open = k.vessel !== 'covered', notes = [];
  if (k.altitudeFt >= 1000) {
    notes.push(`At ${height(k.altitudeFt)} water boils at ${temp(k.boilF)}, so the middle of the loaf can’t get much hotter than that. Don’t wait for the sea-level 205–210°F (96–99°C).`);
    if (k.extraF) notes.push(`The oven is set ${celsius() ? Math.round(k.extraF / 1.8) : k.extraF}${deg()} hotter, so the crust sets before the dough expands too far.`);
    notes.push('Thinner air also lets dough rise faster, and the bulk time allows for that. Flour is often drier up high, so you may want a little more water.');
  }
  if (k.convection) notes.push(open ? 'Keep the fan off while there’s steam. Moving air carries it away and sets the crust too soon.' : 'The fan setting is 25°F (14°C) lower than a conventional oven. Inside a covered pot the fan makes little difference until the lid comes off.');
  return notes.map(n => h('p', { className: 'muted' }, n));
}
const coolText = c => c.rye >= 50 ? 'Let the bread cool for about a day before you cut it. Mostly-rye bread stays sticky inside until then.'
  : 'Let the bread cool for at least 1 hour, ideally 2, before you cut it. The crumb is still setting, and cutting early can make it look gummy.';
function bakeNumbers(c) {
  const k = c.bake, open = k.vessel !== 'covered';
  return h('div', { className: 'predict' },
      h('div', null, h('span', null, open && k.convection ? 'Oven, fan off then on' : 'Set the oven to'), h('b', null, open && k.convection ? `${ovenTemp(k.stillF)}, ${ovenTemp(k.ovenF)}` : ovenTemp(k.ovenF))),
      h('div', null, h('span', null, open ? 'First bake with steam' : 'First bake with lid on'), h('b', null, `${k.firstStage} min`)),
      h('div', null, h('span', null, open ? 'Then bake without steam' : 'Then bake with lid off'), h('b', null, `${secondStage(k)} more`)),
      h('div', null, h('span', null, 'Total bake time'), h('b', null, `${k.low}–${k.high} min`)),
      h('div', null, h('span', null, 'Take out at'), h('b', null, `${inside(k)} inside`)));
}
const bakeDetails = c => [bakeNumbers(c), ...bakeNotes(c), h('small', null, 'Bake times are estimates for one loaf. Start checking 5 min early, and log what worked.')];

const foldText = f => !f.count ? 'None' : f.count === 1 ? `1 set, ${f.everyMin} min after kneading` : `${f.count} sets, ${f.everyMin} min apart`;
const FOLDS = { '4x30': '4 sets, every 30 min (2 h)', '3x30': '3 sets, every 30 min (1½ h)', '6x30': '6 sets, every 30 min (3 h)', '4x45': '4 sets, every 45 min (3 h)', '2x60': '2 sets, 1 h apart (2 h)', '0x30': 'No folds', own: 'Something else' };
/** Menu of common folding schedules, with boxes for any other. f: {count, everyMin}, changed in place. */
function foldFields(f, onchange) {
  const key = `${f.count}x${f.everyMin}`, pick = { v: f.count === 0 ? '0x30' : FOLDS[key] ? key : 'own' }, own = h('div', { className: 'fields' });
  const draw = () => { own.hidden = pick.v !== 'own'; own.replaceChildren(field('Sets', f, 'count', { min: 0, max: 12, step: 1, onchange, hint: 'Up to 12' }), field('Time between', f, 'everyMin', { unit: 'min', min: 5, max: 180, onchange, hint: '5–180. Also the wait before the first.' })); };
  draw();
  return h('div', { className: 'folding' }, select('Stretch and fold', pick, 'v', FOLDS, v => { if (v !== 'own') [f.count, f.everyMin] = v.split('x').map(Number); draw(); onchange(); },
    'Suggested: 4 sets for most dough, 2 or 3 for stiff or machine-kneaded dough, and up to 6 for very wet dough.'), own);
}
const KNEAD = { hand: 'By hand', mixer: 'In a stand mixer' };
const coverText = r => { const f = foldPlan(r); return f.count ? `Then cover it. The first stretch and fold is ${f.everyMin} min later.` : 'Then cover it and leave it to bulk ferment.'; };
/** Finishing the dough once everything is in. Mostly-rye dough has too little gluten to knead. */
const finishText = (c, r) => c.rye >= 50 ? coverText(r) : kneadText(r);
const mixTitle = c => c.rye >= 50 ? 'Mix dough' : 'Mix and knead dough';
function kneadText(r) {
  const wet = r.hydration >= 78, cover = coverText(r);
  if (r.knead === 'mixer') return `Use the dough hook on low (speed 2 at most) for ${wet ? '6–9' : '4–6'} min, until the dough is smooth and ${wet ? 'starts to cling to the hook, even if it still sticks to the bottom of the bowl' : 'pulls away from the sides of the bowl'}. The mixer warms the dough, so check its temperature when you stop. ${cover}`;
  return wet ? `This dough is too wet to knead on a dry counter. Slap and fold it, or scoop and stretch it in the bowl, for 5–10 min until it’s smooth and holds together. ${cover}`
    : `Knead for 5–10 min, until it’s smooth and stretches without tearing easily. ${cover}`;
}
const listed = items => items.map(x => `${grams(x.weight)} ${x.key === 'flour' || x.key === 'mixin' ? x.name : x.name.toLowerCase()}`).join(', ').replace(/, ([^,]*)$/, ' and $1');
const keptBack = c => c.autolyseMin > 0 && c.reserve > 0;
/** One panel for each group of ingredients, in the order they're put together. */
function stagePanels(c, r) {
  const { autolyse, mix } = doughStages(c), L = c.levain, built = L.recorded, fed = r.levain.ratio > 0;
  const table = (items, label, total) => h('table', null, h('tbody', null, items.filter(x => x.weight > 0).map(x => h('tr', null, h('td', null, x.name), h('td', { className: 'big' }, grams(x.weight)))),
    h('tr', { className: 'total' }, h('td', null, label), h('td', { className: 'big' }, grams(total)))));
  const water = c.waterTempF != null && h('p', null, h('strong', null, `Use water at ${temp(c.waterTempF)}`), ` to reach ${temp(r.advanced.targetDoughTempF)} dough.`);
  const mixins = mix.items.some(x => x.key === 'mixin');
  return [
    h('section', { className: 'panel' }, h('h2', null, built ? '1. Levain you built' : '1. Levain'),
      table([{ name: 'Ripe starter', weight: L.seed }, { name: L.flourName, weight: L.feedFlour }, { name: 'Water', weight: L.feedWater }], 'Makes', L.build),
      h('p', null, fed ? `Mix, then keep at ${temp(c.tempF)} until it peaks, in about ${range(c.peak)}. ` : 'Use it at its peak. ', h('strong', null, `${grams(L.weight)} goes into the dough.`)),
      h('small', null, built ? `${num(L.hydration, 0)}% hydration, ${num(r.levain.ratio, 2)} parts flour per part starter. Assumes your starter is kept at 100% hydration.`
        : `${r.mode === 'weights' ? `You didn’t enter a levain build, so this assumes ${num(L.hydration, 0)}% hydration and ${num(r.levain.ratio, 2)} parts flour per part starter. ` : ''}Includes 10% extra for what sticks to the jar. Assumes your starter is kept at 100% hydration.`)),
    h('section', { className: 'panel' }, h('h2', null, '2. Autolyse'), autolyse ? [
      table(autolyse.items, 'Autolysed dough', autolyse.total), water,
      h('p', null, `Mix until no dry flour is left, then cover and rest ${c.autolyseMin} min. Time it to finish as the levain peaks.`),
      h('p', null, h('strong', null, 'Leave out for now: '), `${listed(mix.items.filter(x => x.key !== 'autolyse').map(x => x.key === 'water' ? { ...x, name: 'water' } : x))}.`)]
      : h('p', null, 'Skip it. Mostly-rye dough has little gluten to develop, so everything goes into the dough mix.')),
    h('section', { className: 'panel' }, h('h2', null, '3. Dough mix'),
      table(mix.items, 'Total dough', mix.total), !autolyse && water,
      h('p', null, autolyse ? `When the levain peaks, work it into the autolysed dough${keptBack(c) ? ', with the salt dissolved in the water you kept back' : ''}.` : 'When the levain peaks, mix everything together.',
        mixins && autolyse && ' Work in the mix-ins last.'), h('p', null, finishText(c, r), ' Count bulk time from when you finish.')),
  ];
}
const stepText = (c, r) => ({
  levain: r.levain.ratio === 0 ? ['Get your starter to its peak', `You need ${grams(c.levain.weight)}.`] : ['Feed the levain', `Mix ${grams(c.levain.seed)} starter, ${grams(c.levain.feedFlour)} ${c.levain.flourName} and ${grams(c.levain.feedWater)} water. Keep at ${temp(c.tempF)}.`],
  autolyse: ['Start the autolyse', c.autolyseMin ? `Mix ${listed(doughStages(c).autolyse.items)}. ${keptBack(c) ? `Keep back ${grams(c.reserve)} water and the salt. ` : ''}Rest ${c.autolyseMin} min.` : ''],
  mix: [mixTitle(c), (c.autolyseMin ? `When the levain peaks, work ${grams(c.levain.weight)} of it into the dough${keptBack(c) ? `, with ${grams(c.salt)} salt dissolved in the ${grams(c.reserve)} water you kept back` : ''}.${c.mixins.length ? ` Then work in ${listed(c.mixins.map(m => ({ key: 'mixin', name: m.name || 'mix-in', weight: m.weight })))}.` : ''}`
    : `When the levain peaks, mix ${listed(doughStages(c).mix.items)}.`) + ` ${finishText(c, r)} Log this step once the dough is covered, because bulk counts from then.`],
  folds: ['Stretch and fold', `This is the first of ${c.folds.count} sets, ${c.folds.everyMin} min apart. Stretch each side of the dough up and fold it over the middle.`],
  foldsEnd: [c.folds.count > 1 ? 'Last fold' : 'Stretch and fold', `${c.folds.count > 1 ? `Set ${c.folds.count} of ${c.folds.count}` : 'The only set'}, about ${dur(c.folds.endH)} after ${c.rye >= 50 ? 'mixing' : 'kneading'}. Log when you do it, then leave the dough alone for the rest of bulk.`],
  fridge: ['Put the dough in the fridge', `At about ${c.fridgeRise}% rise. It keeps rising for about 4 h as it cools, to around ${c.rise}%. Leave it ${num(c.fridgeHours)} h.`],
  shape: r.proof === 'bulk' ? ['Take out and pre-shape', `It should be near ${c.rise}% rise. If it’s well short, let it warm up and rise first. Rest 30 min, then shape.`] : ['End bulk and pre-shape', `Look for about ${c.rise}% rise. Trust the rise over the clock. Rest 30 min, then shape.`],
  proof: r.proof === 'cold' ? ['Refrigerate', `${num(c.fridgeHours)} h at 39°F (4°C).`] : ['Final proof', `About ${dur(c.roomProof)} at ${temp(c.tempF)}. Ready when a floured fingertip leaves a slow-filling dent.`],
  bake: ['Bake', bakeText(c.bake)],
});

/** theirs {pace, whose}: someone else's recipe, in their kitchen with their starter. */
function resultPanels(r, toDesign, theirs) {
  const k = theirs?.pace ?? cal(r), c = calculate(theirs ? r : kitchen(r), k);
  if (c.errors.length) return [h('section', { className: 'panel' }, h('h2', null, r.mode === 'weights' ? 'To see your dough' : 'Fix these to see your recipe'), [...new Set(c.errors)].map(e => h('p', { className: 'error' }, e)), toDesign && h('button', { type: 'button', onclick: toDesign }, 'Go to Design'))];
  const row = (name, g, base) => h('tr', null, h('td', null, name), h('td', { className: 'muted' }, base == null ? '' : `${num(base)}%`), h('td', { className: 'big' }, grams(g)));
  const learned = [k.bulkN && `bulk time from ${k.bulkN} logged ${k.bulkN === 1 ? 'bake' : 'bakes'}`, k.levainN && `levain time from ${k.levainN}`].filter(Boolean);
  return [
    ...c.warnings.map(w => h('p', { className: 'warn' }, w)),
    h('div', { className: 'three-up' }, stagePanels(c, r)),
    h('div', { className: 'split' }, h('section', { className: 'panel' }, h('h2', null, `Whole dough: ${r.loaves} × ${grams(c.loafDough)}`),
      h('table', null, h('thead', null, h('tr', null, h('th', null, 'Ingredient'), h('th', null, 'Of all flour'), h('th', null, 'Total'))),
        h('tbody', null, c.flours.map(f => row(f.name, f.weight, f.weight / c.totalFlour * 100)), row('Water', c.water, c.water / c.totalFlour * 100),
          row('Levain', c.levain.weight, c.levain.weight / c.totalFlour * 100), row('Salt', c.salt, r.salt), c.mixins.map(m => row(m.name || 'Mix-in', m.weight, m.pct)),
          h('tr', { className: 'total' }, h('td', null, 'Total dough'), h('td'), h('td', { className: 'big' }, grams(c.doughWeight))))),
      h('p', { className: 'muted' }, `With the levain counted: ${num(r.hydration)}% hydration, ${num(c.protein)}% protein, ${num(c.whole, 0)}% whole grain, ${num(c.prefermentedPct)}% of flour prefermented. This flour is comfortable at about ${c.comfortableHydration.join('–')}% hydration.`)),
    h('div', null, h('section', { className: 'panel' }, h('h2', null, `Timing at ${temp(c.tempF)}`),
      h('div', { className: 'predict' },
        h('div', null, h('span', null, 'Levain peaks in'), h('b', null, range(c.peak))),
        h('div', null, h('span', null, 'Autolyse'), h('b', null, c.autolyseMin ? `${c.autolyseMin} min` : 'Skip')),
        h('div', null, h('span', null, c.fridgeRise == null ? 'Bulk ferment' : 'Bulk before the fridge'), h('b', null, range(c.bulk))),
        h('div', null, h('span', null, c.fridgeRise == null ? 'End bulk at' : 'Refrigerate at'), h('b', null, `${c.fridgeRise ?? c.rise}% rise`))),
      h('p', { className: 'muted' }, theirs ? `Timed for ${theirs.whose} starter.` : learned.length ? `Adjusted to your starter: ${learned.join(', ')}.` : 'Based on published tests. Log your bakes and these times will adjust to your starter.')),
    h('section', { className: 'panel' }, h('h2', null, 'Baking'), bakeDetails(c)))),
  ];
}

let openPop = null;
addEventListener('pointerdown', e => { if (openPop && !openPop.panel.contains(e.target)) openPop.close(); });

// --- Schedule timeline ------------------------------------------------------
const SHORT = { levain: 'Feed levain', autolyse: 'Autolyse', mix: 'Mix and knead dough', folds: 'Stretch and fold', foldsEnd: 'Last fold', fridge: 'Into fridge', shape: 'Shape', proof: 'Final proof', bake: 'Bake', ready: 'Bread ready' };
const wait = hrs => hrs < 1 ? `${Math.round(hrs * 60)} min` : `${rough(hrs)} h`;

const WEEKDAYS = Array.from({ length: 7 }, (_, i) => new Date(2023, 0, 1 + i).toLocaleDateString([], { weekday: 'long' })); // that day was a Sunday
/** The next time it's this weekday (0 is Sunday) and time ("18:00"). */
function weekdayTime(day, time) {
  const d = new Date(), [hr, min] = time.split(':').map(Number);
  d.setDate(d.getDate() + (day - d.getDay() + 7) % 7); d.setHours(hr, min, 0, 0);
  if (d < Date.now()) d.setDate(d.getDate() + 7);
  return d;
}
const offsetOf = (c, step) => (step === 'ready' ? c.ready.at : c.steps.find(s => s.key === step)?.at ?? NaN) * 36e5;
/** When a recipe's steps fall. r.schedule {step, day, time} sets one of them; without it, work starts now. t0 is when the levain is fed. */
function planned(r, c) {
  const plan = r.schedule?.time && !isNaN(offsetOf(c, r.schedule.step)) ? r.schedule : null, offset = offsetOf(c, plan?.step ?? (r.mode === 'weights' ? 'mix' : 'levain'));
  return { plan, offset, t0: (plan ? +weekdayTime(plan.day, plan.time) : Date.now()) - offset };
}
const readyText = (coolH, rye) => `Baked, then cooled for ${dur(coolH)} before cutting. ${rye ? 'Mostly-rye bread needs the whole day.' : 'If you’re in a hurry, 1 h is the least it needs.'}`;
const isCold = (key, r) => key === 'fridge' || (key === 'proof' && r.proof === 'cold');

/** The timeline itself. head: elements above it; draw(steps) renders {key, time, title, info, cold, state, note, unset, brief, pinned, unmet, gap, when, edit, pin, week, pick}.
 * edit(iso or null) logs a time and pin(iso or null) plans around one; week({day, time} or null) plans around a weekday instead.
 * pick() runs when a point is selected, brief leaves info out of the popup, unmet is a plan that couldn't be used,
 * gap replaces the wait shown before the point, and when is how its time reads. */
const dayTime = (v, onchange = () => {}) => [select('Day', v, 'day', Object.fromEntries(WEEKDAYS.map((d, i) => [i, d])), onchange),
  h('label', null, 'Time', h('input', { type: 'time', required: true, value: v.time, oninput: e => { v.time = e.target.value; if (v.time) onchange(); } }))];
function timelinePanel(head) {
  const line = h('ol', { className: 'timeline' }), printed = h('ol', { className: 'steps' });
  const pop = h('div', { className: 'pop', id: 'step-info', hidden: true });
  const panel = h('section', { className: 'panel', 'aria-label': 'Schedule' });
  let open = null, pinned = false, timer;

  const close = () => { clearTimeout(timer); open?.setAttribute('aria-expanded', 'false'); open?.removeAttribute('aria-describedby'); open = null; pinned = false; pop.hidden = true; openPop = null; };
  const show = (btn, step) => {
    if (open !== btn) close();
    clearTimeout(timer); open = btn;
    btn.setAttribute('aria-expanded', 'true'); btn.setAttribute('aria-describedby', pop.id);
    pop.replaceChildren(...[h('strong', null, step.title), !step.unset && h('time', null, [step.note, step.when ?? clock(step.time)].filter(Boolean).join(' ')), !step.brief && h('p', null, step.info), (step.edit || step.pin || step.week) && editor(btn, step)].filter(Boolean));
    openPop = { panel, close };
    pop.hidden = false;
    // Sit under the point, but stay inside the panel; the arrow still marks the point.
    const box = panel.getBoundingClientRect(), dot = btn.getBoundingClientRect(), x = dot.left + dot.width / 2 - box.left;
    const left = Math.max(8, Math.min(x - pop.offsetWidth / 2, box.width - pop.offsetWidth - 8));
    pop.style.left = `${left}px`; pop.style.top = `${dot.bottom - box.top + 6}px`;
    pop.style.setProperty('--arrow', `${Math.max(14, Math.min(x - left, pop.offsetWidth - 14))}px`);
  };
  const editor = (btn, step) => {
    const done = f => { const i = [...line.children].indexOf(btn.parentElement); f(); line.children[i]?.querySelector('button').focus({ preventScroll: true }); close(); };
    const button = (text, f) => h('button', { type: 'button', onclick: () => done(f) }, text);
    if (step.week) {
      const at = new Date(step.time), v = { day: String(at.getDay()), time: localInput(at).slice(11) };
      return h('form', { onsubmit: e => { e.preventDefault(); done(() => step.week({ day: +v.day, time: v.time })); } }, h('div', { className: 'day-time' }, dayTime(v)),
        h('div', { className: 'row' }, h('button', null, 'Plan around this'), step.pinned && button('Remove plan', () => step.week(null))));
    }
    const input = h('input', { type: 'datetime-local', required: true, value: localInput(step.time) }), iso = () => new Date(input.value).toISOString();
    return h('form', { onsubmit: e => { e.preventDefault(); done(() => (step.edit ?? step.pin)(iso())); } }, h('label', null, 'Time', input),
      h('div', { className: 'row' }, step.edit && h('button', null, step.logged ? 'Change' : 'Log this time'), step.edit && button('Now', () => step.edit(new Date().toISOString())),
        step.logged && button('Clear', () => step.edit(null)),
        step.pin && !step.logged && h('button', { type: step.edit ? 'button' : 'submit', onclick: step.edit && (() => { if (input.reportValidity()) done(() => step.pin(iso())); }) }, 'Plan for this time'),
        step.pin && !step.logged && (step.pinned || step.unmet) && button('Remove plan', () => step.pin(null))));
  };
  pop.addEventListener('focusin', () => { clearTimeout(timer); pinned = true; });
  const closeSoon = () => { if (!pinned) { clearTimeout(timer); timer = setTimeout(close, 180); } };
  pop.addEventListener('pointerenter', () => clearTimeout(timer));
  pop.addEventListener('pointerleave', closeSoon);
  line.addEventListener('scroll', close);
  panel.addEventListener('keydown', e => { if (e.key === 'Escape') close(); });
  panel.addEventListener('focusout', e => { if (e.relatedTarget && !panel.contains(e.relatedTarget)) close(); });
  panel.addEventListener('click', e => { if (!e.target.closest('.timeline button, .pop')) close(); });

  const draw = steps => {
    close();
    line.replaceChildren(...steps.map((s, i) => {
      const btn = h('button', {
        type: 'button', 'aria-expanded': 'false',
        onpointerenter: e => { if (e.pointerType === 'mouse' && !pinned) show(btn, s); },
        onpointerleave: closeSoon,
        onfocus: () => { if (btn.matches(':focus-visible')) show(btn, s); },
        onclick: e => { if (open === btn && pinned) return close(); s.pick?.(); show(btn, s); pinned = true; if (!e.detail) pop.querySelector('input')?.focus(); }, // detail 0: opened from the keyboard
      }, h('span', { className: 'dot' }), h('strong', null, s.label ?? (s.cold && s.key === 'proof' ? 'Refrigerate' : SHORT[s.key])), h('time', null, s.unset ? 'No time yet' : s.when ?? clock(s.time)), s.state && h('span', { className: 'state' }, s.state));
      const next = steps[i + 1];
      return h('li', { className: [s.cold && 'cold', s.pinned && 'pinned', s.done && 'done', s.wrong && 'wrong', s.next && 'next', next && 'done' in s && !next.done && 'ahead'].filter(Boolean).join(' ') }, next && !s.unset && next.time > s.time && h('span', { className: 'wait' }, next.gap ?? wait((next.time - s.time) / 36e5) + (s.cold ? ' chill' : '')), btn);
    }));
    printed.replaceChildren(...steps.map(s => h('li', null, h('time', null, s.when ?? clock(s.time)), h('div', null, h('strong', null, s.title), h('p', null, s.info)))));
  };
  panel.append(h('div', { className: 'schedule-head' }, head), line, pop, printed);
  return { panel, draw };
}

/** The calculator's timeline. A recipe isn't for a date, so it works in weekdays. */
function schedulePanel(r) {
  const weighed = r.mode === 'weights', v = { step: weighed ? 'mix' : 'ready', day: '0', time: '' }, boxes = h('div', { className: 'plan-by' }), hint = h('p', { className: 'muted' });
  const { panel, draw: drawSteps } = timelinePanel([h('h2', null, 'Timeline'), boxes]);
  panel.append(hint);
  const set = plan => { if (plan) r.schedule = plan; else { delete r.schedule; v.step = weighed ? 'mix' : 'ready'; } keepDraft(); draw(); };
  let steps = '';
  const fromBoxes = () => set({ step: v.step, day: +v.day, time: v.time });
  function draw() {
    const c = calculate(kitchen(r), cal(r)), bad = c.errors.length > 0;
    // Keep the last timeline up while something is being retyped, so the page doesn't jump.
    panel.classList.toggle('stale', bad); boxes.hidden = bad && !steps;
    if (bad) { hint.textContent = steps ? 'The timeline will update once the recipe is complete.' : 'The timeline appears here once the recipe is complete.'; return; }
    const { plan, t0 } = planned(r, c), text = stepText(c, r), fromMix = weighed && (!plan || plan.step === 'mix'), at = k => t0 + offsetOf(c, k);
    if (fromMix) text.mix = [mixTitle(c), 'Count bulk time from when you finish.'];
    const shown = [...c.steps.filter(s => !fromMix || offsetOf(c, s.key) >= offsetOf(c, 'mix')).map(s => s.key), 'ready'];
    text.ready = ['Bread ready', readyText(c.ready.coolH, c.rye >= 50)];
    // Past a week, weekdays come round again, so number the days as well.
    const midnight = t => new Date(t).setHours(0, 0, 0, 0), dayNo = t => Math.round((midnight(t) - midnight(at(shown[0]))) / 864e5) + 1, long = dayNo(at('ready')) > 7;
    drawSteps(shown.map(k => ({ key: k, time: at(k), label: k === 'mix' ? mixTitle(c) : null, title: text[k][0], info: text[k][1], cold: isCold(k, r), pinned: plan?.step === k, when: long ? `Day ${dayNo(at(k))}, ${clock(at(k))}` : null, state: plan?.step === k ? 'Planned' : '',
      gap: k === 'ready' ? `${wait(c.ready.bakeH + c.ready.coolH)} bake, cool` : null, week: x => set(x && { step: k, ...x }) })));
    if (plan) v.step = plan.step; else if (!shown.includes(v.step)) v.step = 'ready';
    const when = new Date(at(v.step)); v.day = String(when.getDay()); v.time = plan?.time ?? localInput(when).slice(11);
    const key = ['levain', ...shown].join(), names = Object.fromEntries([...new Set(['ready', ...c.steps.map(s => s.key)])].map(k => [k, k === 'mix' ? mixTitle(c) : SHORT[k]]));
    // Leave the boxes alone while one is being used.
    if (key !== steps || !boxes.contains(document.activeElement)) { steps = key; boxes.replaceChildren(select('Plan around', v, 'step', names, pickStep), ...dayTime(v, fromBoxes)); }
    else { const [, d] = boxes.querySelectorAll('select'), t = boxes.querySelector('input'); if (document.activeElement !== d) d.value = v.day; if (document.activeElement !== t) t.value = v.time; }
    hint.replaceChildren(...(plan ? ['Everything else is timed around ', h('strong', null, `${names[plan.step]}, ${clock(at(plan.step))}`), '. ', h('button', { type: 'button', className: 'link', onclick: () => set(null) }, weighed ? 'Clear' : 'Start now instead')]
      : [weighed ? 'Assumes you’ve just mixed it. Set a day and time above, or select any point.' : 'This is the soonest it could be ready if you start now. Set when you want the bread, or select any point to plan around it.']));
  }
  // Choosing another step keeps the timeline where it is, and holds that step still from now on.
  const pickStep = () => { const c = calculate(kitchen(r), cal(r)); if (c.errors.length) return; const when = new Date(planned(r, c).t0 + offsetOf(c, v.step)); set({ step: v.step, day: when.getDay(), time: localInput(when).slice(11) }); };
  return { panel, draw };
}

// --- Recipes ----------------------------------------------------------------
function recipesView() {
  const list = [...state.recipes].sort((a, b) => a.name.localeCompare(b.name)), changed = r => r.history?.length ? ` Last changed ${new Date(r.history.at(-1).date).toLocaleDateString([], { month: 'short', day: 'numeric' })}.` : '';
  return [
    h('div', { className: 'top' }, h('h1', null, 'Recipes'), h('button', { className: 'primary', onclick: () => openDraft(defaultRecipe()) }, 'New recipe')),
    list.length ? h('ul', { className: 'list' }, list.map(r => {
      const bakes = state.bakes.filter(b => b.recipe.id === r.id), scores = bakes.map(score).filter(Boolean);
      return h('li', null,
        h('div', null, h('a', { className: 'name', href: '#/', onclick: e => { e.preventDefault(); openDraft(r); } }, r.name),
          h('div', { className: 'muted' }, `${num(r.hydration)}% hydration, ${num(r.salt)}% salt, ${num(r.levain.pct)}% levain. ${bakes.length} ${bakes.length === 1 ? 'bake' : 'bakes'}${scores.length ? `, best ${num(Math.max(...scores))} / 5` : ''}.${changed(r)}`)),
        h('button', { className: 'danger', onclick: attempt(async () => {
          if (!confirm(`Delete “${r.name}”? Its logged bakes are kept.`)) return;
          await api('DELETE', `recipes/${r.id}`); state.recipes = state.recipes.filter(x => x.id !== r.id);
          if (draft.id === r.id) { delete draft.id; keepDraft(); } render();
        }) }, 'Delete'));
    })) : h('p', { className: 'panel' }, 'No saved recipes yet. Set one up in the calculator, name it, and save it.'),
  ];
}

// --- Bakes ------------------------------------------------------------------
const bakesByDate = () => [...state.bakes].sort((a, b) => b.date.localeCompare(a.date));
const bakeName = b => b.name?.trim() || b.recipe.name || 'Untitled recipe';
const recipeName = b => state.recipes.find(r => r.id === b.recipe.id)?.name || b.recipe.name;
const PEAKED = { yes: 'Yes', early: 'No, mixed early', unsure: 'Not sure' };
const PROOFING = { under: 'Underproofed', right: 'Just right', over: 'Overproofed' };

function bakesView() {
  const list = bakesByDate();
  return [
    h('div', { className: 'top' }, h('h1', null, 'Bakes')),
    list.length ? h('ul', { className: 'list' }, list.map(b => h('li', null,
      h('div', null, h('a', { className: 'name', href: `#/bakes/${b.id}` }, bakeName(b)),
        h('div', { className: 'muted' }, [bakeName(b) !== recipeName(b) && recipeName(b), day(b.date), `${num(asMade(b).hydration)}% hydration`, PROOFING[b.proofing]].filter(Boolean).join(', '))),
      h('span', { className: 'score' }, scoreText(b)))))
      : h('p', { className: 'panel' }, 'No bakes yet. Open the calculator and choose Start a bake.'),
  ];
}

let flushBake = async () => {}, refreshBake = () => {}, refreshMenus = () => {}, deselect = () => {};
// After the click rather than on press, so nothing moves from under the pointer.
addEventListener('click', e => deselect(e));
addEventListener('keydown', e => { if (e.key === 'Escape') deselect(e); });
async function shrink(file) {
  const img = await createImageBitmap(file, { imageOrientation: 'from-image' }).catch(() => { throw new Error('This browser can’t open that image type. Try a JPEG or PNG.'); });
  const k = Math.min(1, 1600 / Math.max(img.width, img.height));
  const cv = h('canvas', { width: Math.round(img.width * k), height: Math.round(img.height * k) });
  cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
  return new Promise((ok, no) => cv.toBlob(x => x ? ok(x) : no(new Error('Could not process that photo.')), 'image/jpeg', 0.82));
}

function bakeView(id) {
  const b = state.bakes.find(x => x.id === id);
  if (!b) return [h('h1', null, 'Bake not found'), h('p', null, h('a', { href: '#/bakes' }, 'All bakes'))];
  const c = calculate(b.recipe), r = b.recipe, coldBulk = r.proof === 'bulk';
  const planned = r.fermentTempF ?? r.roomTempF;
  let timer = null;
  const saved = h('span', { className: 'muted' }, 'Changes save automatically');
  const push = async () => {
    clearTimeout(timer); if (!timer) return; timer = null;
    const { photos, ...data } = b;
    try { await api('PUT', `bakes/${b.id}`, data); saved.textContent = 'Saved'; }
    catch (e) { timer = setTimeout(push, 5000); saved.textContent = 'Not saved. Trying again…'; say(e.message, true); throw e; }
  };
  flushBake = push;
  const change = () => { saved.textContent = 'Saving…'; clearTimeout(timer); timer = setTimeout(() => push().catch(() => {}), 600); drawResult(); };

  const result = h('div'), tips = h('section', { className: 'panel' });
  // What was weighed out. Blank means as planned, and nothing is stored until something is entered.
  const p = plannedWeights(r), pick = ({ type, brand, name, protein }) => ({ type, protein, ...(brand && { brand }), ...(name && { name }) });
  const used = b.used ?? { flours: p.flours.map(f => ({ ...pick(f), weight: null })), mixins: p.mixins.map(m => ({ name: m.name, weight: null })), weights: blankWeights() };
  const useChange = () => { b.used = used; change(); };
  // Rows sit in the stage they go in. The plan decides which, so a box never moves while it's being typed in.
  const rests = c.autolyseMin > 0, held = rests && c.reserve > 0;
  const levainRows = h('tbody'), restRows = h('tbody'), mixRows = h('tbody'), flourEdit = h('div'), made = h('div'), usedError = h('div');
  const levainNote = h('p'), restNote = h('p'), mixNote = h('p'), waterNote = h('small');
  const usedRow = (name, obj, key, planned, extra, label = typeof name === 'string' ? name : 'Mix-in') => h('tr', null, h('td', null, name, extra), h('td', null, planned == null ? '–' : grams(planned)), h('td', null,
    h('input', { type: 'number', step: 'any', inputMode: 'decimal', min: 0, 'aria-label': `${label} used, in grams`, value: obj[key] ?? '', oninput: e => { obj[key] = e.target.value === '' ? null : Number(e.target.value); useChange(); } })));
  const drawUsed = () => {
    const w = used.weights, remove = (list, i, name) => h('button', { type: 'button', 'aria-label': `Remove ${name}`, onclick: () => { list.splice(i, 1); drawUsed(); useChange(); } }, '×');
    const flours = used.flours.map((f, i) => usedRow(flourName(f), f, 'weight', p.flours[i]?.weight)), water = usedRow('Water', w, 'water', p.weights.water, waterNote), salt = usedRow('Salt', w, 'salt', p.weights.salt);
    const mixins = used.mixins.map((m, i) => i < p.mixins.length ? usedRow(m.name || 'Mix-in', m, 'weight', p.mixins[i].weight)
      : usedRow(h('span', { className: 'added' }, h('input', { 'aria-label': 'Mix-in name', placeholder: 'Mix-in', value: m.name ?? '', oninput: e => { m.name = e.target.value; useChange(); } }), remove(used.mixins, i, m.name || 'mix-in')), m, 'weight'));
    levainRows.replaceChildren(usedRow('Starter', w, 'seed', p.weights.seed), usedRow(c.levain?.flourName ?? 'Flour', w, 'feedFlour', p.weights.feedFlour, null, 'Flour fed to the levain'), usedRow('Water', w, 'feedWater', p.weights.feedWater, null, 'Water fed to the levain'));
    restRows.replaceChildren(...(rests ? [...flours, water, ...(held ? [] : [salt])] : []));
    mixRows.replaceChildren(...(rests ? [] : [...flours, water]), usedRow('Levain', w, 'levain', p.weights.levain), ...(rests && !held ? [] : [salt]), ...mixins);
    flourEdit.replaceChildren(...used.flours.map((f, i) => h('div', { className: 'line mix' },
      flourSelect('Flour', { key: f.brand ?? f.type, name: f.name }, x => { delete f.name; delete f.brand; Object.assign(f, x); drawUsed(); useChange(); }),
      field('Protein', f, 'protein', { unit: '%', min: 0, onchange: useChange }), i >= p.flours.length && remove(used.flours, i, flourName(f)))));
  };
  drawUsed();
  const drawStages = () => {
    const m = asMade(b), now = calculate(m);
    for (const el of [levainNote, restNote, mixNote, waterNote]) el.replaceChildren();
    for (const k of ['levain', 'autolyse', 'mix', 'bake']) if (sections[k]) sections[k].gist.textContent = '';
    if (now.errors.length) return;
    const L = now.levain, { autolyse, mix } = doughStages(now), warm = now.waterTempF != null ? `Use water at ${temp(now.waterTempF)}. ` : '', back = keptBack(now);
    const built = ['seed', 'feedFlour', 'feedWater'].map(k => used.weights[k] ?? p.weights[k]), build = built.some(x => x != null) ? built.reduce((x, y) => x + (y ?? 0), 0) : L.build;
    levainNote.append(h('strong', null, `Makes ${grams(build)}. Use ${grams(L.weight)} in the dough.`), m.levain.ratio > 0 ? ` Peaks in about ${range(now.peak)} at ${temp(now.tempF)}.` : ' Use it at its peak.');
    if (back) waterNote.append(`${grams(now.water - now.reserve)} now, ${grams(now.reserve)} kept back`);
    if (rests) restNote.append(h('strong', null, autolyse ? `Mix ${grams(autolyse.total)}, then rest ${now.autolyseMin} min.` : 'No rest needed.'), ` ${warm}${back ? 'Keep back the salt too.' : ''}`);
    else restNote.append('Skip it. Mostly-rye dough has little gluten to develop.');
    mixNote.append(h('strong', null, `Makes ${grams(mix.total)} of dough.`), ` ${rests ? '' : warm}When the levain peaks, ${!autolyse ? 'mix everything together' : `work it into the autolysed dough${back ? ', with the salt dissolved in the water you kept back' : ''}`}.${now.mixins.length ? ' Add mix-ins last.' : ''}`, h('br'), h('br'), `${finishText(now, m)} Log this step once the dough is covered, because bulk counts from then.`);
    if (!sections.bake) return;
    sections.levain.gist.textContent = grams(build);
    sections.autolyse.gist.textContent = rests && autolyse ? `${grams(autolyse.total)}, rest ${now.autolyseMin} min` : 'Skip';
    sections.mix.gist.textContent = `${grams(mix.total)} of dough`;
    sections.bake.gist.textContent = `${ovenTemp(now.bake.ovenF)}, ${now.bake.low}–${now.bake.high} min in total`;
  };
  const drawMade = () => {
    const m = madeRecipe(b), d = calculate(m);
    usedError.replaceChildren(); made.replaceChildren();
    if (d.errors.length) { usedError.replaceChildren(...[...new Set(d.errors)].map(e => h('p', { className: 'error' }, e)), h('p', { className: 'muted' }, 'Until that’s fixed, everything here uses the planned amounts.')); return; }
    const row = (n, a, z) => h('tr', { className: a !== z ? 'diff' : '' }, h('td', null, n), h('td', null, a), h('td', null, z)), of = (x, fn) => x.errors.length ? '–' : fn(x);
    made.replaceChildren(h('table', null, h('thead', null, h('tr', null, h('th', null, 'Differences are shaded'), h('th', null, 'Planned'), h('th', null, 'Actual'))), h('tbody', null,
      row('Hydration', `${num(r.hydration)}%`, `${num(m.hydration)}%`), row('Salt', `${num(r.salt)}%`, `${num(m.salt)}%`), row('Levain', `${num(r.levain.pct)}%`, `${num(m.levain.pct)}%`),
      row('Flour per part starter', num(r.levain.ratio), num(m.levain.ratio)), row('Total dough', of(c, x => grams(x.doughWeight)), grams(d.doughWeight)))));
  };
  // Moving the recipe toward what this bake taught.
  const picked = new Map();
  const offers = () => {
    const now = state.recipes.find(x => x.id === r.id);
    if (!now || calculate(now).errors.length) return [];
    const { changes } = advise(b), same = recipeChanges(now, { ...now, ...changes }), newest = !state.bakes.some(x => x !== b && x.recipe.id === r.id && x.date > b.date);
    const lessons = same.filter(x => x.key === 'riseTarget' && changes.riseTarget != null || x.key === 'tempF').map(x => ({ ...x, on: newest }));
    const amounts = recipeChanges(now, asMade(b)).filter(x => !['loafWeight', 'tempF', 'riseTarget', 'proof'].includes(x.key));
    return [...amounts, ...lessons];
  };
  const updateRecipe = attempt(async () => {
    const chosen = offers().filter(x => picked.get(x.key) ?? x.on);
    if (!chosen.length) return say('Choose what to change first.');
    state.recipes = (await api('GET', 'state')).recipes;
    const now = state.recipes.find(x => x.id === r.id);
    if (!now) { drawResult(); return say('That recipe has been deleted.'); }
    const next = await saveRecipe(applyChanges(now, chosen), { bake: b });
    // The calculator may have this recipe open: bring it along, with any unsaved edits.
    if (draft.id === next.id && draft.updated === now.updated) { draft = { ...applyChanges(draft, chosen), updated: next.updated }; keepDraft(); }
    picked.clear(); drawResult(); say(`${next.name} updated.`);
  });
  // Or keep the original and make another recipe out of this bake.
  const newName = { v: '' }, nameBox = field('New recipe name', newName, 'v', { type: 'text' }), created = h('p');
  const createRecipe = attempt(async () => {
    const errors = calculate(madeRecipe(b)).errors; if (errors.length) return say(errors[0]);
    const name = newName.v.trim() || nameBox.querySelector('input').placeholder;
    state.recipes = (await api('GET', 'state')).recipes;
    if (state.recipes.some(x => x.name.trim().toLowerCase() === name.toLowerCase())) { nameBox.querySelector('input').focus(); return say(`You already have a recipe called ${name}. Choose another name.`); }
    const lessons = offers().filter(x => ['tempF', 'riseTarget'].includes(x.key) && (picked.get(x.key) ?? x.on)), { recipe, changes } = recipeFromBake(b, lessons), now = new Date().toISOString();
    const copy = { ...recipe, id: uid(), name, updated: now, history: [{ date: now, created: true, bakeId: b.id, bakeName: bakeName(b), bakeDate: b.date, changes }] };
    await api('PUT', `recipes/${copy.id}`, copy); upsert(state.recipes, copy);
    newName.v = nameBox.querySelector('input').value = '';
    created.replaceChildren(h('strong', null, `${name} created. `), h('button', { type: 'button', className: 'small', onclick: () => openDraft(state.recipes.find(x => x.id === copy.id) ?? copy) }, 'Open it'));
    drawResult(); say(`${name} created.`);
  });
  const drawCreate = list => {
    const { changes, oven } = recipeFromBake(b), saved = state.recipes.some(x => x.id === r.id);
    if (saved && !list.length && !changes.length && !oven) return created.hasChildNodes() ? [created] : [];
    const base = b.name?.trim() || `${r.name || 'Untitled recipe'}, ${day(b.date)}`, taken = n => state.recipes.some(x => x.name.trim().toLowerCase() === n.toLowerCase());
    let name = base; for (let i = 2; taken(name); i++) name = `${base} (${i})`;
    nameBox.querySelector('input').placeholder = name;
    return [h('h3', null, saved ? 'Or create a new recipe' : 'Create a recipe from this bake'),
      h('p', { className: 'muted' }, `Uses this bake’s amounts, loaf size, folding and oven${list.some(x => ['tempF', 'riseTarget'].includes(x.key)) ? ', plus the temperature and rise if ticked above' : ''}.${saved ? ' The original recipe stays the same.' : ''}`),
      h('div', { className: 'create' }, nameBox, h('button', { type: 'button', onclick: createRecipe }, 'Create new recipe')), created];
  };
  const drawUpdate = () => {
    const now = state.recipes.find(x => x.id === r.id), list = offers();
    if (!now) return [h('p', { className: 'muted' }, 'This bake’s recipe isn’t saved. Open it in the calculator to save it.'), h('button', { onclick: () => openDraft(r) }, 'Open this recipe'), ...drawCreate(list)];
    return [h('h4', null, `Update ${now.name}`),
      ...(list.length ? [h('p', { className: 'muted' }, 'Tick what should become part of your ideal recipe. This bake keeps its own record.'),
        h('div', { className: 'ticks' }, list.map(x => h('label', null, h('input', { type: 'checkbox', checked: picked.get(x.key) ?? x.on ?? false, onchange: e => picked.set(x.key, e.target.checked) }), h('span', null, changeText(x)))))]
        : [h('p', { className: 'muted' }, 'Your recipe already matches this bake.')]),
      h('div', { className: 'row' }, list.length > 0 && h('button', { className: 'primary', onclick: updateRecipe }, 'Update recipe'), h('button', { onclick: () => openDraft(now) }, 'Open this recipe')), ...drawCreate(list)];
  };

  const plan = timelinePanel([h('h2', null, 'Timeline'), h('span')]), planNote = h('p', { className: 'muted' }), schedule = h('div', { className: 'schedule' }, plan.panel);
  plan.panel.append(planNote);
  // One section per group of ingredients, plus the bake. The one that's next opens by itself, unless another point on the timeline is selected.
  // chosen: sections opened (true) or closed (false) by their heading. selected: the section of the selected point, or the point's own key if it has none.
  const sections = {}, chosen = new Map();
  let timeline = null, current, selected = null, justSelected = false, dateField;
  const stage = (key, name, ...body) => {
    const gist = h('span', { className: 'gist' }), badge = h('span', { className: 'badge' });
    const el = h('details', { className: 'panel stage' }, h('summary', { onclick: e => { e.preventDefault(); chosen.set(key, !el.open); if (selected === key) selected = null; syncStages(); } }, h('h2', null, name), gist, badge), h('div', { className: 'stage-body' }, body));
    sections[key] = { el, gist, badge };
    return el;
  };
  const syncStages = () => {
    const now = timeline ? currentStage(timeline) : 'review', due = key => key === now || (key === 'bake' && timeline && inOven(timeline));
    if (now !== current) {
      // Sections opened by their heading stay open as the bake moves on; one opened from the timeline does not.
      if (selected) chosen.delete(selected);
      for (const [key, open] of chosen) if (!open) chosen.delete(key);
      selected = null; current = now;
    }
    for (const [key, { el, badge }] of Object.entries(sections)) {
      const step = timeline?.steps.find(s => s.key === (key === 'folds' ? 'foldsEnd' : key)), typing = el.contains(document.activeElement) && document.activeElement.matches('input, select, textarea');
      el.open = key === selected || (chosen.get(key) ?? ((due(key) && !selected) || (el.open && typing)));
      el.classList.toggle('current', key === now);
      if (key === 'review') { badge.textContent = score(b) ? scoreText(b) : key === now ? 'Next' : ''; continue; }
      badge.textContent = step?.logged ? `Logged ${clock(step.time)}` : key !== now ? '' : step?.next || key === 'mix' || timeline.steps.some(s => s.next && s.key === key) ? 'Next' : 'Now';
    }
  };
  // Selecting a point opens its section and minimizes the next step's. Clicking anywhere else, apart from in that section,
  // minimizes it, even if its heading had opened it, and the next step's opens again, even if its heading had closed it.
  const selectPoint = key => {
    chosen.delete(selected); selected = key; justSelected = true;
    if (chosen.get(current) === false) chosen.delete(current);
    syncStages();
  };
  deselect = e => {
    if (justSelected) { justSelected = false; return; }
    const path = e.composedPath(), pop = path.find(x => x.id === 'step-info');
    if (!selected || path.includes(sections[selected]?.el) || (pop && !pop.hidden)) return;
    chosen.delete(selected); selected = null; syncStages();
  };
  // Folding for this bake only, and the time it finished.
  const folding = (({ count, everyMin }) => ({ count, everyMin }))(foldPlan(asMade(b))), foldNote = h('div'), setLastFold = v => { b.times.foldsEnd = v; change(); };
  const lastFold = h('input', { type: 'datetime-local', onchange: e => setLastFold(e.target.value ? new Date(e.target.value).toISOString() : null) });
  const lastFoldBox = h('div', { className: 'last-fold' }, h('label', null, 'Time of the last fold', lastFold), h('button', { type: 'button', onclick: () => setLastFold(new Date().toISOString()) }, 'Now'));
  const drawFolds = () => {
    const f = timeline?.plan.folds, step = k => timeline.steps.find(s => s.key === k);
    if (sections.folds) sections.folds.gist.textContent = f ? foldText(f) : '';
    lastFoldBox.hidden = !f?.count;
    if (document.activeElement !== lastFold) lastFold.value = b.times.foldsEnd ? localInput(b.times.foldsEnd) : '';
    if (!f?.count) return foldNote.replaceChildren(f ? h('p', null, 'No folds for this bake. Leave the dough alone until the end of bulk.') : '');
    const end = step('foldsEnd').time, start = f.count > 1 ? step('folds').time : end, hm = t => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    foldNote.replaceChildren(...[h('p', null, h('strong', null, f.count > 1 ? `${f.count} sets in the first ${dur(f.endH)} of bulk.` : `One set, ${dur(f.endH)} into bulk.`), ' For each, stretch every side of the dough up and fold it over the middle. Then leave the dough alone.'),
      !timeline.unanchored && h('ol', { className: 'fold-times' }, Array.from({ length: f.count }, (_, i) => h('li', null, h('span', null, `Set ${i + 1}`), h('time', null, hm(f.count > 1 ? start + (end - start) * i / (f.count - 1) : end))))),
      !timeline.live.folds.fits && h('p', { className: 'warn' }, 'These folds would run past the end of bulk. Use fewer sets, or do them closer together.')].filter(Boolean));
  };
  const drawPlan = () => {
    const tl = bakeTimeline(b, b.predicted.cal ?? learn(state.bakes.filter(x => x !== b), r.starterId));
    timeline = tl; syncStages(); drawFolds();
    if (!tl) { plan.draw([]); planNote.textContent = 'This bake’s recipe can’t be calculated, so there is no timeline.'; return; }
    const m = asMade(b), before = stepText(tl.plan, m), after = stepText(tl.live, m);
    const pin = (step, time) => {
      const starts = () => { const s = bakeTimeline(b, b.predicted.cal)?.steps; return s && !s.some(x => x.logged) ? localInput(s[0].time).slice(0, 10) : null; }, was = starts();
      if (time) b.pin = { step, time }; else delete b.pin;
      // Before anything is logged the whole bake moves, so its date does too, unless it was changed by hand.
      if (was && b.date === was) dateField.querySelector('input').value = b.date = starts();
      change();
    }, baked = tl.steps.at(-1).logged;
    plan.draw([...tl.steps.map(s => {
      const [title, info] = (['levain', 'autolyse', 'mix'].includes(s.key) ? before : after)[s.key], field = STEP_TIME[s.key];
      return { ...s, label: s.key === 'mix' ? mixTitle(tl.plan) : null, title, info, unset: tl.unanchored, cold: isCold(s.key, r), note: s.logged ? 'Logged' : s.pinned ? 'Planned' : 'Estimated', when: dated(s.time),
        wrong: tl.outOfOrder && (tl.fix ? tl.fix.some(f => f.key === s.key) : s.key === tl.outOfOrder[1]),
        state: tl.unanchored ? '' : tl.outOfOrder && (tl.fix ? tl.fix.some(f => f.key === s.key) : s.key === tl.outOfOrder[1]) ? 'Check time' : s.logged ? 'Logged' : s.pinned ? 'Planned' : s.next ? 'Next' : s.done ? '' : 'Estimated',
        brief: Boolean(sections[s.key]), // its section has the details; the last fold shares one, so it keeps its own
        pick: () => selectPoint(s.key === 'foldsEnd' ? 'folds' : s.key),
        edit: v => { b.times[field] = v; if (s.key === 'mix') delete b.times.knead; change(); }, pin: t => pin(s.key, t), unmet: b.pin?.step === s.key };
    }), { key: 'ready', time: tl.ready.time, when: dated(tl.ready.time), title: 'Bread ready', info: readyText(tl.ready.coolH, tl.live.rye >= 50), unset: tl.unanchored, pinned: tl.ready.pinned,
      note: tl.ready.pinned ? 'Planned' : 'Estimated', state: tl.unanchored ? '' : tl.ready.pinned ? 'Planned' : baked && tl.ready.time <= Date.now() ? '' : 'Estimated', done: baked && tl.ready.time <= Date.now(),
      gap: `${wait((tl.ready.time - tl.steps.at(-1).time) / 36e5)} bake, cool`, pick: () => selectPoint('ready'), pin: baked ? null : t => pin('ready', t), unmet: b.pin?.step === 'ready' }]);
    const fit = !tl.outOfOrder && pinNote(tl);
    planNote.replaceChildren(...(tl.outOfOrder ? orderNote(tl) : [!fit?.warn && note(tl), fit && ` ${fit.text}`].filter(Boolean)));
    planNote.className = tl.outOfOrder ? 'error' : fit?.warn ? 'warn' : 'muted';
  };
  const note = tl => tl.unanchored ? 'Select any point to set its time, and the rest fill in around it.'
      : tl.measured ? `Bulk and proof estimates use your measured dough temperature, ${temp(tl.measured)}.` : 'Select a point to log or change its time. The estimates change based on these updates.';
  /** What planning for a set time does to the dough, and whether it's a problem. */
  const pinNote = tl => {
    const p = tl.pin; if (!p) return null;
    const name = k => k === 'mix' ? mixTitle(tl.plan) : SHORT[k], set = `${name(p.step)} is planned for ${dated(p.time)}`;
    if (p.late) return { warn: true, text: `${set}, but that’s before a step you’ve already logged, so it isn’t used. Plan a later time.` };
    if (p.missed) return { warn: true, text: `${set}. To make that, you’d have had to ${tl.steps[0].key === 'levain' ? 'feed the levain' : 'start'} by ${dated(p.missed)}. Plan a later time, or log your steps as you go.` };
    if (p.soonest) return { warn: true, text: `${set}, but the dough won’t be ready by then, so the timeline shows the usual estimates. The soonest would be about ${dated(p.soonest)}.` };
    const g = p.gap, off = g ? g.haveH - g.needH : 0;
    if (!g || Math.abs(off) < 0.25) return { text: `${set}.` };
    if (g.chill) return { warn: g.haveH < 8 || g.haveH > 48, text: `${set}, which gives the dough ${dur(g.haveH)} in the fridge instead of ${dur(g.needH)}.${g.haveH < 8 ? ' That’s short, as 8 h or more is usual.' : g.haveH > 48 ? ' That’s long. Past about 48 h, dough can turn slack and very sour.' : ''}` };
    return { warn: true, text: `${set}. That leaves ${dur(g.haveH)} between ${name(g.from)} and ${name(g.to)}, ${dur(Math.abs(off))} ${off < 0 ? 'less' : 'more'} than estimated. ${off < 0 ? 'Ferment somewhere warmer, or plan a later time.' : 'Ferment somewhere cooler, or plan an earlier time.'}` };
  };
  const orderNote = tl => {
    const [first, second] = tl.outOfOrder.map(k => tl.steps.find(s => s.key === k)), said = s => `${SHORT[s.key]} (${clock(s.time)})`;
    const text = `${said(second)} is logged before ${said(first)}. `;
    if (!tl.fix) return [text + 'Select a point to fix its time.'];
    const twelve = tl.fix.some(f => new Date(f.to).getHours() % 12 === 0 && tl.steps.find(s => s.key === f.key).time % 864e5 !== f.to % 864e5);
    return [text, `Did you mean ${tl.fix.map(f => `${SHORT[f.key]} at ${clock(f.to)}`).join(' and ')}?${twelve ? ' (12 AM is midnight, 12 PM is noon.)' : ''} `,
      h('button', { type: 'button', onclick: () => { for (const f of tl.fix) b.times[STEP_TIME[f.key]] = new Date(f.to).toISOString(); change(); say('Times corrected.'); } }, tl.fix.length > 1 ? 'Correct these times' : 'Correct this time')];
  };
  // The oven for this bake only. The recipe's own settings stay as they are.
  const oven = { vessel: b.oven?.vessel ?? r.oven?.vessel ?? 'covered', type: (b.oven?.convection ?? r.convection) ? 'fan' : 'still' };
  const ovenField = field('Oven setting', b.actual, 'ovenF', { unit: 'temp', onchange: change, hint: 'What the dial says. Blank uses the suggestion.' });
  const baking = h('div', { 'aria-live': 'polite' }), why = h('div'), whyBox = h('details', null, h('summary', null, 'About these numbers'), why);
  const coolNote = h('p', { className: 'warn' });
  const drawBaking = () => {
    const m = asMade(b), now = calculate(m), plan = c.bake, set = b.actual.ovenF;
    coolNote.textContent = coolText(now);
    if (now.errors.length) return baking.replaceChildren();
    const k = now.bake, suggested = calculate({ ...m, oven: { ...m.oven, setF: null } }).bake;
    ovenField.querySelector('input').placeholder = ovenTemp(suggested.ovenF).replace(/\D+$/, '');
    const moved = plan && (k.low !== plan.low || k.high !== plan.high || k.ovenF !== plan.ovenF || k.vessel !== plan.vessel || k.convection !== plan.convection);
    baking.replaceChildren(...[set != null && !ovenInRange(set) && h('p', { className: 'error' }, `Enter an oven setting between ${ovenTemp(300)} and ${ovenTemp(1000)}. Until then, this uses the suggested setting.`),
      moved && h('p', { className: 'muted' }, `Changed for this bake. The recipe’s plan was ${ovenTemp(plan.ovenF)} for ${plan.low}–${plan.high} min in total.`), bakeNumbers(now),
      h('p', null, `Preheat the oven with the ${k.vessel === 'covered' ? 'pot' : 'stone'} inside. The loaf is done when it’s deep brown and ${inside(k)} in the middle.`), h('p', { className: 'warn' }, coolText(now))].filter(Boolean));
    why.replaceChildren(...bakeNotes(now), h('p', { className: 'muted' }, 'Bake times are estimates for one loaf. Start checking 5 min early.'));
  };
  const ovenChange = () => { b.oven = { vessel: oven.vessel, convection: oven.type === 'fan' }; change(); };
  refreshBake = drawPlan;
  // Whether the levain was ready, and whether this bake should teach the calculator anything about the starter.
  const peak = { v: null }, peakNote = h('small'), skipBox = h('input', { type: 'checkbox', onchange: () => { b.skipTiming = skipBox.checked; change(); } });
  const peakPick = choices('Had the levain peaked when you mixed?', peak, 'v', Object.entries(PEAKED), () => { b.levainPeak = peak.v; b.skipTiming = peak.v !== 'yes'; change(); });
  const drawPeak = () => {
    const v = b.levainPeak ?? (b.times.peaked ? 'yes' : null);
    peakPick.querySelectorAll('input').forEach((x, i) => { x.checked = Object.keys(PEAKED)[i] === v; });
    skipBox.checked = Boolean(b.skipTiming);
    peakNote.textContent = (v === 'yes' && !b.skipTiming ? levainActual({ ...b, levainPeak: null }) ? `Uses the peak time you logged, ${clock(b.times.peaked)}. ` : 'The time you log for this step counts as the levain’s peak. If it peaked well before you mixed, choose Not sure. ' : '')
      + (v === 'early' ? 'A levain used early is less active, so bulk may take longer than estimated. Go by the rise. ' : '')
      + (b.skipTiming ? 'This bake’s levain and bulk times won’t change your predictions.' : v === 'early' || v === 'unsure' ? 'Its bulk time still counts toward your predictions, but its levain time doesn’t.' : '');
  };
  const drawResult = () => {
    drawPlan(); drawMade(); drawStages(); drawBaking(); drawPeak();
    const rows = [['Levain peak', b.predicted.peakH, levainActual(b)], [coldBulk ? 'Bulk before the fridge' : 'Bulk', b.predicted.bulkH, bulkActual(b)]];
    result.replaceChildren(h('table', null, h('thead', null, h('tr', null, h('th', null, ''), h('th', null, 'Predicted'), h('th', null, 'Actual'))),
      h('tbody', null, rows.map(([n, p, a], i) => h('tr', null, h('td', null, n), h('td', null, dur(p)), h('td', null, i || !['early', 'unsure'].includes(b.levainPeak) ? dur(a) : b.levainPeak === 'early' ? 'Mixed early' : a ? `${dur(a)}, not sure` : 'Not sure'))),
        coldBulk && h('tr', null, h('td', null, 'Rise going into the fridge'), h('td', null, b.predicted.fridgeRise == null ? '–' : `${b.predicted.fridgeRise}%`), h('td', null, b.actual.fridgeRisePct ? `${num(b.actual.fridgeRisePct)}%` : '–')),
        h('tr', null, h('td', null, coldBulk ? 'Rise at end of bulk' : 'Rise'), h('td', null, `${b.predicted.rise}%`), h('td', null, b.actual.risePct ? `${num(b.actual.risePct)}%` : '–')))));
    const { tips: t } = advise(b);
    tips.replaceChildren(h('h3', null, 'Next time'),
      ...(t.length ? t.map(x => h('p', null, typeof x === 'string' ? x : `The dough was ${temp(x.measured)}, not the planned ${temp(x.planned)}. Plan the next bake with the measured temperature.`))
        : [h('p', { className: 'muted' }, 'Choose how proofed the crumb looks to get a suggestion.')]),
      ...drawUpdate());
  };
  const title = h('h1', null, bakeName(b));
  const photos = h('div', { className: 'photos' });
  const drawPhotos = () => photos.replaceChildren(...b.photos.map((p, i) => h('figure', null,
    h('a', { href: `api/photos/${p}`, target: '_blank' }, h('img', { src: `api/photos/${p}`, alt: `${bakeName(b)}, photo ${i + 1}`, loading: 'lazy' })),
    h('button', { type: 'button', className: 'danger', onclick: attempt(async () => { if (!confirm('Delete this photo?')) return; await api('DELETE', `photos/${p}`); b.photos = b.photos.filter(x => x !== p); drawPhotos(); }) }, 'Delete'))));
  drawPhotos();
  const ingredients = rows => rows.children.length > 0 && h('table', { className: 'used' }, h('thead', null, h('tr', null, h('th', null, 'Ingredient'), h('th', null, 'Plan'), h('th', null, 'Used (g)'))), rows);
  const flourBox = h('details', null, h('summary', null, 'Change or add flours'), flourEdit,
    h('button', { type: 'button', className: 'small', onclick: () => { used.flours.push({ type: 'ww', protein: FLOURS.ww.protein, weight: null }); drawUsed(); } }, 'Add flour'));
  const stages = h('div', { className: 'stages' },
    stage('levain', '1. Levain', ingredients(levainRows), h('div', null, levainNote)),
    stage('autolyse', '2. Autolyse', ingredients(restRows), h('div', null, restNote, rests && flourBox)),
    stage('mix', '3. Dough mix', ingredients(mixRows), h('div', null, mixNote, peakPick, h('div', { className: 'ticks' }, h('label', null, skipBox, h('span', null, 'Leave this bake out of my starter’s timing'))), peakNote, !rests && flourBox, h('button', { type: 'button', className: 'small', onclick: () => { used.mixins.push({ name: '', weight: null }); drawUsed(); mixRows.lastChild.querySelector('input').focus(); } }, 'Add mix-in'))),
    stage('folds', '4. Stretch and fold', h('div', null, foldNote, lastFoldBox), h('div', null, foldFields(folding, () => { b.folds = { ...folding }; change(); }), h('p', null), h('small', null, 'This changes this bake only, not your recipe.'))),
    stage('bake', '5. Bake', h('div', { className: 'whole' },
      h('div', { className: 'fields' }, ovenField,
        select('Baked', oven, 'vessel', { covered: 'In a covered pot', open: 'On a stone with steam' }, ovenChange),
        select('Oven', oven, 'type', { still: 'Conventional', fan: 'Convection (fan)' }, ovenChange, 'These change this bake only, not your recipe'),
        field('Actual total bake time', b.actual, 'bakeMin', { unit: 'min', onchange: change }),
        field('Inside the loaf', b.actual, 'internalF', { unit: 'temp', onchange: change }),
        field('Baked weight', b.actual, 'bakedWeight', { unit: 'g per loaf', onchange: change })),
      h('p', null), baking, whyBox)));

  stages.append(stage('review', '6. The verdict', 
    h('div', { className: 'split' },
      h('div', null,
        h('section', { className: 'panel' }, h('h3', null, 'Measurements'),
          h('div', { className: 'fields' },
            field('Room temperature', b.actual, 'roomTempF', { unit: 'temp', onchange: change, hint: `Planned ${temp(r.roomTempF)}` }),
            field('Dough temperature', b.actual, 'doughTempF', { unit: 'temp', onchange: change, hint: `Average during bulk${coldBulk ? ', before the fridge' : ''}. Planned ${temp(planned)}.` }),
            coldBulk && field('Rise going into the fridge', b.actual, 'fridgeRisePct', { unit: '%', onchange: change }),
            field('Rise at end of bulk', b.actual, 'risePct', { unit: '%', onchange: change, hint: '50% means 1.5 times the starting volume' }),
            field('Indoor humidity', b.actual, 'humidity', { unit: '%', min: 0, max: 100, onchange: change, hint: 'Relative humidity. Optional.' }),
            field('pH at end of bulk', b.actual, 'ph', { onchange: change, hint: 'Optional' }),
            // Replaced by logged times; shown only for bakes that already have it.
            b.actual.proofH != null && field('Final proof', b.actual, 'proofH', { unit: 'h', onchange: change }),
          ),
          h('h3', null, 'Predicted and actual'), result,
          h('small', null, coldBulk ? 'To teach the calculator your starter’s speed, log Mix and knead dough and Into fridge on the timeline, plus the dough’s temperature and its rise going into the fridge. For the levain, log Feed levain and answer the question under Dough mix.' : 'To teach the calculator your starter’s speed, log Mix and knead dough and Shape on the timeline, plus dough temperature and rise. For the levain, log Feed levain and answer the question under Dough mix.'),
          h('details', null, h('summary', null, 'Planned and actual dough'), made,
            h('p', { className: 'muted' }, `Planned at ${temp(planned)}${r.altitudeFt ? `, ${height(r.altitudeFt)} altitude` : ''}. ${FRIDGE[r.proof]}.`),
            b.starter && h('p', { className: 'muted' }, `Starter: ${b.starter.name}${b.starter.since ? `, ${age(b.starter.since, b.date)} old at this bake` : ''}`)))),
      h('div', null,
        h('section', { className: 'panel' }, h('h3', null, 'How it turned out'), coolNote,
          choices(['Proofing, judged from the crumb', examplesLink('proofing', 'Proofing')], b, 'proofing', Object.entries(PROOFING), change),
          Object.entries(RATINGS).map(([k, t]) => choices([`${t} (5 is best)`, EXAMPLES[k] && examplesLink(k, t)], b.ratings, k, [1, 2, 3, 4, 5].map(n => [n, n]), change)),
          field('What worked', b, 'worked', { type: 'textarea', onchange: change }), h('p', null),
          field('What didn’t', b, 'didnt', { type: 'textarea', onchange: change }), h('p', null),
          field('Change next time', b, 'next', { type: 'textarea', onchange: change })),
        tips,
        h('section', { className: 'panel' }, h('h3', null, 'Photos'), photos,
          h('label', null, 'Add photos', h('input', { type: 'file', accept: 'image/*', multiple: true, onchange: attempt(async e => {
            const input = e.target;
            try { for (const f of [...input.files]) { say('Adding photo…', true); b.photos.push((await api('POST', `bakes/${b.id}/photos`, await shrink(f), true)).id); drawPhotos(); } say('Photos added.'); } finally { input.value = ''; }
          }) })))))));
  drawResult();

  return [
    h('div', { className: 'top' }, h('div', null, h('a', { href: '#/bakes' }, 'All bakes'), title, saved),
      h('div', { className: 'row' }, shareButton('bakes', b.id), h('button', { className: 'danger', onclick: attempt(async () => {
        if (!confirm('Delete this bake and its photos?')) return;
        clearTimeout(timer); timer = null; await api('DELETE', `bakes/${b.id}`); state.bakes = state.bakes.filter(x => x !== b); location.hash = '#/bakes';
      }) }, 'Delete bake'))),
    h('section', { className: 'panel' }, h('div', { className: 'fields wide' },
      field('Bake name', b, 'name', { type: 'text', placeholder: r.name || 'Untitled recipe', hint: recipeName(b) ? `Recipe: ${recipeName(b)}. Leave blank to use its name.` : null, onchange: () => { title.textContent = bakeName(b); change(); } }),
      dateField = field('Bake date', b, 'date', { type: 'date', required: true, onchange: v => { if (!v) b.date = localInput(Date.now()).slice(0, 10); change(); } }))),
    schedule,
    h('p', { className: 'muted' }, 'The next step’s section opens by itself, and The verdict opens once you log the bake. Select any section, or its point on the timeline, to open it. To fit the bake to your day, select a point and choose Plan for this time. Under Used, anything left blank counts as planned.'), usedError,
    stages,
  ];
}

// --- Flours -----------------------------------------------------------------
function floursView() {
  return [
    h('div', { className: 'top' }, h('div', null, h('h1', null, 'Flours'), h('p', { className: 'muted' }, 'Add the flours you use. They appear in every flour menu, grouped by brand.')),
      h('button', { className: 'primary', onclick: () => { location.hash = '#/flours/new'; } }, 'Add a flour')),
    ...flourBrands().map(([title, flours]) => h('section', { className: 'panel brand-panel' },
      h('div', { className: 'brand-head' }, h('h2', null, title),
        h('a', { href: `#/flours/new/${encodeURIComponent(title === 'No brand' ? '' : title)}`, 'aria-label': `Add a flour to ${title}` }, 'Add flour')),
      h('ul', { className: 'mine' }, flours.map(f => h('li', null,
        h('span', null, h('strong', null, f.name), h('small', null, ` ${flourNames[f.type]}, ${f.range ? `${f.range.join('–')}` : num(f.protein)}% protein${f.mine ? '' : f.basis === 'miller' ? '' : ' (check your bag)'}`)),
        f.mine ? h('a', { className: 'button', href: `#/flours/${f.id}`, 'aria-label': `Edit ${fullName(f)}` }, 'Edit') : h('small', null, 'Built in')))))),
  ];
}

function flourView(id, brand = '') {
  const found = state.flours.find(f => f.id === id);
  if (!found && id !== 'new') return [h('h1', null, 'Flour not found'), h('p', null, h('a', { href: '#/flours' }, 'All flours'))];
  const f = { id: uid(), brand, name: '', type: 'bread', protein: null, ...clone(found ?? {}) };
  const by = { v: f.label ? 'label' : 'percent' }, label = f.label ?? { protein: null, serving: 30 };
  const amounts = h('div', { className: 'fields wide' }), worked = h('p', { className: 'muted' });
  const showWorked = () => {
    const p = labelProtein(label.protein, label.serving);
    worked.textContent = by.v === 'percent' ? 'From the bag or the miller’s website.'
      : p ? `That’s ${num(p.pct)}% protein${p.rounded ? `, or anywhere from ${num(p.low)} to ${num(p.high)}% because labels round to the nearest gram` : ''}.`
        : label.protein > 0 && label.serving > 0 ? 'Protein has to be less than the serving size. Check the label.' : 'Enter both numbers from the nutrition label.';
  };
  const draw = () => {
    amounts.replaceChildren(...(by.v === 'percent' ? [field('Protein', f, 'protein', { unit: '%', min: 0 })]
      : [field('Protein per serving', label, 'protein', { unit: 'g', min: 0, onchange: showWorked }), field('Serving size', label, 'serving', { unit: 'g', min: 0, onchange: showWorked, hint: 'Use 100 if the label is per 100 g' })]));
    showWorked();
  };
  draw();
  const save = attempt(async e => {
    e.preventDefault();
    f.brand = f.brand.trim(); f.name = f.name.trim();
    if (!f.name) return say('Enter the flour’s name.');
    // Match an existing brand's spelling, so "king arthur" joins King Arthur.
    f.brand = flourBrands().find(([t]) => t.toLowerCase() === f.brand.toLowerCase())?.[0] ?? f.brand;
    if ([...BRANDS, ...state.flours].some(x => x.id !== f.id && fullName(x).toLowerCase() === fullName(f).toLowerCase())) return say(`${fullName(f)} is already in your list. Give this one a different name.`);
    const p = by.v === 'label' ? labelProtein(label.protein, label.serving) : null;
    if (by.v === 'label' && !p) return say('Enter the protein and serving size from the nutrition label.');
    const protein = p ? +p.pct.toFixed(1) : f.protein;
    if (!(protein > 0 && protein <= 25)) return say(p ? `That works out to ${num(protein)}% protein, which is too high for flour. Check the label.` : 'Enter the protein %, up to 25. If the bag only shows grams, switch to Nutrition facts.');
    const done = { id: f.id, brand: f.brand, name: f.name, type: f.type, protein, ...(p && { label }) };
    await api('PUT', `flours/${f.id}`, done); upsert(state.flours, done); location.hash = '#/flours'; say(`${fullName(done)} saved.`);
  });
  return [
    h('div', { className: 'top' }, h('div', null, h('a', { href: '#/flours' }, 'All flours'), h('h1', null, found ? fullName(found) : 'New flour')),
      found && h('button', { className: 'danger', onclick: attempt(async () => {
        if (!confirm(`Delete ${fullName(found)}? Recipes and starters that use it keep their copy.`)) return;
        await api('DELETE', `flours/${id}`); state.flours = state.flours.filter(x => x.id !== id); location.hash = '#/flours';
      }) }, 'Delete flour')),
    h('form', { className: 'narrow', onsubmit: save },
      h('section', { className: 'panel' }, h('div', { className: 'fields wide' },
        field('Brand', f, 'brand', { type: 'text', list: 'brand-names', autocomplete: 'off', placeholder: 'e.g. Wheat Montana', hint: 'Pick one or type a new one' }),
        field('Flour name', f, 'name', { type: 'text', placeholder: 'e.g. Bronze Chief' }),
        select('Kind of flour', f, 'type', flourNames, () => {}, 'Sets how much whole grain it counts as')),
        h('datalist', { id: 'brand-names' }, flourBrands().filter(([t]) => t !== 'No brand').map(([t]) => h('option', { value: t })))),
      h('section', { className: 'panel' }, choices('Enter protein as', by, 'v', [['percent', 'Percentage'], ['label', 'Nutrition facts']], draw), amounts, h('p', null), worked),
      found && h('p', { className: 'muted' }, 'Changes apply the next time you pick this flour. Recipes keep the protein they were made with.'),
      h('div', { className: 'row' }, h('button', { className: 'primary' }, 'Save flour'), h('a', { className: 'button', href: '#/flours' }, 'Cancel'))),
  ];
}

// --- Starters ---------------------------------------------------------------
const KEPT = { counter: 'On the counter', fridge: 'In the fridge', proofer: 'In a proofer', dried: 'Dried or frozen as a backup', other: 'Somewhere else' };
/** Whole years and months between two dates, or days when under a month. */
function age(since, until = localInput(Date.now()).slice(0, 10)) {
  const [y, m, d] = since.split('-').map(Number), [y2, m2, d2] = until.split('-').map(Number);
  const months = (y2 - y) * 12 + m2 - m - (d2 < d ? 1 : 0), n = (v, w) => `${v} ${w}${v === 1 ? '' : 's'}`;
  if (months < 1) return n(Math.max(0, Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y, m - 1, d)) / 864e5)), 'day');
  return [Math.floor(months / 12) && n(Math.floor(months / 12), 'year'), months % 12 && n(months % 12, 'month')].filter(Boolean).join(', ');
}
function ago(t) {
  const hrs = (Date.now() - new Date(t)) / 36e5;
  return hrs < 1 ? 'less than an hour ago' : hrs < 48 ? `${Math.floor(hrs)} ${Math.floor(hrs) === 1 ? 'hour' : 'hours'} ago` : `${Math.floor(hrs / 24)} days ago`;
}
const feedDue = s => s.remindHours > 0 && s.lastFed ? Date.parse(s.lastFed) + s.remindHours * 36e5 : null;
const dueText = t => `${t <= Date.now() ? 'Feeding was due' : 'Next feeding'} ${new Date(t).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`;
const saveStarter = async s => { await api('PUT', `starters/${s.id}`, s); upsert(state.starters, s); };

function startersView() {
  const list = [...state.starters].sort((a, b) => a.name.localeCompare(b.name));
  return [
    h('div', { className: 'top' }, h('h1', null, 'Starters'), h('button', { className: 'primary', onclick: () => { location.hash = '#/starters/new'; } }, 'Add a starter')),
    list.length ? h('ul', { className: 'list' }, list.map(s => {
      const own = state.bakes.filter(b => b.recipe.starterId === s.id), bakes = own.length, skipped = own.filter(b => b.skipTiming).length;
      return h('li', null,
        h('div', { className: 'starter' }, h('a', { className: 'name', href: `#/starters/${s.id}` }, s.name),
          s.since && h('div', { className: 'age' }, `Continuously fed for ${age(s.since)}`),
          h('div', { className: 'muted' }, [s.keptNote ? `${KEPT[s.kept]} (${s.keptNote})` : KEPT[s.kept], `fed ${s.flours.map(f => `${s.flours.length > 1 ? `${num(f.pct)}% ` : ''}${flourName(f)}`).join(', ')}`, s.often].filter(Boolean).join(' · ')),
          h('div', { className: 'muted' }, `${s.lastFed ? `Last fed ${ago(s.lastFed)}, ${clock(s.lastFed)}` : 'No feeding logged'} · ${bakes} ${bakes === 1 ? 'bake' : 'bakes'}${skipped ? `, ${skipped} left out of its timing` : ''}`),
          feedDue(s) && h('div', { className: feedDue(s) <= Date.now() ? 'overdue' : 'muted' }, dueText(feedDue(s))),
          s.containerG > 0 && h('div', { className: 'muted' }, `Empty container: ${num(s.containerG)} g`),
          s.notes && h('p', { className: 'starter-notes' }, s.notes)),
        h('div', { className: 'row' }, h('button', { onclick: attempt(async () => { await saveStarter({ ...s, lastFed: new Date().toISOString() }); render(); say(`${s.name} fed.`); }) }, 'Fed now'),
          h('a', { className: 'button', href: `#/starters/${s.id}/calendar`, 'aria-label': `Add ${s.name} feedings to your calendar` }, 'Add to calendar'),
          h('a', { className: 'button', href: `#/starters/${s.id}`, 'aria-label': `Edit ${s.name}` }, 'Edit')));
    })) : h('p', { className: 'panel' }, 'No starters yet. Add yours to track its age, how you keep it and what you feed it. You can then pick it in a recipe.'),
  ];
}

function starterView(id) {
  const found = state.starters.find(x => x.id === id);
  if (!found && id !== 'new') return [h('h1', null, 'Starter not found'), h('p', null, h('a', { href: '#/starters' }, 'All starters'))];
  const s = found ? clone(found) : { id: uid(), name: '', since: '', kept: 'counter', keptNote: '', often: '', flours: [{ type: 'bread', pct: 100, protein: FLOURS.bread.protein }], lastFed: null, containerG: null, remindHours: null, notes: '' };
  const days = !(s.remindHours > 0) || s.remindHours % 24 === 0, remind = { n: s.remindHours > 0 ? s.remindHours / (days ? 24 : 1) : null, unit: days ? 'days' : 'hours' };
  const fed = { v: s.lastFed ? localInput(s.lastFed) : '' }, rows = h('div'), old = h('p', { className: 'muted' });
  const showAge = () => { old.textContent = s.since && s.since <= localInput(Date.now()).slice(0, 10) ? `Continuously fed for ${age(s.since)}.` : 'A rough date is fine. If it was a gift, use the date the original was started, if you know it.'; };
  const draw = () => rows.replaceChildren(...s.flours.map((f, i) => h('div', { className: 'line mix' },
    flourSelect('Flour', { key: f.brand ?? f.type, name: f.name }, p => { delete f.name; delete f.brand; Object.assign(f, p); draw(); }),
    field('Share', f, 'pct', { unit: '%', min: 0 }),
    h('button', { type: 'button', 'aria-label': `Remove ${flourName(f)}`, disabled: s.flours.length === 1, onclick: () => { s.flours.splice(i, 1); draw(); } }, '×'))));
  draw(); showAge(); refreshMenus = draw;
  const save = attempt(async e => {
    e.preventDefault();
    s.name = s.name.trim();
    if (!s.name) return say('Give your starter a name first.');
    if (s.since && s.since > localInput(Date.now()).slice(0, 10)) return say('The date it was started can’t be in the future.');
    const total = s.flours.reduce((t, f) => t + (f.pct || 0), 0);
    if (Math.abs(total - 100) > 0.5) return say(`The feeding flours add up to ${num(total)}%. They need to total 100%.`);
    s.lastFed = fed.v ? new Date(fed.v).toISOString() : null;
    if (s.containerG != null && !(s.containerG >= 0)) return say('The container weight can’t be negative.');
    if (remind.n != null && !(remind.n > 0)) return say('Enter how often you feed it, or leave it blank.');
    s.remindHours = remind.n == null ? null : remind.n * (remind.unit === 'days' ? 24 : 1);
    await saveStarter(s); location.hash = '#/starters'; say(`${s.name} saved.`);
  });
  return [
    h('div', { className: 'top' }, h('div', null, h('a', { href: '#/starters' }, 'All starters'), h('h1', null, found ? found.name : 'New starter')),
      found && h('div', { className: 'row' }, shareButton('starters', id), h('button', { className: 'danger', onclick: attempt(async () => {
        if (!confirm(`Delete ${found.name}? Bakes made with it are kept.`)) return;
        await api('DELETE', `starters/${id}`); state.starters = state.starters.filter(x => x.id !== id); location.hash = '#/starters';
      }) }, 'Delete starter'))),
    h('form', { className: 'narrow', onsubmit: save },
      h('section', { className: 'panel' }, h('div', { className: 'fields wide' },
        field('Name', s, 'name', { type: 'text', placeholder: 'e.g. Doughlene' }),
        field('Continuously fed since', s, 'since', { type: 'date', onchange: showAge })), old),
      h('section', { className: 'panel' }, h('h2', null, 'How you keep it'), h('div', { className: 'fields wide' },
        select('Stored', s, 'kept', KEPT),
        field('Storage details', s, 'keptNote', { type: 'text', placeholder: 'e.g. glass jar, loose lid, 38°F' }),
        field('How often you feed it', s, 'often', { type: 'text', placeholder: 'e.g. every Friday at 1:5:5' }),
        field('Last fed', fed, 'v', { type: 'datetime-local' }),
        field('Container weight', s, 'containerG', { unit: 'g', min: 0, hint: 'Empty. Subtract it from the scale reading to get the starter’s weight.' }))),
      h('section', { className: 'panel' }, h('h2', null, 'Feeding schedule'), h('div', { className: 'fields' },
        field('Feed every', remind, 'n', { min: 0, placeholder: 'Not set' }), select('Counted in', remind, 'unit', { days: 'Days', hours: 'Hours' })), h('p', null),
        h('p', { className: 'muted' }, 'Shows when the next feeding is due, counted from the last one. For a reminder, save, then choose Add to calendar on the Starters page.')),
      h('section', { className: 'panel' }, h('h2', null, 'Feeding flour'), rows,
        h('button', { type: 'button', onclick: () => { s.flours.push({ type: 'rye', pct: 0, protein: FLOURS.rye.protein }); draw(); } }, 'Add flour')),
      h('section', { className: 'panel' }, field('Notes', s, 'notes', { type: 'textarea', placeholder: 'Where it came from, how it smells, how quickly it rises…' })),
      h('div', { className: 'row' }, h('button', { className: 'primary' }, 'Save starter'), h('a', { className: 'button', href: '#/starters' }, 'Cancel'))),
  ];
}

// --- Community --------------------------------------------------------------
const SHARE = {
  recipes: { one: 'recipe', title: 'Recipes', seen: 'They see the saved version: its amounts, notes, oven settings, your altitude, and how fast your starter works. They can save their own copy, but can’t change yours.' },
  bakes: { one: 'bake', title: 'Bakes', seen: 'They see its photos, scores, logged times and measurements, what worked, what didn’t and what to change, plus the recipe as you made it, your altitude, and how fast your starter works. The recipe’s own notes stay private.' },
  starters: { one: 'starter', title: 'Starters', seen: 'They see its name, age, storage, feeding routine, flours, and how fast it works. Your notes, last feeding, reminders and container weight stay private.' },
};
const isShared = (kind, id) => Boolean(state.shared?.[kind]?.includes(id));
/** A button that opens the sharing choices for one saved record. */
function shareButton(kind, id) {
  const btn = h('button', { type: 'button', 'aria-haspopup': 'dialog', onclick: () => open() }), label = () => { btn.textContent = isShared(kind, id) ? 'Shared' : 'Share'; };
  const open = () => {
    const on = isShared(kind, id), { one, seen } = SHARE[kind];
    const box = h('dialog', { className: 'ask', 'aria-labelledby': 'share-title', onclose: () => box.remove() },
      h('h2', { id: 'share-title' }, on ? `This ${one} is shared` : `Share this ${one}?`),
      h('p', null, on ? 'Everyone with an account on this server can see it under Community, including changes you make later.' : 'Everyone with an account on this server will be able to see it under Community, including changes you make later. You can stop sharing at any time.'),
      h('p', { className: 'muted' }, seen, kind === 'recipes' && on ? ' Copies people have already saved stay with them.' : ''),
      h('div', { className: 'row' }, h('button', { type: 'button', className: on ? 'danger' : 'primary', onclick: attempt(async () => {
        await flushBake(); await api(on ? 'DELETE' : 'PUT', `${kind}/${id}/share`, {});
        const list = state.shared[kind]; if (on) list.splice(list.indexOf(id), 1); else list.push(id);
        box.close(); label(); say(on ? 'No longer shared.' : 'Shared with everyone here.');
      }) }, on ? 'Stop sharing' : 'Share'),
      h('button', { type: 'button', onclick: () => { box.close(); location.hash = `#/community/${kind}/${id}`; } }, 'See what they see'), h('button', { type: 'button', onclick: () => box.close() }, 'Close')));
    document.querySelector('main').append(box); box.showModal();
  };
  label(); return btn;
}
/** A page part that has to be fetched first. */
function later(get) {
  const box = h('div', null, h('p', { className: 'muted' }, 'Loading…'));
  get().then(nodes => box.replaceChildren(...[nodes].flat(Infinity).filter(Boolean)), e => box.replaceChildren(h('p', { className: 'panel' }, e.message)));
  return box;
}
const byline = x => x.by.id === state.user.id ? 'you' : x.by.name;
const flourList = (flours = []) => flours.filter(f => f.pct > 0).map(f => `${flours.length > 1 ? `${num(f.pct)}% ` : ''}${f.type ? flourName(f) : 'flour'}`).join(', ');
const speedText = (x, n) => !n ? 'not known yet' : x > 1.02 ? `${Math.round((x - 1) * 100)}% slower than average` : x < 0.98 ? `${Math.round((1 - x) * 100)}% faster than average` : 'about average';

function communityView() {
  const row = (kind, x, name, about, side) => h('li', null, h('div', { className: 'shared' }, kind === 'bakes' && x.photo && h('img', { src: `api/photos/${x.photo}`, alt: '', loading: 'lazy' }),
    h('div', null, h('a', { className: 'name', href: `#/community/${kind}/${x.id}` }, name || 'Untitled'), h('div', { className: 'muted' }, [`Shared by ${byline(x)}`, ...about].filter(Boolean).join(' · ')))), side);
  return [h('div', { className: 'top' }, h('div', null, h('h1', null, 'Community'), h('p', { className: 'muted' }, 'What people on this server have shared. To share something of yours, open it and choose Share.'))),
    later(async () => {
      const all = await api('GET', 'shared'), list = (kind, items) => h('section', null, h('h2', null, SHARE[kind].title), items.length ? h('ul', { className: 'list' }, items) : h('p', { className: 'panel muted' }, `No ${kind} shared yet.`));
      return [
        list('recipes', all.recipes.map(x => row('recipes', x, x.name, [x.hydration != null && `${num(x.hydration)}% hydration`, flourList(x.flours)]))),
        list('bakes', all.bakes.map(x => row('bakes', x, x.name?.trim() || x.recipeName, [x.date && day(x.date), PROOFING[x.proofing]], x.score && h('span', { className: 'score' }, `${num(x.score)} / 5`)))),
        list('starters', all.starters.map(x => row('starters', x, x.name, [x.since && `${age(x.since)} old`, KEPT[x.kept]]))),
      ];
    })];
}
/** Shared records come from other people, so anything might be missing. */
const sharedRecipe = r => ({ ...defaultRecipe(), ...r, flours: r.flours ?? [], mixins: r.mixins ?? [], weights: r.weights ?? {}, levain: r.levain ?? {}, advanced: r.advanced ?? {}, oven: r.oven ?? { vessel: 'covered' } });
const noPace = { bulk: 1, levain: 1, bulkN: 0, levainN: 0 };

function sharedView(kind, id) {
  if (!SHARE[kind]) return [h('h1', null, 'Page not found')];
  return [h('a', { href: '#/community' }, 'Community'), later(async () => {
    const x = await api('GET', `${kind}/${id}/shared`), own = x.by.id === state.user.id, name = x.name?.trim() || x.recipe?.name || 'Untitled';
    const stop = attempt(async () => { if (!confirm(`Stop sharing “${name}” for everyone? ${x.by.name} keeps it.`)) return; await api('DELETE', `${kind}/${id}/share`); location.hash = '#/community'; });
    const actions = h('div', { className: 'row' }, kind !== 'starters' && !own && h('button', { className: 'primary', onclick: () => copyDialog(kind, x, name) }, kind === 'bakes' ? 'Save its recipe' : 'Save a copy'),
      own && h('a', { className: 'button', href: kind === 'recipes' ? '#/recipes' : `#/${kind}/${id}` }, `Your ${kind}`.replace('Your bakes', 'Open your bake').replace('Your starters', 'Open your starter')), !own && state.user.admin && x.sharedAt && h('button', { className: 'danger', onclick: stop }, 'Stop sharing'));
    let body;
    try { body = { recipes: sharedRecipePage, bakes: sharedBakePage, starters: sharedStarterPage }[kind](x); } catch { body = h('p', { className: 'panel' }, `This ${SHARE[kind].one} is incomplete, so it can’t be shown.`); actions.querySelector('.primary')?.remove(); }
    return [h('div', { className: 'top' }, h('div', null, h('h1', null, name), h('p', { className: 'muted' }, x.sharedAt ? `Shared by ${byline(x)}` : 'A preview. Only you can see this until you share it.')), actions), body];
  })];
}
const sharedStarterLine = x => x.starter && h('p', null, 'Starter: ', h('a', { href: `#/community/starters/${x.starter.id}` }, x.starter.name || 'Untitled'));
function sharedRecipePage(x) {
  const r = sharedRecipe(x), whose = x.by.id === state.user.id ? 'your' : `${x.by.name}’s`;
  return [h('section', { className: 'panel' }, x.from?.name && h('p', { className: 'muted' }, `Based on ${x.from.name}${x.from.by ? ` by ${x.from.by}` : ''}`), x.notes && h('p', { className: 'starter-notes' }, x.notes), sharedStarterLine(x),
    h('p', { className: 'muted' }, `Weights, times and oven settings are for ${whose} starter and kitchen, at ${height(r.altitudeFt ?? 0)}.${x.by.id === state.user.id ? '' : ' Save a copy to fit it to yours.'}`)), resultPanels(r, null, { pace: x.pace ?? noPace, whose })];
}
function sharedBakePage(x) {
  const b = { ...x, recipe: sharedRecipe(x.recipe ?? {}), actual: x.actual ?? {}, times: x.times ?? {}, ratings: x.ratings ?? {} }, whose = x.by.id === state.user.id ? 'your' : `${x.by.name}’s`;
  const tl = bakeTimeline(b, x.predicted?.cal ?? undefined), logged = tl?.steps.filter(s => s.logged) ?? [], row = (n, v) => v != null && v !== '' && h('tr', null, h('td', null, n), h('td', null, v)), a = b.actual;
  const measured = [row('Room temperature', a.roomTempF != null ? temp(a.roomTempF) : null), row('Dough temperature', a.doughTempF != null ? temp(a.doughTempF) : null), row('Rise at end of bulk', a.risePct != null ? `${num(a.risePct)}%` : null), row('Oven setting', a.ovenF != null ? ovenTemp(a.ovenF) : null), row('Total bake time', a.bakeMin != null ? `${num(a.bakeMin)} min` : null), row('Inside the loaf', a.internalF != null ? temp(a.internalF) : null)].filter(Boolean);
  return [
    x.photos?.length > 0 && h('div', { className: 'photos' }, x.photos.map((p, i) => h('a', { href: `api/photos/${p}`, target: '_blank' }, h('img', { src: `api/photos/${p}`, alt: `Photo ${i + 1}`, loading: 'lazy' })))),
    h('div', { className: 'split' }, h('section', { className: 'panel' }, h('h2', null, 'How it turned out'), h('p', null, h('span', { className: 'score' }, scoreText(b)), x.date ? ` · ${day(x.date)}` : ''),
      h('table', null, h('tbody', null, row('Proofing', PROOFING[b.proofing]), ...Object.entries(RATINGS).map(([k, t]) => row(t, b.ratings[k] && `${b.ratings[k]} / 5`)).filter(Boolean))),
      [['What worked', b.worked], ['What didn’t', b.didnt], ['Change next time', b.next]].map(([t, v]) => v?.trim() && [h('h3', null, t), h('p', { className: 'starter-notes' }, v)])),
    h('section', { className: 'panel' }, h('h2', null, 'Times and measurements'), logged.length || measured.length ? h('table', null, h('tbody', null, logged.map(s => row(s.key === 'mix' ? mixTitle(tl.plan) : SHORT[s.key], dated(s.time))), measured)) : h('p', { className: 'muted' }, 'None were logged.'), h('p'), sharedStarterLine(x),
      x.recipe?.id && h('p', null, 'Recipe: ', h('a', { href: `#/community/recipes/${x.recipe.id}` }, x.recipe.name || 'Untitled')))),
    h('h2', null, 'What went in'), resultPanels(asMade(b), null, { pace: x.predicted?.cal ?? noPace, whose }),
  ];
}
function sharedStarterPage(x) {
  const p = x.pace ?? noPace, mine = state.starters.map(s => [s.name, learn(state.bakes, s.id)]), line = (name, k) => h('tr', null, h('td', null, name), h('td', null, speedText(k.levain, k.levainN)), h('td', null, speedText(k.bulk, k.bulkN)));
  return [h('section', { className: 'panel' }, x.since && h('p', { className: 'age' }, `Continuously fed for ${age(x.since)}`), x.kept && h('p', null, `Kept: ${KEPT[x.kept].toLowerCase()}${x.keptNote ? ` (${x.keptNote})` : ''}`), x.flours?.length > 0 && h('p', null, `Fed: ${flourList(x.flours)}`), x.often && h('p', null, `How often: ${x.often}`)),
    h('section', { className: 'panel' }, h('h2', null, 'How fast it works'), h('table', null, h('thead', null, h('tr', null, h('th', null, 'Starter'), h('th', null, 'Levain peaks'), h('th', null, 'Dough ferments'))), h('tbody', null, line(x.by.id === state.user.id ? x.name : `${x.name} (${x.by.name})`, p), x.by.id !== state.user.id && mine.map(([n, k]) => line(`${n} (yours)`, k)))),
      h('p', null), h('small', null, 'Learned from logged bakes and adjusted for temperature, amounts and altitude. Average means the published times the calculator starts from. Until a starter has its own logged bakes, this uses all of its owner’s bakes.'))];
}

/** Saving someone's recipe as your own, either keeping its timing or its amounts. */
function copyDialog(kind, x, name) {
  const b = kind === 'bakes' ? { ...x, recipe: sharedRecipe(x.recipe ?? {}), actual: x.actual ?? {} } : null, made = b && asMade(b), from = b ? recipeFromBake(b).recipe : sharedRecipe(x);
  const theirs = { pace: x.pace ?? noPace, altitudeFt: (b ?? { recipe: x }).recipe.altitudeFt, convection: made ? made.convection : x.convection };
  const v = { starterId: state.starters.length === 1 ? state.starters[0].id : '', keep: 'timing', name }, choice = h('div'), who = x.by.name;
  const clean = ({ name: n, mode, loaves, loafWeight, weightMode, bakeLoss, hydration, salt, saltAt, knead, folds, flours, mixins, weights, levain, goals, roomTempF, fermentTempF, proof, fridgeHours, riseTarget, oven, advanced, notes }) =>
    Object.fromEntries(Object.entries({ mode, loaves, loafWeight, weightMode, bakeLoss, hydration, salt, saltAt, knead, folds, flours, mixins, weights, levain, goals, roomTempF, fermentTempF, proof, fridgeHours, riseTarget, oven, advanced, notes }).filter(([, y]) => y !== undefined));
  const fit = () => adaptRecipe(from, theirs, { pace: learn(state.bakes, v.starterId || null), altitudeFt: state.settings.altitudeFt ?? 0, convection: Boolean(state.settings.convection) });
  const theirLevain = () => from.mode === 'weights' ? fromWeights(from).levain : from.levain;
  const draw = () => {
    const a = fit(); if (!a) return choice.replaceChildren(h('p', { className: 'warn' }, 'This recipe is incomplete. You can save it, then fill in what’s missing.'));
    const row = (t, k, l) => h('tr', null, h('td', null, t), h('td', null, dur(k.levainH)), h('td', null, dur(k.bulkH)), h('td', null, `${num(l.pct)}%, 1 : ${num(l.ratio)}`));
    const before = theirLevain(), unsure = !a.known.theirs ? `${who} hasn’t logged enough to know how fast their starter is, so this is a rough guess.` : !a.known.mine ? 'You haven’t logged any bakes yet, so your starter is assumed to be average. Check the timing again once you have.' : '';
    choice.replaceChildren(...[
      a.changed ? h('p', null, `Your starter works at a different speed from ${who}’s, so the same amounts would take a different time.`) : h('p', null, `With your starter, this takes about as long as it does for ${who}, so the amounts stay the same.`),
      a.changed && h('div', { className: 'scroll' }, h('table', null, h('thead', null, h('tr', null, h('th', null, ''), h('th', null, 'Levain peaks'), h('th', null, 'Bulk'), h('th', null, 'Levain, fed'))), h('tbody', null, row(`${who}’s`, a.theirs, before), row('Keep the timing', a.adapted, a.recipe.levain), row('Keep the amounts', a.sameAmounts, before)))),
      a.changed && choices('With your starter', v, 'keep', [['timing', 'Keep the timing'], ['amounts', 'Keep the amounts']]),
      a.changed && a.missed.length > 0 && h('p', { className: 'warn' }, 'Your starter can’t quite match that timing, so this is the closest it gets.'),
      a.changed && a.recipe.levain.pct > 25 && h('p', { className: 'warn' }, `Keeping the timing takes ${num(a.recipe.levain.pct)}% levain, which makes a more sour, weaker dough.`),
      unsure && h('p', { className: 'muted' }, unsure), from.mode === 'weights' && h('p', { className: 'muted' }, 'This recipe was entered as weights. Your copy uses percentages that make the same dough.'), a.oven && h('p', { className: 'muted' }, `The oven changes from ${ovenTemp(a.oven.from)} to ${ovenTemp(a.oven.to)} for your altitude.`)].filter(Boolean));
  };
  draw();
  const box = h('dialog', { className: 'ask wide', 'aria-labelledby': 'copy-title', onclose: () => box.remove() }, h('form', { onsubmit: attempt(async e => {
    e.preventDefault(); if (!v.name.trim()) return say('Give the recipe a name first.');
    const a = fit(), r = clean(a ? a.recipe : from), keep = a?.changed && v.keep === 'amounts';
    if (keep) { r.levain = { ...a.recipe.levain, ...theirLevain() }; r.goals = null; } // goal times would change the amounts again
    const copy = await saveRecipe({ ...defaultRecipe(), ...r, id: uid(), name: v.name.trim(), starterId: v.starterId || null, from: { by: who, name } });
    box.close(); openDraft(copy); say(`${copy.name} saved to your recipes.`);
  }) }, h('h2', { id: 'copy-title' }, 'Save your own copy'), h('div', { className: 'fields wide' }, field('Name', v, 'name', { type: 'text', required: true }),
    state.starters.length > 0 && select('Your starter', v, 'starterId', { '': 'Not chosen', ...Object.fromEntries(state.starters.map(s => [s.id, s.name])) }, draw)), h('p'), choice,
    h('div', { className: 'row' }, h('button', { className: 'primary' }, 'Save copy'), h('button', { type: 'button', onclick: () => box.close() }, 'Cancel'))));
  document.querySelector('main').append(box); box.showModal();
}

// --- What works -------------------------------------------------------------
const factorText = f => f.value == null ? '–' : f.unit === 'temp' ? temp(f.value) : f.unit === 'h' ? dur(f.value) : num(f.value) + f.unit;

function insightsView() {
  const rated = bakesByDate().filter(b => score(b)), good = rated.filter(b => score(b) >= 4), rest = rated.filter(b => score(b) < 4);
  const avg = (list, i) => { const all = list.map(b => factorValues(b)[i]), v = all.map(f => f.value).filter(x => x != null); return v.length ? { ...all[0], value: v.reduce((a, x) => a + x, 0) / v.length } : { value: null }; };
  const enough = good.length >= 2 && rest.length >= 2;
  const k = cal(), pct = x => x > 1.02 ? `${Math.round((x - 1) * 100)}% slower than` : x < 0.98 ? `${Math.round((1 - x) * 100)}% faster than` : 'in line with';
  const notes = (title, key) => { const n = bakesByDate().filter(b => b[key]?.trim()); return h('section', { className: 'panel' }, h('h2', null, title), n.length ? h('ul', { className: 'notes' }, n.map(b => h('li', null, b[key].trim(), ' ', h('a', { href: `#/bakes/${b.id}` }, `${bakeName(b)}, ${day(b.date)}`)))) : h('p', { className: 'muted' }, 'Nothing noted yet.')); };

  let compare = null;
  const all = bakesByDate();
  if (all.length >= 2) {
    const pick = { a: all[0].id, b: all[1].id }, opts = Object.fromEntries(all.map(b => [b.id, `${day(b.date)}: ${bakeName(b)} (${scoreText(b)})`]));
    const table = h('div', { className: 'scroll' });
    const draw = () => {
      const [x, y] = [pick.a, pick.b].map(i => state.bakes.find(b => b.id === i)), fx = factorValues(x), fy = factorValues(y);
      const flour = b => asMade(b).flours.filter(f => f.pct).map(f => `${num(f.pct)}% ${flourName(f)}`).join(', ');
      const rows = [...fx.map((f, i) => [f.label, factorText(f), factorText(fy[i])]), ['Flour', flour(x), flour(y)], ['Fridge', FRIDGE[x.recipe.proof], FRIDGE[y.recipe.proof]], ['Starter', x.starter?.name ?? '–', y.starter?.name ?? '–'], ['Levain peaked before mixing', ...[x, y].map(b => PEAKED[b.levainPeak ?? (b.times?.peaked ? 'yes' : '')] ?? '–')], ['Kneading', KNEAD[x.recipe.knead] ?? '–', KNEAD[y.recipe.knead] ?? '–'], ['Proofing', PROOFING[x.proofing] ?? '–', PROOFING[y.proofing] ?? '–'],
        ...Object.entries(RATINGS).map(([key, t]) => [t, String(x.ratings[key] ?? '–'), String(y.ratings[key] ?? '–')])];
      table.replaceChildren(h('table', null, h('thead', null, h('tr', null, h('th', null, 'Differences are shaded'), h('th', null, 'First'), h('th', null, 'Second'))),
        h('tbody', null, rows.map(([n, p, q]) => h('tr', { className: p !== q ? 'diff' : '' }, h('td', null, n), h('td', null, p), h('td', null, q))))));
    };
    draw();
    compare = h('section', { className: 'panel' }, h('h2', null, 'Compare two bakes'), h('div', { className: 'fields wide' }, select('First', pick, 'a', opts, draw), select('Second', pick, 'b', opts, draw)), h('p', null), table);
  }
  return [
    h('div', { className: 'top' }, h('h1', null, 'What works')),
    h('section', { className: 'panel' }, h('h2', null, 'Your best bakes against the rest'),
      enough ? [h('div', { className: 'scroll' }, h('table', null,
        h('thead', null, h('tr', null, h('th', null, 'Average'), h('th', null, `Rated 4 or higher (${good.length})`), h('th', null, `Below 4 (${rest.length})`))),
        h('tbody', null, factorValues(good[0]).map((f, i) => h('tr', null, h('td', null, f.label), h('td', null, factorText(avg(good, i))), h('td', null, factorText(avg(rest, i)))))))),
      h('p', null), h('p', { className: 'muted' }, 'These are patterns, not proof. If you change one thing at a time, you’ll know what made the difference.')]
        : h('p', { className: 'muted' }, `This needs at least two bakes rated 4 or higher and two rated below 4. You have ${good.length} and ${rest.length}.`)),
    h('section', { className: 'panel' }, h('h2', null, 'Your starter’s speed'),
      k.bulkN || k.levainN ? [k.bulkN > 0 && h('p', null, `Bulk runs ${pct(k.bulk)} the published timings, from ${k.bulkN} logged ${k.bulkN === 1 ? 'bake' : 'bakes'}.`), k.levainN > 0 && h('p', null, `Levain peaks ${pct(k.levain)} the published timings, from ${k.levainN} logged ${k.levainN === 1 ? 'bake' : 'bakes'}.`),
        state.starters.map(s => { const o = learn(state.bakes.filter(b => b.recipe.starterId === s.id)); return o.bulkN > 0 && h('p', null, `With ${s.name}, bulk runs ${pct(o.bulk)} the published timings, from ${o.bulkN} logged ${o.bulkN === 1 ? 'bake' : 'bakes'}.`); }),
        h('p', { className: 'muted' }, 'The calculator already applies this. It uses your 10 latest bakes and moves cautiously until you have several.')]
        : h('p', { className: 'muted' }, 'Log bulk times, dough temperature and rise in a bake to see this.')),
    compare, h('div', { className: 'split' }, notes('What worked', 'worked'), notes('What didn’t', 'didnt')),
  ];
}

// --- Backup and settings ----------------------------------------------------
function feedingCalendarView(id) {
  const s = state.starters.find(x => x.id === id);
  if (!s) return [h('h1', null, 'Starter not found'), h('p', null, h('a', { href: '#/starters' }, 'All starters'))];
  const hours = s.remindHours > 0 ? s.remindHours : s.kept === 'fridge' ? 168 : 24, due = feedDue(s), tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate() + 1); tomorrow.setHours(9, 0, 0, 0);
  const f = { n: hours % 24 ? hours : hours / 24, unit: hours % 24 ? 'hours' : 'days', start: localInput(due > Date.now() ? due : tomorrow) }, links = h('div');
  const draw = () => {
    const every = f.n * (f.unit === 'days' ? 24 : 1), wrong = scheduleError(every, f.start);
    links.replaceChildren(...(wrong ? [h('p', { className: 'error' }, wrong)] : [
      h('a', { className: 'button primary', href: `api/starters/${s.id}/calendar.ics?${new URLSearchParams({ hours: every, start: f.start })}` }, 'Add to calendar'),
      h('p', null), h('p', { className: 'muted' }, `Repeats ${every < 24 ? `${24 / every} times a day, as ${24 / every} daily events` : every === 24 ? 'every day' : `every ${every / 24} days`}, with no end date.`)]));
  };
  draw();
  return [
    h('div', { className: 'top' }, h('div', null, h('a', { href: '#/starters' }, 'All starters'), h('h1', null, `Feeding reminder for ${s.name}`))),
    h('div', { className: 'narrow' }, h('section', { className: 'panel' }, h('div', { className: 'fields wide' },
      field('Repeat every', f, 'n', { min: 1, onchange: draw }), select('Counted in', f, 'unit', { days: 'Days', hours: 'Hours' }, draw), field('Starting', f, 'start', { type: 'datetime-local', onchange: draw })), h('p', null), links),
      h('details', null, h('summary', null, 'Using Google Calendar?'),
        h('p', null, 'On an iPhone, add your Google account to the Apple Calendar app in Settings. Then choose your Google calendar when you add the event, and it appears in Google too.'),
        h('p', null, 'On a computer, choose Add to calendar to download the file. In Google Calendar, open Settings, then Import & export, and import it.')),
      h('p', { className: 'muted' }, 'The event stays on this schedule even if you feed early or late. To change or stop it, edit or delete it in your calendar.')),
  ];
}

// --- Accounts ---------------------------------------------------------------
async function signInView() {
  document.querySelector('nav').hidden = true;
  const { setup } = await api('GET', 'session'), f = { name: '', username: '', password: '', code: '' }, step = h('div');
  const go = attempt(async e => {
    e.preventDefault();
    const { needCode } = await api('POST', setup ? 'setup' : 'login', setup ? f : { username: f.username, password: f.password, code: f.code });
    if (needCode) { f.code = ''; step.replaceChildren(h('p', null), codeField(f, 'From your authenticator app, or one of your recovery codes')); return step.querySelector('input').focus(); }
    say(''); await load(); render(); main.focus({ preventScroll: true });
  });
  main.replaceChildren(h('form', { className: 'sign-in', onsubmit: go }, h('section', { className: 'panel' },
    h('h1', null, setup ? 'Welcome' : 'Sign in'),
    setup && h('p', { className: 'muted' }, 'Create the first account. It’s the administrator, and can add accounts for other people.'),
    setup && field('Setup code', f, 'code', { type: 'text', autocomplete: 'off', autocapitalize: 'none', spellcheck: false, required: true, hint: 'It’s in the app’s log. On Unraid, click the container’s icon and choose Logs.' }),
    setup && field('Your name', f, 'name', { type: 'text', autocomplete: 'name', required: true }),
    field('Username', f, 'username', { type: 'text', autocomplete: 'username', autocapitalize: 'none', spellcheck: false, required: true }),
    field('Password', f, 'password', { type: 'password', autocomplete: setup ? 'new-password' : 'current-password', required: true, hint: setup ? 'At least 12 characters' : null }), step,
    h('button', { className: 'primary' }, setup ? 'Create account' : 'Sign in'),
    !setup && h('p', { className: 'muted' }, 'Forgot your password? Ask whoever runs this server to reset it.'))));
}

function accountView() {
  const me = state.user, pw = { current: '', next: '' }, add = { name: '', username: '', password: '' };
  const people = attempt(async () => { await load(); render(); });
  const change = attempt(async e => {
    e.preventDefault(); await api('PUT', 'password', pw); e.target.reset(); Object.assign(pw, { current: '', next: '' }); say('Password changed. Your other devices are signed out.');
  });
  const password = (label, obj, key, kind) => field(label, obj, key, { type: 'password', autocomplete: kind, required: true });
  return [
    h('div', { className: 'top' }, h('div', null, h('h1', null, 'Account'), h('p', { className: 'muted' }, `Signed in as ${me.name} (${me.username})${me.admin ? ', administrator' : ''}`)),
      h('button', { onclick: attempt(async () => { await api('POST', 'logout'); location.hash = ''; location.reload(); }) }, 'Sign out')),
    h('form', { className: 'panel', onsubmit: change }, h('h2', null, 'Change your password'),
      h('div', { className: 'fields wide' }, password('Current password', pw, 'current', 'current-password'), password('New password', pw, 'next', 'new-password')),
      h('p', null), h('button', null, 'Change password')),
    me.admin && twoStepPanel(me),
    me.admin && me.twoStep && h('section', { className: 'panel' }, h('h2', null, 'People'), h('p', { className: 'muted' }, 'Everyone has their own recipes, bakes, starters and flours, and can’t see anyone else’s. Your backups include everyone’s data.'),
      h('ul', { className: 'mine' }, state.users.map(u => h('li', null, h('span', null, h('strong', null, u.name), h('small', null, ` ${u.username}${u.admin ? `, administrator${u.twoStep ? '' : ', two-step sign-in not set up'}` : ''}`)),
        u.id !== me.id && [
          h('button', { 'aria-label': `Reset password for ${u.name}`, onclick: attempt(async () => { const next = prompt(`New password for ${u.name}, at least ${u.admin ? 12 : 8} characters:`); if (next == null) return; await asAdmin(() => api('PUT', `users/${u.id}`, { password: next })); say(`Password changed for ${u.name}.`); }) }, 'Reset password'),
          h('button', { 'aria-label': `${u.admin ? 'Remove administrator from' : 'Make administrator:'} ${u.name}`, onclick: attempt(async () => { if (!u.admin && !confirm(`Make ${u.name} an administrator? They’ll be able to add, change and delete accounts, and download everyone’s data.`)) return; await asAdmin(() => api('PUT', `users/${u.id}`, { admin: !u.admin })); await people(); }) }, u.admin ? 'Remove admin' : 'Make admin'),
          h('button', { className: 'danger', 'aria-label': `Delete ${u.name}`, onclick: attempt(async () => { if (!confirm(`Delete ${u.name}’s account and everything they’ve saved?`)) return; await asAdmin(() => api('DELETE', `users/${u.id}`)); await people(); say(`${u.name} deleted.`); }) }, 'Delete')]))),
      h('form', { onsubmit: attempt(async e => { e.preventDefault(); const { user } = await asAdmin(() => api('POST', 'users', add)); await people(); say(`${user.name} added. Give them their username and password.`); }) }, h('h3', null, 'Add someone'),
        h('div', { className: 'fields wide' }, field('Name', add, 'name', { type: 'text', autocomplete: 'off', required: true }), field('Username', add, 'username', { type: 'text', autocomplete: 'off', autocapitalize: 'none', required: true }),
          field('Starting password', add, 'password', { type: 'text', autocomplete: 'off', required: true, hint: 'At least 8 characters. They can change it here later.' })),
        h('p', null), h('button', { className: 'primary' }, 'Add person'))),
  ];
}

/** Turning on two-step sign-in: password, then the key and a first code, then the recovery codes. */
function twoStepPanel(me) {
  const box = h('div'), pw = { password: '' }, f = { code: '' };
  const first = () => box.replaceChildren(h('form', { onsubmit: attempt(async e => { e.preventDefault(); const key = await asAdmin(() => api('POST', 'twostep/start', pw)); pw.password = ''; second(key); }) },
    h('div', { className: 'fields wide' }, field('Your password', pw, 'password', { type: 'password', autocomplete: 'current-password', required: true })), h('p'), h('button', { className: me.twoStep ? '' : 'primary' }, me.twoStep ? 'Set up again' : 'Set up two-step sign-in')));
  const second = key => {
    box.replaceChildren(h('ol', { className: 'setup-steps' },
      h('li', null, 'Scan this with an authenticator app or password manager, such as Google Authenticator, 1Password or Apple Passwords.', h('img', { className: 'qr', src: key.qr, alt: 'QR code for your authenticator app', width: 200, height: 200 }),
        h('p', null, h('a', { href: key.uri }, 'Open in an app on this device')), h('p', { className: 'muted' }, 'Or type in this key: ', h('code', null, key.secret.match(/.{4}/g).join(' ')))),
      h('li', null, 'Enter the 6-digit code it shows.', h('form', { onsubmit: attempt(async e => { e.preventDefault(); third((await api('POST', 'twostep/confirm', f)).codes); }) }, codeField(f, null), h('p'), h('button', { className: 'primary' }, 'Turn on')))));
    box.querySelector('form input').focus();
  };
  const third = codes => box.replaceChildren(h('h3', { tabIndex: -1 }, 'Save your recovery codes'), h('p', null, 'Each one works once in place of a code, if you lose your phone. Keep them somewhere safe. They won’t be shown again.'),
    h('ul', { className: 'codes' }, codes.map(c => h('li', null, h('code', null, c)))), h('button', { className: 'primary', onclick: attempt(async () => { await load(); render(); say('Two-step sign-in is on.'); }) }, 'I’ve saved them'));
  first();
  return h('section', { className: 'panel' }, h('h2', null, 'Two-step sign-in'),
    h('p', { className: me.twoStep ? 'muted' : 'warn' }, me.twoStep ? 'On. You need a code to sign in, and again to manage people or download the server backup if it’s been more than 15 minutes.' : 'Set this up to add or manage people, or to download the server backup. Then someone who learns your password still can’t get in.'),
    me.twoStep ? h('details', null, h('summary', null, 'New phone, or need new recovery codes?'), h('p', null, 'This replaces your current key and recovery codes.'), box) : box);
}

// --- Feedback ---------------------------------------------------------------
const feedbackDraft = { kind: 'problem', text: '' }; // kept while you look around the app
const FEEDBACK = { problem: 'Something’s wrong', idea: 'An idea', other: 'Something else' };
function feedbackView() {
  return [h('div', { className: 'top' }, h('div', null, h('h1', null, 'Feedback'), h('p', { className: 'muted' }, 'Tell us what’s confusing, broken or missing. Small things help too.'))), later(async () => {
    const list = h('div'), { on, repo } = await listFeedback(list), site = `https://github.com/${repo}/issues`;
    const go = attempt(async e => {
      e.preventDefault();
      if (!on) { const title = feedbackDraft.text.trim().split('\n')[0].slice(0, 80); open(`${site}/new?${new URLSearchParams({ title, body: feedbackDraft.text })}`, '_blank', 'noopener'); return; }
      const send = form.querySelector('.primary'); send.disabled = true;
      try { const { posted } = await api('POST', 'feedback', feedbackDraft); feedbackDraft.text = ''; form.querySelector('textarea').value = ''; await listFeedback(list); say(posted ? 'Thank you. Your feedback was posted.' : 'Thank you. Your feedback is saved, and will be posted when GitHub can be reached.'); } finally { send.disabled = false; }
    });
    const form = h('form', { className: 'panel', onsubmit: go }, choices('What’s it about?', feedbackDraft, 'kind', Object.entries(FEEDBACK)), h('p'),
      field('Your feedback', feedbackDraft, 'text', { type: 'textarea', rows: 6, required: true, minLength: 5, maxLength: on ? 5000 : 2000, placeholder: 'What were you doing, and what did you expect to happen?' }),
      h('p', { className: 'muted' }, on ? ['This is posted publicly on ', h('a', { href: site, target: '_blank', rel: 'noopener' }, 'GitHub'), ', where anyone can read it. Your name isn’t included, but this server’s administrators can see who sent it. Please leave out anything private.'] : 'This opens GitHub in a new tab to finish posting. You need a GitHub account, and anyone can read what you post.'),
      h('button', { className: 'primary' }, on ? 'Send feedback' : 'Continue on GitHub'));
    return [form, list];
  })];
}
async function listFeedback(list) {
  const data = await api('GET', 'feedback'), { items, error } = data;
  list.replaceChildren(...[error && h('p', { className: 'warn' }, `Some feedback is waiting to be posted. ${error}`), items.length > 0 && h('section', null, h('h2', null, state.user.admin ? 'Sent from this server' : 'What you’ve sent'), h('ul', { className: 'list' }, items.map(x => h('li', null, h('div', null, h('p', { className: 'starter-notes' }, x.text),
    h('div', { className: 'muted' }, [FEEDBACK[x.kind], x.by, new Date(x.created).toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric' })].filter(Boolean).join(' · '))), x.url ? h('a', { href: x.url, target: '_blank', rel: 'noopener' }, `Issue #${x.number}`) : h('span', { className: 'muted' }, x.number ? `Issue #${x.number}` : 'Waiting to post')))))].filter(Boolean));
  return data;
}

function backupView() {
  const s = state.backup, when = t => t ? new Date(t).toLocaleString() : 'Never';
  const unit = { unit: state.settings.unit ?? 'F' };
  const file = h('input', { type: 'file', accept: '.zip,application/zip', 'aria-label': 'Backup zip' });
  return [
    h('div', { className: 'top' }, h('h1', null, 'Backup and settings')),
    s && h('section', { className: 'panel' }, h('h2', null, 'Automatic backups'), h('p', { className: 'muted' }, 'These cover everyone on this server.'),
      h('table', null, h('tbody', null,
        h('tr', null, h('td', null, 'Daily, to a folder'), h('td', null, `Last: ${when(s.folderAt)}`)),
        h('tr', null, h('td', null, s.emailOn ? `Every ${s.emailDays} days, to ${s.emailTo}` : 'By email'), h('td', null, s.emailOn ? `Last: ${when(s.emailAt)}` : 'Not set up')))),
      h('p', null), s.folderError && h('p', { className: 'error' }, `Folder backup failed: ${s.folderError}`), s.emailError && h('p', { className: 'error' }, `Email backup failed: ${s.emailError}`),
      h('p', { className: 'muted' }, `Folder: ${s.folder}. Backups run only when something has changed, and the 30 newest are kept. The README explains how to use iCloud Drive or email.`),
      h('div', { className: 'row' },
        h('button', { className: 'primary', onclick: attempt(async e => { e.target.disabled = true; say('Backing up…', true); try { state.backup = await api('POST', 'backup/run'); } finally { e.target.disabled = false; } render(); say(state.backup.folderError || state.backup.emailError ? 'The backup had a problem. See the details above.' : 'Backup finished.'); }) }, 'Back up now'),
        h('button', { onclick: attempt(async () => { await asAdmin(() => api('POST', 'twostep/check', {})); location.href = 'api/backup/full'; }) }, 'Download server backup'))),
    h('section', { className: 'panel' }, h('h2', null, 'Your data'), h('p', null, 'Download your own recipes, bakes, starters, flours and photos. You can restore the file below, here or on another server.'),
      h('a', { className: 'button', href: 'api/backup', download: '' }, 'Download zip')),
    h('section', { className: 'panel' }, h('h2', null, 'Restore from a zip'), h('p', null, 'This replaces all of your recipes, bakes, starters, flours and photos. Nobody else’s data changes. Use a zip from Your data above; the server saves a copy of what’s here now first.'),
      h('div', { className: 'row' }, file, h('button', { onclick: attempt(async () => {
        if (!file.files[0]) return say('Choose a backup zip first.');
        if (!confirm('Replace everything with this backup?')) return;
        say('Restoring…', true); await api('POST', 'restore', file.files[0], true); await load(); render(); say('Backup restored.');
      }) }, 'Restore'))),
    h('section', { className: 'panel' }, h('h2', null, 'Units'), choices('Temperature', unit, 'unit', [['F', '°F'], ['C', '°C']], attempt(async () => { await api('PUT', 'settings', unit); Object.assign(state.settings, unit); say('Units updated.'); }))),
    h('section', { className: 'panel' }, h('h2', null, 'Where the predictions come from'),
      h('p', null, 'Temperature response follows the sourdough yeast growth model in ', h('a', { href: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC106434' }, 'Gänzle et al. 1998'), '. Bulk timing is fitted to ', h('a', { href: 'https://thesourdoughjourney.com/wp-content/uploads/2023/01/Bulk-Fermentation-Timetables-V1.0.pdf' }, 'The Sourdough Journey’s timetables'), ' with a 5% average error. Rise targets come from its ', h('a', { href: 'https://thesourdoughjourney.com/wp-content/uploads/2024/08/TSJ-Dough-Temping-Guide.pdf' }, 'dough temping guide'), '. Levain peaks are matched to ', h('a', { href: 'https://www.kingarthurbaking.com/blog/2025/03/13/sourdough-feeding-ratios' }, 'King Arthur’s feeding trials'), '.'),
      h('p', null, 'Brand protein figures were looked up in December 2026. King Arthur, Central Milling and Bob’s Red Mill figures, and Caputo Manitoba Oro, come from the millers. The rest come from ', h('a', { href: 'https://www.americastestkitchen.com/cookscountry/taste_tests/13-flour' }, 'America’s Test Kitchen'), ', retailers and baker-compiled lists. Millers change their flours, so check your bag.'),
      h('p', null, 'Boiling point and gas expansion at altitude are standard physics. The oven increase and convection reduction come from King Arthur’s ', h('a', { href: 'https://www.kingarthurbaking.com/recipe/high-altitude-baking.html' }, 'high-altitude'), ' and ', h('a', { href: 'https://www.kingarthurbaking.com/blog/2025/03/19/convection-oven-baking' }, 'convection'), ' guides, checked against ', h('a', { href: 'https://www.theperfectloaf.com/how-to-bake-sourdough-bread-at-high-altitude/' }, 'The Perfect Loaf'), '. Bake time is an estimate.'),
      h('p', null, 'Autolyse time, comfortable hydration, room-temperature proof time, how fast dough cools in the fridge, and the small adjustments for salt, whole grain and hydration are bakers’ rules of thumb, not measurements.')),
  ];
}

// --- Routing ----------------------------------------------------------------
function render() {
  const [, page = '', id, extra] = location.hash.split('/');
  refreshMenus = deselect = () => {};
  const views = { '': calculatorView, recipes: recipesView, bakes: () => id ? bakeView(id) : bakesView(), starters: () => extra === 'calendar' ? feedingCalendarView(id) : id ? starterView(id) : startersView(), flours: () => id ? flourView(id, decodeURIComponent(extra ?? '')) : floursView(), community: () => id ? sharedView(id, extra) : communityView(), insights: insightsView, feedback: feedbackView, backup: backupView, account: accountView };
  main.replaceChildren(...(views[page] ?? calculatorView)().filter(Boolean));
  for (const a of document.querySelectorAll('nav a')) { if (a.hash.split('/')[1] === page) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); }
}
let visit = 0;
addEventListener('hashchange', async () => {
  if (!state.user) return;
  const mine = ++visit;
  // Fetch before showing a page, so changes made on another device are there. Unsaved edits are sent first.
  try { await flushBake(); await flushSettings(); await load(); } catch (e) { say(e.message, true); }
  if (mine !== visit || !state.user) return;
  refreshBake = () => {}; render(); scrollTo(0, 0); main.focus({ preventScroll: true });
});
addEventListener('visibilitychange', async () => {
  if (!state.user) return;
  if (document.hidden) return flushBake().catch(() => {});
  refreshBake();
  const [, page = '', id] = location.hash.split('/');
  if (page === 'bakes' && id) return; // being edited
  const now = visit;
  try { await flushSettings(); await load(); } catch { return; }
  if (now !== visit) return;
  if (page && !id && !['backup', 'account', 'feedback'].includes(page)) render(); else if (!main.contains(document.activeElement) || document.activeElement === main) refreshMenus();
});

api('GET', 'session').then(({ user }) => user ? load().then(render) : signInView()).catch(e => main.replaceChildren(h('h1', null, 'Couldn’t load your data'), h('p', null, e.message), h('button', { onclick: () => location.reload() }, 'Try again')));
