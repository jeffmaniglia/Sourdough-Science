// Sharing with the other people on this server. What is shared is kept in its own table, never in the record itself: records are
// saved whole, so an old browser tab or a restored backup could otherwise share something again.
// Anything sent to someone else is rebuilt here from a list of allowed fields, so a field added later stays private until it's listed.
import { FLOURS, RATINGS, score, starterPace } from './public/calc.js';

export const SHARED = ['recipes', 'bakes', 'starters'];
export class SharingError extends Error { constructor(status, message) { super(message); this.status = status; } }

const num = v => typeof v === 'number' && Number.isFinite(v) ? v : undefined;
const text = max => v => typeof v === 'string' ? v.slice(0, max) : undefined;
const short = text(200), long = text(20000), flag = v => typeof v === 'boolean' ? v : undefined;
const oneOf = (...list) => v => list.includes(v) ? v : undefined;
const time = v => typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v.slice(0, 40) : undefined;
const obj = shape => v => v && typeof v === 'object' && !Array.isArray(v) ? pick(v, shape) : undefined;
const list = shape => v => Array.isArray(v) ? v.slice(0, 50).map(obj(shape)).filter(Boolean) : [];
function pick(from, shape) {
  const out = {};
  for (const [key, check] of Object.entries(shape)) {
    const v = Object.hasOwn(from, key) ? from[key] : undefined, ok = v === null ? null : v === undefined ? undefined : check(v);
    if (ok !== undefined) out[key] = ok;
  }
  return out;
}
const flourType = oneOf(...Object.keys(FLOURS));
const FLOUR = { type: flourType, brand: short, name: short, pct: num, weight: num, protein: num }, MIXIN = { name: short, pct: num, weight: num };
const WEIGHTS = { water: num, salt: num, levain: num, seed: num, feedFlour: num, feedWater: num }, FOLDS = { count: num, everyMin: num };
const PACE = { bulk: num, levain: num, bulkN: num, levainN: num };
const RECIPE = {
  name: short, mode: oneOf('percent', 'weights'), loaves: num, loafWeight: num, weightMode: oneOf('dough', 'baked'), bakeLoss: num,
  hydration: num, salt: num, saltAt: oneOf('autolyse', 'mix'), knead: oneOf('hand', 'mixer'), folds: obj(FOLDS), flours: list(FLOUR), mixins: list(MIXIN), weights: obj(WEIGHTS),
  levain: obj({ pct: num, hydration: num, ratio: num, flour: flourType, flourBrand: short, flourName: short, flourProtein: num }), goals: obj({ levainH: num, bulkH: num }),
  roomTempF: num, fermentTempF: num, proof: oneOf('room', 'cold', 'bulk'), fridgeHours: num, riseTarget: num,
  oven: obj({ tempF: num, hereF: num, vessel: oneOf('covered', 'open') }), advanced: obj({ targetDoughTempF: num, flourTempF: num, levainTempF: num, frictionF: num }),
  altitudeFt: num, convection: flag,
};
const BAKE = {
  name: short, date: short, used: obj({ flours: list(FLOUR), mixins: list(MIXIN), weights: obj(WEIGHTS) }), folds: obj(FOLDS), levainPeak: oneOf('yes', 'early', 'unsure'),
  oven: obj({ vessel: oneOf('covered', 'open'), convection: flag }),
  actual: obj({ roomTempF: num, doughTempF: num, risePct: num, fridgeRisePct: num, humidity: num, ph: num, proofH: num, ovenF: num, bakeMin: num, internalF: num, bakedWeight: num }),
  times: obj({ fed: time, autolyse: time, peaked: time, mixed: time, knead: time, folds: time, foldsEnd: time, fridge: time, bulkEnd: time, proof: time, baked: time }),
  planStart: time, predicted: obj({ peakH: num, bulkH: num, rise: num, fridgeRise: num, cal: obj(PACE) }),
  ratings: obj(Object.fromEntries(Object.keys(RATINGS).map(k => [k, num]))), proofing: oneOf('under', 'right', 'over'), worked: long, didnt: long, next: long,
};
// Not sent: its notes, when it was last fed, reminders and the container's weight.
const STARTER = { name: short, since: short, kept: oneOf('counter', 'fridge', 'proofer', 'dried', 'other'), keptNote: short, often: short, flours: list(FLOUR) };

