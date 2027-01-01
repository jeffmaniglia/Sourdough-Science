import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { zipSync, unzipSync } from 'fflate';
import { createApp } from '../server.js';

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sourdough-'));
const cookieOf = r => r.headers.get('set-cookie')?.split(';')[0];
const PW = 'a-long-password';
/** Starts a server with one administrator signed in. setup: false leaves it untouched. */
async function start(t, env = {}, { setup = true, dir = tempDir() } = {}) {
  const app = createApp({ DATA_DIR: path.join(dir, 'data'), BACKUP_DIR: path.join(dir, 'backups'), ...env });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  t.after(async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const as = cookie => (m, p, body, headers) => fetch(base + '/api/' + p, { method: m, body: body && !Buffer.isBuffer(body) ? JSON.stringify(body) : body, headers: { ...(cookie && { cookie }), ...headers } });
  const anyone = as(), signIn = async (username, password = PW) => as(cookieOf(await anyone('POST', 'login', { username, password })));
  const call = setup ? as(cookieOf(await anyone('POST', 'setup', { name: 'Ada', username: 'ada', password: PW }))) : anyone;
  const addPerson = async username => { const r = await call('POST', 'users', { name: username, username, password: PW }); return { id: (await r.json()).user.id, call: await signIn(username) }; };
  return { dir, base, app, call, anyone, as, signIn, addPerson };
}
const id = () => crypto.randomUUID();
const jpeg = Buffer.from([0xff, 0xd8, 1, 2, 3]);

test('save, back up, lose, restore', async t => {
  const { call, dir } = await start(t);
  const r = id(), b = id();
  await call('PUT', `recipes/${r}`, { name: 'Country' });
  await call('PUT', `bakes/${b}`, { date: '2026-01-01' });
  const photo = (await (await call('POST', `bakes/${b}/photos`, jpeg)).json()).id;
  const zip = Buffer.from(await (await call('GET', 'backup')).arrayBuffer());
  await call('DELETE', `bakes/${b}`); await call('DELETE', `recipes/${r}`);
  assert.equal((await call('GET', `photos/${photo}`)).status, 404);
  assert.equal((await call('POST', 'restore', zip)).status, 200);
  const s = await (await call('GET', 'state')).json();
  assert.equal(s.recipes[0].name, 'Country');
  assert.deepEqual(s.bakes[0].photos, [photo]);
  assert.deepEqual(Buffer.from(await (await call('GET', `photos/${photo}`)).arrayBuffer()), jpeg);
  assert.ok(fs.readdirSync(path.join(dir, 'backups')).some(f => f.startsWith('before-restore')));
});

test('starters are saved, backed up and restored, and older backups still restore', async t => {
  const { call, dir } = await start(t), s = id(), state = async () => (await call('GET', 'state')).json();
  await call('PUT', `starters/${s}`, { name: 'Doughlene', since: '2020-05-01' });
  const zip = Buffer.from(await (await call('GET', 'backup')).arrayBuffer());
  await call('DELETE', `starters/${s}`); assert.equal((await state()).starters.length, 0);
  assert.equal((await call('POST', 'restore', zip)).status, 200); assert.equal((await state()).starters[0].name, 'Doughlene');
  // a backup from before starters existed
  const file = path.join(dir, 'old.db'); fs.writeFileSync(file, unzipSync(zip)['sourdough.db']);
  const old = new Database(file); old.exec('DROP TABLE starters; DROP TABLE flours'); old.prepare('INSERT INTO recipes(id, data) VALUES(?, ?)').run(id(), '{"name":"Old"}'); old.close();
  assert.equal((await call('POST', 'restore', Buffer.from(zipSync({ 'sourdough.db': fs.readFileSync(file) })))).status, 200);
  assert.equal((await state()).recipes[0].name, 'Old');
});

test('flours are saved one by one, and move out of settings', async t => {
  const { call, dir } = await start(t), a = id(), b = id(), state = async () => (await call('GET', 'state')).json();
  await call('PUT', `flours/${a}`, { brand: 'Hill', name: 'One' }); await call('PUT', `flours/${b}`, { brand: 'Hill', name: 'Two' });
  await call('PUT', 'settings', { altitudeFt: 5000 }); assert.equal((await state()).flours.length, 2);
  await call('DELETE', `flours/${a}`); assert.deepEqual((await state()).flours.map(f => f.name), ['Two']);
  // a backup from when flours lived in settings
  const zip = Buffer.from(await (await call('GET', 'backup')).arrayBuffer()), file = path.join(dir, 'old.db'); fs.writeFileSync(file, unzipSync(zip)['sourdough.db']);
  const old = new Database(file); old.exec('DROP TABLE flours'); old.prepare("UPDATE settings SET data = ? WHERE key = 'app'").run(JSON.stringify({ unit: 'C', flours: [{ id: a, name: 'Old Mill Strong', type: 'strong', protein: 13 }] })); old.close();
  assert.equal((await call('POST', 'restore', Buffer.from(zipSync({ 'sourdough.db': fs.readFileSync(file) })))).status, 200);
  const s = await state(); assert.deepEqual(s.flours, [{ brand: '', name: 'Old Mill Strong', type: 'strong', protein: 13, id: a }]); assert.deepEqual(s.settings, { unit: 'C' });
});

test('saving one setting keeps the others', async t => {
  const { call } = await start(t);
  await call('PUT', 'settings', { flours: [{ id: 'x' }] }); await call('PUT', 'settings', { unit: 'C' });
  assert.deepEqual((await (await call('GET', 'state')).json()).settings, { flours: [{ id: 'x' }], unit: 'C' });
});

test('a bad restore changes nothing', async t => {
  const { call } = await start(t);
  await call('PUT', `recipes/${id()}`, { name: 'Keep' });
  assert.equal((await call('POST', 'restore', Buffer.from('junk'))).status, 400);
  assert.equal((await (await call('GET', 'state')).json()).recipes.length, 1);
});

test('scheduled backup runs only when something changed', async t => {
  const { call, app, dir } = await start(t);
  const count = () => fs.existsSync(path.join(dir, 'backups')) ? fs.readdirSync(path.join(dir, 'backups')).length : 0;
  await app.runBackup(false); assert.equal(count(), 0);
  await call('PUT', `recipes/${id()}`, { name: 'x' });
  await app.runBackup(false); assert.equal(count(), 1);
  await app.runBackup(false); assert.equal(count(), 1);
});

async function mailbox(t) {
  let mail = '';
  const smtp = net.createServer(s => {
    let data = false; s.write('220 test\r\n'); s.on('error', () => {});
    s.on('data', d => {
      const x = d.toString();
      if (data) { mail += x; if (mail.endsWith('\r\n.\r\n')) { data = false; s.write('250 ok\r\n'); } return; }
      if (/^DATA/i.test(x)) { data = true; s.write('354 go\r\n'); } else if (/^QUIT/i.test(x)) s.end('221 bye\r\n'); else s.write('250 ok\r\n');
    });
  });
  await new Promise(r => smtp.listen(0, '127.0.0.1', r)); t.after(() => smtp.close());
  return { read: () => mail, smtp, env: { SMTP_HOST: '127.0.0.1', SMTP_PORT: smtp.address().port, SMTP_ALLOW_INSECURE: 'true', SMTP_FROM: 'a@example.com' } };
}

test('email backup sends a zip attachment', async t => {
  const box = await mailbox(t), { call } = await start(t, { ...box.env, BACKUP_EMAIL_TO: 'b@example.com' });
  const s = await (await call('POST', 'backup/run')).json();
  assert.equal(s.emailError, null); assert.ok(s.emailAt);
  assert.match(box.read(), /filename=sourdough-.*\.zip/);
});

test('a starter gives a repeating calendar event', async t => {
  const { call } = await start(t), s = id(), get = async q => { const r = await call('GET', `starters/${s}/calendar.ics?${q}`); return { status: r.status, type: r.headers.get('content-type'), text: await r.text() }; };
  assert.equal((await get('hours=24&start=2026-03-07T09:00')).status, 404);
  await call('PUT', `starters/${s}`, { name: 'Dough; lene, "é"\nEND:VEVENT', often: 'Fridays at 1:5:5, with the whole wheat and rye blend from the mill down the road', containerG: 412 });
  const week = await get('hours=168&start=2026-12-31T21:50'), lines = week.text.split('\r\n'), flat = week.text.replace(/\r\n /g, '');
  assert.match(week.type, /text\/calendar/);
  assert.match(flat, /DTSTART:20261231T215000\r\nDTEND:20261231T220500\r\nRRULE:FREQ=DAILY;INTERVAL=7\r\n/);
  assert.ok(flat.includes('SUMMARY:Feed Dough\\; lene\\, "é"\\nEND:VEVENT\r\n')); assert.match(flat, /Empty container: 412 g/);
  assert.equal(lines.filter(l => l === 'BEGIN:VEVENT').length, 1); assert.equal(lines.filter(l => l === 'END:VEVENT').length, 1); assert.ok(lines.every(l => Buffer.byteLength(l) <= 75));
  const twice = (await get('hours=12&start=2026-03-07T20:00')).text;
  assert.deepEqual(twice.match(/DTSTART:\S+/g), ['DTSTART:20260307T200000', 'DTSTART:20260308T080000']); assert.equal(twice.match(/INTERVAL=1\r/g).length, 2); assert.equal(new Set(twice.match(/UID:\S+/g)).size, 2);
  for (const q of ['hours=36&start=2026-03-07T09:00', 'hours=0&start=2026-03-07T09:00', 'hours=24&start=x', 'hours=24&start=2026-13-40T09:00', 'hours=24']) assert.equal((await get(q)).status, 400);
});

test('nothing is readable without signing in', async t => {
  const { anyone, base, call } = await start(t), r = id();
  await call('PUT', `recipes/${r}`, { name: 'Secret' });
  for (const [m, p] of [['GET', 'state'], ['GET', 'backup'], ['GET', 'backup/full'], ['POST', 'restore'], ['GET', `photos/${id()}`], ['PUT', `recipes/${r}`], ['DELETE', `recipes/${r}`], ['PUT', 'settings'], ['POST', 'users'], ['PUT', 'password'], ['POST', 'backup/run']]) assert.equal((await anyone(m, p, m === 'GET' ? undefined : {})).status, 401, p);
  assert.equal((await anyone('GET', 'state', undefined, { cookie: 'sourdough=guess' })).status, 401);
  assert.equal((await anyone('GET', 'health')).status, 200);
  assert.equal((await anyone('POST', 'setup', { name: 'Eve', username: 'eve', password: PW })).status, 403);
  assert.equal((await call('PUT', 'settings', {}, { Origin: 'http://evil.example' })).status, 403);
  assert.equal((await call('PUT', 'settings', {}, { Origin: 'https://bread.example', 'X-Forwarded-Host': 'bread.example' })).status, 200);
  for (const f of ['/..%2fserver.js', '/..%2fdata%2fsourdough.db', '/accounts.js']) assert.equal((await fetch(base + f)).status, 404);
});

test('people can only see and change their own records', async t => {
  const { call, addPerson } = await start(t), bo = await addPerson('bo'), ids = Object.fromEntries(['recipes', 'bakes', 'starters', 'flours'].map(k => [k, id()]));
  for (const [k, x] of Object.entries(ids)) await call('PUT', `${k}/${x}`, { name: 'Mine', lastFed: null });
  await call('PUT', 'settings', { unit: 'C' });
  const photo = (await (await call('POST', `bakes/${ids.bakes}/photos`, jpeg)).json()).id, state = async c => (await c('GET', 'state')).json();
  const theirs = await state(bo.call);
  for (const k of Object.keys(ids)) assert.deepEqual(theirs[k], []);
  assert.deepEqual([theirs.settings, theirs.users, theirs.backup, theirs.user.admin], [{}, null, null, false]);
  assert.equal((await bo.call('GET', `photos/${photo}`)).status, 404); assert.equal((await bo.call('POST', `bakes/${ids.bakes}/photos`, jpeg)).status, 404);
  assert.equal((await bo.call('GET', `starters/${ids.starters}/calendar.ics?hours=24&start=2026-01-01T09:00`)).status, 404);
  for (const [k, x] of Object.entries(ids)) { assert.equal((await bo.call('PUT', `${k}/${x}`, { name: 'Hacked' })).status, 404); await bo.call('DELETE', `${k}/${x}`); }
  await bo.call('DELETE', `photos/${photo}`); await bo.call('PUT', 'settings', { unit: 'F' });
  const mine = await state(call);
  for (const k of Object.keys(ids)) assert.equal(mine[k][0].name, 'Mine'); assert.deepEqual(mine.bakes[0].photos, [photo]); assert.equal(mine.settings.unit, 'C');
  for (const [m, p] of [['POST', 'users'], ['PUT', `users/${bo.id}`], ['DELETE', `users/${mine.user.id}`], ['GET', 'backup/full'], ['POST', 'backup/run']]) assert.equal((await bo.call(m, p, m === 'GET' ? undefined : { admin: true })).status, 403, p);
});

test('a personal download holds only that person, and restoring it touches nobody else', async t => {
  const { call, addPerson, dir } = await start(t), bo = await addPerson('bo'), r = id(), b = id(), state = async c => (await c('GET', 'state')).json();
  await call('PUT', `recipes/${r}`, { name: 'Ada loaf' }); await call('PUT', `bakes/${b}`, { recipe: { id: r } }); await call('POST', `bakes/${b}/photos`, jpeg); await call('PUT', 'settings', { unit: 'C' });
  await bo.call('PUT', `recipes/${id()}`, { name: 'Bo private loaf' });
  const zip = Buffer.from(await (await call('GET', 'backup')).arrayBuffer()), raw = Buffer.from(unzipSync(zip)['sourdough.db']);
  for (const word of ['Bo private loaf', 'scrypt', 'sessions']) assert.ok(!raw.includes(word), word);
  // Bo loads Ada's file: gets copies, and Ada keeps hers
  assert.equal((await bo.call('POST', 'restore', zip)).status, 200);
  const his = await state(bo.call), hers = await state(call);
  assert.deepEqual(his.recipes.map(x => x.name), ['Ada loaf']); assert.notEqual(his.recipes[0].id, r); assert.equal(his.bakes[0].recipe.id, his.recipes[0].id); assert.equal(his.bakes[0].photos.length, 1); assert.equal(his.settings.unit, 'C');
  assert.equal(hers.recipes[0].id, r); assert.equal(hers.bakes[0].photos.length, 1);
  const full = Buffer.from(await (await call('GET', 'backup/full')).arrayBuffer());
  assert.equal((await bo.call('POST', 'restore', full)).status, 400); assert.equal((await state(bo.call)).recipes.length, 1);
  // putting a whole-server backup in place of the database brings everyone back
  const again = tempDir(); fs.mkdirSync(path.join(again, 'data')); fs.writeFileSync(path.join(again, 'data', 'sourdough.db'), unzipSync(full)['sourdough.db']);
  const second = await start(t, {}, { setup: false, dir: again }); assert.equal((await state(await second.signIn('bo'))).recipes[0].name, 'Ada loaf');
});

test('records from before accounts go to the first administrator', async t => {
  const dir = tempDir(), r = id(), f = id(), p = id(), b = id(); fs.mkdirSync(path.join(dir, 'data'));
  const old = new Database(path.join(dir, 'data', 'sourdough.db'));
  old.exec('CREATE TABLE recipes(id TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE bakes(id TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE photos(id TEXT PRIMARY KEY, bake_id TEXT NOT NULL, bytes BLOB NOT NULL); CREATE TABLE settings(key TEXT PRIMARY KEY, data TEXT NOT NULL)');
  old.prepare('INSERT INTO recipes VALUES(?, ?)').run(r, '{"name":"Old loaf"}'); old.prepare('INSERT INTO bakes VALUES(?, ?)').run(b, '{"date":"2026-01-01"}'); old.prepare('INSERT INTO photos VALUES(?, ?, ?)').run(p, b, jpeg);
  old.prepare("INSERT INTO settings VALUES('app', ?)").run(JSON.stringify({ unit: 'C', flours: [{ id: f, name: 'Mill', type: 'bread', protein: 12 }] })); old.close();
  const { anyone, signIn, as } = await start(t, {}, { setup: false, dir });
  assert.deepEqual(await (await anyone('GET', 'session')).json(), { user: null, setup: true });
  for (const bad of [{ name: 'A', username: 'a b', password: PW }, { name: 'A', username: 'ada', password: 'short' }, { username: 'ada', password: PW }]) assert.equal((await anyone('POST', 'setup', bad)).status, 400);
  const made = await anyone('POST', 'setup', { name: 'Ada', username: 'Ada', password: PW }), call = as(cookieOf(made));
  const s = await (await call('GET', 'state')).json(); assert.deepEqual([s.recipes[0].name, s.bakes[0].photos, s.flours[0].name, s.settings, s.user.admin], ['Old loaf', [p], 'Mill', { unit: 'C' }, true]);
  await call('POST', 'users', { name: 'Bo', username: 'bo', password: PW });
  assert.equal((await (await (await signIn('bo'))('GET', 'state')).json()).recipes.length, 0);
});

test('accounts: sign in, passwords, administrators and deleting', async t => {
  const { call, anyone, signIn, addPerson } = await start(t), bo = await addPerson('bo'), me = (await (await call('GET', 'state')).json()).user.id, ok = async c => (await c('GET', 'state')).status === 200;
  const login = await anyone('POST', 'login', { username: 'ADA', password: PW }, { 'X-Forwarded-Proto': 'https' });
  assert.match(login.headers.get('set-cookie'), /HttpOnly; SameSite=Lax.*Secure/);
  assert.equal((await call('POST', 'users', { name: 'x', username: 'BO', password: PW })).status, 409);
  const phone = await signIn('bo');
  assert.equal((await bo.call('PUT', 'password', { current: 'wrong', next: 'another-password' })).status, 400); assert.equal((await bo.call('PUT', 'password', { next: 'another-password' })).status, 400);
  const changed = await bo.call('PUT', 'password', { current: PW, next: 'another-password' }); assert.ok(cookieOf(changed)); assert.ok(!await ok(phone)); assert.ok(!await ok(bo.call));
  const back = await signIn('bo', 'another-password'); assert.ok(await ok(back)); await back('POST', 'logout'); assert.ok(!await ok(back));
  await call('PUT', `users/${bo.id}`, { password: PW }); assert.ok(await ok(await signIn('bo')));
  assert.equal((await call('PUT', `users/${me}`, { admin: false })).status, 400); assert.equal((await call('DELETE', `users/${me}`)).status, 400);
  const his = await signIn('bo'); await his('PUT', `recipes/${id()}`, { name: 'x' });
  assert.equal((await call('DELETE', `users/${bo.id}`)).status, 200); assert.ok(!await ok(his));
});

test('guessing passwords is slowed down', async t => {
  const { anyone } = await start(t), guess = password => anyone('POST', 'login', { username: 'ada', password });
  const codes = (await Promise.all(Array.from({ length: 12 }, (_, i) => guess('wrong-' + i)))).map(r => r.status);
  assert.equal(codes.filter(c => c === 401).length, 10); assert.equal(codes.filter(c => c === 429).length, 2);
  assert.equal((await guess(PW)).status, 429);
});

test('photo space is limited', async t => {
  const { call } = await start(t, { PHOTO_LIMIT_MB: '0.00001' }), b = id(); await call('PUT', `bakes/${b}`, {});
  assert.deepEqual([(await call('POST', `bakes/${b}/photos`, jpeg)).status, (await call('POST', `bakes/${b}/photos`, jpeg)).status, (await call('POST', `bakes/${b}/photos`, jpeg)).status], [200, 200, 413]);
});

const RECIPE = { name: 'Country', hydration: 75, salt: 2, loaves: 1, loafWeight: 900, weightMode: 'dough', flours: [{ type: 'bread', pct: 100, protein: 12.7, secret: 'PRIVATE' }], mixins: [], levain: { pct: 20, hydration: 100, ratio: 2, flour: 'bread' }, roomTempF: 74, proof: 'cold', advanced: {}, oven: { hereF: 475, vessel: 'covered' } };
const json = async r => (await r).json(), status = async r => (await r).status;
/** Ada shares nothing yet; every private field says PRIVATE. */
async function kitchenOf(call) {
  const r = id(), b = id(), s = id();
  await call('PUT', 'settings', { altitudeFt: 5000, unit: 'C', other: 'PRIVATE' });
  await call('PUT', `starters/${s}`, { name: 'Doughlene', since: '2020-01-01', kept: 'fridge', flours: [{ type: 'rye', pct: 100, protein: 9 }], notes: 'PRIVATE', lastFed: '2026-01-01T00:00:00Z', containerG: 123456, remindHours: 654321 });
  await call('PUT', `recipes/${r}`, { ...RECIPE, notes: 'Use cold water', from: { by: 'Cy', name: 'Base', x: 'PRIVATE' }, starterId: s, schedule: { step: 'ready', note: 'PRIVATE' }, history: [{ bakeName: 'PRIVATE' }], extra: 'PRIVATE' });
  await call('PUT', `bakes/${b}`, { name: 'Sunday', date: '2026-01-02', recipe: { ...RECIPE, id: r, starterId: s, altitudeFt: 5000, notes: 'PRIVATE', history: [{ x: 'PRIVATE' }] }, starter: { id: s, name: 'Doughlene', notes: 'PRIVATE' },
    times: { fed: '2026-01-01T08:00:00Z', mixed: '2026-01-01T20:00:00Z', bulkEnd: '2026-01-02T08:00:00Z', other: 'PRIVATE' }, levainPeak: 'yes', actual: { doughTempF: 74, risePct: 55 }, predicted: { peakH: 7, cal: { bulk: 1, levain: 1, x: 'PRIVATE' } }, ratings: { crumb: 4 }, worked: 'Long proof', pin: { step: 'PRIVATE' }, extra: 'PRIVATE' });
  return { r, b, s, photo: (await json(call('POST', `bakes/${b}/photos`, jpeg))).id };
}

test('sharing is off until asked for, and only the owner can turn it on', async t => {
  const { call, anyone, addPerson } = await start(t), bo = await addPerson('bo'), cy = await addPerson('cy'), { r, b, s, photo } = await kitchenOf(bo.call), all = { recipes: r, bakes: b, starters: s };
  assert.deepEqual(await json(cy.call('GET', 'shared')), { recipes: [], bakes: [], starters: [] });
  for (const [k, x] of Object.entries(all)) {
    for (const who of [cy.call, call]) { assert.equal(await status(who('GET', `${k}/${x}/shared`)), 404); assert.equal(await status(who('PUT', `${k}/${x}/share`, {})), 404); }
    assert.equal((await json(bo.call('GET', `${k}/${x}/shared`))).sharedAt, null); // a preview, for its owner only
    assert.equal(await status(anyone('GET', `${k}/${x}/shared`)), 401); assert.equal(await status(anyone('PUT', `${k}/${x}/share`, {})), 401);
  }
  assert.equal(await status(anyone('GET', 'shared')), 401); assert.equal(await status(cy.call('GET', `photos/${photo}`)), 404);
  assert.equal(await status(bo.call('PUT', `flours/${id()}/share`, {})), 404); assert.equal(await status(bo.call('PUT', `recipes/${id()}/share`, {})), 404);
  // Sharing one thing shares nothing else
  await bo.call('PUT', `recipes/${r}/share`, {});
  const seen = await json(cy.call('GET', 'shared')); assert.deepEqual([seen.recipes.map(x => [x.id, x.name, x.by.name]), seen.bakes, seen.starters], [[[r, 'Country', 'bo']], [], []]);
  assert.equal((await json(cy.call('GET', `recipes/${r}/shared`))).starter, null); assert.equal(await status(cy.call('GET', `bakes/${b}/shared`)), 404); assert.equal(await status(cy.call('GET', `photos/${photo}`)), 404);
  // A view isn't a way in
  assert.equal(await status(cy.call('PUT', `recipes/${r}`, { name: 'Hacked' })), 404); await cy.call('DELETE', `recipes/${r}`); assert.equal(await status(cy.call('DELETE', `recipes/${r}/share`)), 404);
  assert.deepEqual((await json(cy.call('GET', 'state'))).recipes, []); assert.deepEqual((await json(cy.call('GET', 'state'))).shared, { recipes: [], bakes: [], starters: [] });
  assert.deepEqual((await json(bo.call('GET', 'state'))).shared, { recipes: [r], bakes: [], starters: [] });
  await bo.call('PUT', `recipes/${r}`, { ...RECIPE, name: 'Country 2' }); assert.equal((await json(cy.call('GET', `recipes/${r}/shared`))).name, 'Country 2'); // always the current version
  await bo.call('PUT', `bakes/${b}/share`, {}); const p = await cy.call('GET', `photos/${photo}`); assert.equal(p.status, 200); assert.equal(p.headers.get('cache-control'), 'no-store'); assert.equal(await status(cy.call('DELETE', `photos/${photo}`)), 200); assert.equal(await status(bo.call('GET', `photos/${photo}`)), 200);
  await bo.call('DELETE', `bakes/${b}/share`); assert.equal(await status(cy.call('GET', `photos/${photo}`)), 404);
  // An administrator can stop something being shared, but not see what isn't
  assert.equal(await status(call('DELETE', `recipes/${r}/share`)), 200); assert.equal(await status(cy.call('GET', `recipes/${r}/shared`)), 404); assert.equal((await json(bo.call('GET', 'state'))).recipes[0].name, 'Country 2');
});

test('only listed details are shared', async t => {
  const { call, addPerson } = await start(t), bo = await addPerson('bo'), { r, b, s, photo } = await kitchenOf(call);
  for (const [k, x] of [['recipes', r], ['bakes', b], ['starters', s]]) await call('PUT', `${k}/${x}/share`, {});
  const got = { list: await json(bo.call('GET', 'shared')), recipe: await json(bo.call('GET', `recipes/${r}/shared`)), bake: await json(bo.call('GET', `bakes/${b}/shared`)), starter: await json(bo.call('GET', `starters/${s}/shared`)) };
  for (const [k, v] of Object.entries(got)) for (const word of ['PRIVATE', '123456', '654321', 'lastFed', 'username', 'scrypt']) assert.ok(!JSON.stringify(v).includes(word), `${k}: ${word}`);
  assert.deepEqual([got.recipe.notes, got.recipe.altitudeFt, got.recipe.oven.hereF, got.recipe.starter, got.recipe.pace.bulkN, got.recipe.pace.levainN], ['Use cold water', 5000, 475, { id: s, name: 'Doughlene' }, 1, 1]);
  assert.deepEqual([got.bake.worked, got.bake.photos, got.bake.recipe.id, got.bake.recipe.hydration, got.bake.ratings], ['Long proof', [photo], r, 75, { crumb: 4 }]);
  assert.deepEqual([got.starter.name, got.starter.kept, got.starter.pace.levainN, got.list.bakes[0].score, got.list.bakes[0].photo], ['Doughlene', 'fridge', 1, 4, photo]);
  assert.ok(got.recipe.pace.levain > 1.1); // 12 h to peak is slower than the published time
  await call('DELETE', `recipes/${r}/share`); assert.ok(!('id' in (await json(bo.call('GET', `bakes/${b}/shared`))).recipe));
  // Odd data can't break the page for everyone else
  const odd = id(); await bo.call('PUT', `bakes/${odd}`, { name: { a: 1 }, recipe: 'x', ratings: [5], times: null }); await bo.call('PUT', `bakes/${odd}/share`, {}); await bo.call('PUT', `starters/${odd}`, { flours: 'x' }); await bo.call('PUT', `starters/${odd}/share`, {});
  for (const p of ['shared', `bakes/${odd}/shared`, `starters/${odd}/shared`]) assert.equal(await status(call('GET', p)), 200, p);
});

test('sharing ends with the record, the account or a restore, and stays out of personal downloads', async t => {
  const { call, addPerson, dir } = await start(t), bo = await addPerson('bo'), { r, b, s } = await kitchenOf(bo.call), share = async () => { for (const [k, x] of [['recipes', r], ['bakes', b], ['starters', s]]) await bo.call('PUT', `${k}/${x}/share`, {}); };
  const count = async () => Object.values(await json(call('GET', 'shared'))).map(x => x.length); await share(); assert.deepEqual(await count(), [1, 1, 1]);
  const zip = Buffer.from(await (await bo.call('GET', 'backup')).arrayBuffer()), file = path.join(dir, 'mine.db'); fs.writeFileSync(file, unzipSync(zip)['sourdough.db']);
  const copy = new Database(file, { readonly: true }); assert.ok(!copy.prepare("SELECT 1 FROM sqlite_master WHERE name = 'shares'").get()); copy.close();
  assert.equal(await status(bo.call('POST', 'restore', zip)), 200); assert.deepEqual(await count(), [0, 0, 0]); assert.equal((await json(bo.call('GET', 'state'))).recipes.length, 1);
  await share(); await bo.call('DELETE', `starters/${s}`); assert.deepEqual(await count(), [1, 1, 0]); await bo.call('PUT', `starters/${s}`, { name: 'Again' }); assert.deepEqual(await count(), [1, 1, 0]);
  await bo.call('DELETE', `bakes/${b}`); assert.deepEqual(await count(), [1, 0, 0]);
  await call('DELETE', `users/${bo.id}`); assert.deepEqual(await count(), [0, 0, 0]);
});