export function createSharing(db) {
  const need = kind => { if (!SHARED.includes(kind)) throw new SharingError(404, 'Not found.'); };
  const read = (kind, id) => { const row = db.prepare(`SELECT data, user_id FROM ${kind} WHERE id = ?`).get(id); return row && { ...JSON.parse(row.data), id, owner: row.user_id }; };
  const sharedAt = (kind, id) => typeof id === 'string' ? db.prepare(`SELECT s.created FROM shares s JOIN ${kind} x ON x.id = s.id AND x.user_id = s.user_id WHERE s.kind = ? AND s.id = ?`).get(kind, id)?.created ?? null : null;
  const photosOf = id => db.prepare('SELECT p.id FROM photos p JOIN bakes b ON b.id = p.bake_id AND b.user_id = p.user_id WHERE b.id = ? ORDER BY p.rowid').all(id).map(p => p.id);
  const person = id => ({ id, name: db.prepare('SELECT name FROM users WHERE id = ?').get(id)?.name ?? '' });
  /** How fast a starter is, learned from all its owner's bakes, shared or not. Only the speeds are sent. */
  const paceOf = (owner, starterId) => {
    const { altitudeFt, convection } = settingsOf(owner), kitchen = r => ({ ...r, altitudeFt: num(altitudeFt) ?? 0, convection: Boolean(convection) });
    try { return obj(PACE)(starterPace(db.prepare('SELECT data FROM bakes WHERE user_id = ?').all(owner).map(r => JSON.parse(r.data)), starterId, kitchen)); }
    catch { return { bulk: 1, levain: 1, bulkN: 0, levainN: 0 }; } // a bake that can't be read
  };
  const settingsOf = owner => JSON.parse(db.prepare('SELECT data FROM settings WHERE key = ?').get(owner)?.data ?? '{}');
  /** The starter's name only if it's shared as well. */
  const starterLink = (owner, id) => { const s = sharedAt('starters', id) != null && read('starters', id); return s && s.owner === owner ? { id, name: short(s.name) ?? '' } : null; };

  const views = {
    recipes(r) {
      const { altitudeFt, convection } = settingsOf(r.owner); // the kitchen its oven temperature and times are for
      return { ...pick(r, { ...RECIPE, notes: long, from: obj({ by: short, name: short }) }), altitudeFt: num(altitudeFt) ?? 0, convection: Boolean(convection), pace: paceOf(r.owner, r.starterId), starter: starterLink(r.owner, r.starterId) };
    },
    bakes(b) {
      const from = b.recipe && typeof b.recipe === 'object' ? b.recipe : {}, linked = sharedAt('recipes', from.id) != null && read('recipes', from.id)?.owner === b.owner;
      return { ...pick(b, BAKE), recipe: { ...pick(from, RECIPE), ...(linked && { id: from.id }) }, photos: photosOf(b.id), pace: paceOf(b.owner, from.starterId), starter: starterLink(b.owner, from.starterId) };
    },
    starters: s => ({ ...pick(s, STARTER), pace: paceOf(s.owner, s.id) }),
  };
  const cards = {
    recipes: r => pick(r, { name: short, hydration: num, flours: list({ type: flourType, brand: short, name: short, pct: num }) }),
    bakes: b => ({ ...pick(b, { name: short, date: short, proofing: BAKE.proofing }), recipeName: short(b.recipe?.name) ?? '', score: score(pick(b, { ratings: BAKE.ratings })), photo: photosOf(b.id)[0] ?? null }),
    starters: s => pick(s, { name: short, since: short, kept: STARTER.kept }),
  };

  return {
    /** The ids of what someone shares, by kind. */
    mine: userId => Object.fromEntries(SHARED.map(k => [k, db.prepare('SELECT id FROM shares WHERE kind = ? AND user_id = ?').all(k, userId).map(r => r.id)])),
    /** Everything shared on this server, newest first. */
    list: () => Object.fromEntries(SHARED.map(k => [k, db.prepare(`SELECT s.id, s.created FROM shares s JOIN ${k} x ON x.id = s.id AND x.user_id = s.user_id WHERE s.kind = ? ORDER BY s.created DESC, s.rowid DESC`).all(k)
      .map(s => { const x = read(k, s.id); return { ...cards[k](x), id: s.id, by: person(x.owner), sharedAt: s.created }; })])),
    /** One record as other people see it. Its owner can ask before sharing it. */
    view(kind, id, userId) {
      need(kind); const x = read(kind, id), at = sharedAt(kind, id);
      if (!x || (at == null && x.owner !== userId)) throw new SharingError(404, 'This isn’t shared any more.');
      return { ...views[kind](x), id, by: person(x.owner), sharedAt: at };
    },
    share(kind, id, userId) {
      need(kind); if (read(kind, id)?.owner !== userId) throw new SharingError(404, 'Not found.');
      db.prepare('INSERT OR IGNORE INTO shares(kind, id, user_id, created) VALUES(?, ?, ?, ?)').run(kind, id, userId, Date.now());
    },
    /** Its owner can stop sharing it, and so can an administrator. */
    unshare(kind, id, me) {
      need(kind); const row = db.prepare('SELECT user_id FROM shares WHERE kind = ? AND id = ?').get(kind, id);
      if (row && row.user_id !== me.id && !me.admin) throw new SharingError(404, 'Not found.');
      db.prepare('DELETE FROM shares WHERE kind = ? AND id = ?').run(kind, id);
    },
    forget: (kind, id, userId) => db.prepare('DELETE FROM shares WHERE kind = ? AND id = ? AND user_id = ?').run(kind, id, userId),
    forgetAll: userId => db.prepare('DELETE FROM shares WHERE user_id = ?').run(userId),
    /** A photo from a shared bake, or null. */
    photo: id => db.prepare(`SELECT p.bytes FROM photos p JOIN bakes b ON b.id = p.bake_id AND b.user_id = p.user_id JOIN shares s ON s.kind = 'bakes' AND s.id = b.id AND s.user_id = b.user_id WHERE p.id = ?`).get(id) ?? null,
  };
}
