import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import nodemailer from 'nodemailer';
import { zipSync, unzipSync } from 'fflate';
import { feedingCalendar, scheduleError } from './public/calendar.js';
import { OWNED, prepareAccounts, adoptRecords, createAccounts } from './accounts.js';
import { createSharing } from './sharing.js';
import { createFeedback } from './feedback.js';
import { newWord, plain } from './twostep.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
// Pages are read from disk on every visit, but this code only at startup. After an update the two can disagree until a restart.
const codeStamp = () => ['server.js', 'accounts.js', 'sharing.js', 'twostep.js', 'feedback.js', 'public/calendar.js', 'public/calc.js'].map(f => { try { return fs.statSync(path.join(ROOT, f)).mtimeMs; } catch { return 0; } }).join();
const STARTED_WITH = codeStamp();
const DAY = 864e5, KEEP = 30, EMAIL_LIMIT = 18 * 1024 * 1024;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS recipes(id TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS bakes(id TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS starters(id TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS flours(id TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS photos(id TEXT PRIMARY KEY, bake_id TEXT NOT NULL, bytes BLOB NOT NULL);
  CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, data TEXT NOT NULL);`;
const COLUMNS = { recipes: ['id', 'data'], bakes: ['id', 'data'], starters: ['id', 'data'], flours: ['id', 'data'], photos: ['id', 'bake_id', 'bytes'], settings: ['key', 'data'] };
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const ADDED_LATER = ['starters', 'flours']; // missing from older backups

/** Flours were first kept in one shared settings entry; give each its own row. */
function moveFlours(db) {
  const row = db.prepare("SELECT data FROM settings WHERE key = 'app'").get(), { flours, ...rest } = row ? JSON.parse(row.data) : {};
  if (!Array.isArray(flours)) return;
  const put = db.prepare('INSERT OR IGNORE INTO flours(id, data) VALUES(?, ?)');
  for (const { id, ...f } of flours) if (typeof id === 'string') put.run(id, JSON.stringify({ brand: '', ...f }));
  db.prepare("UPDATE settings SET data = ? WHERE key = 'app'").run(JSON.stringify(rest));
}

export function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^(["'])(.*)\1$/, '$2');
  }
}

// need: what the page should ask for before trying again.
class HttpError extends Error { constructor(status, message, need) { super(message); this.status = status; this.need = need; } }

export function createApp(env = process.env) {
  const dataDir = path.resolve(ROOT, env.DATA_DIR || 'data');
  const backupDir = path.resolve(ROOT, env.BACKUP_DIR || 'backups');
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new Database(path.join(dataDir, 'sourdough.db'));
  db.pragma('journal_mode = WAL');
  db.exec(SCHEMA);
  db.transaction(() => { prepareAccounts(db); moveFlours(db); adoptRecords(db); })();
  const accounts = createAccounts(db), sharing = createSharing(db), feedback = createFeedback(db, env), photoLimit = (Number(env.PHOTO_LIMIT_MB) || 2000) * 1024 * 1024;

  // Needed to create the first account, so a stranger who finds a new server can't claim it.
  const setupCode = env.SETUP_CODE?.trim() || newWord();
  function checkSetupCode(typed) {
    const right = accounts.oneTry('setup', 20), hash = v => crypto.createHash('sha256').update(plain(v)).digest();
    if (!crypto.timingSafeEqual(hash(typed), hash(setupCode))) throw new HttpError(403, 'That setup code isn’t right. It’s in the app’s log.');
    right();
  }

  // Backup bookkeeping lives beside the database, so restoring a backup doesn't rewind it.
  const statusFile = path.join(dataDir, 'backup-status.json');
  let status = {};
  try { status = JSON.parse(fs.readFileSync(statusFile, 'utf8')); } catch { /* first run */ }
  const saveStatus = patch => { Object.assign(status, patch); fs.writeFileSync(statusFile, JSON.stringify(status)); };
  const touch = () => saveStatus({ changedAt: Date.now() });

  const emailOn = Boolean(env.SMTP_HOST && env.BACKUP_EMAIL_TO);
  const emailDays = Number(env.BACKUP_EMAIL_DAYS) || 7;

  // --- Backup ---------------------------------------------------------------
  // With userId: only that person's records, and nothing about accounts. Otherwise the whole server.
  async function makeZip(withPhotos = true, userId = null) {
    const tmp = path.join(dataDir, `snapshot-${crypto.randomUUID()}.db`);
    try {
      await db.backup(tmp);
      const copy = new Database(tmp);
      copy.pragma('journal_mode = DELETE');
      if (!withPhotos) copy.exec('DELETE FROM photos');
      // Two-step keys work for anyone who has them, so they stay out of backups. Administrators set it up again after restoring a whole server.
      copy.exec('UPDATE users SET totp = NULL, totp_pending = NULL, totp_last = NULL, recovery = NULL; VACUUM');
      if (userId) {
        for (const t of OWNED) { copy.prepare(`DELETE FROM ${t} WHERE user_id IS NOT ?`).run(userId); copy.exec(`UPDATE ${t} SET user_id = NULL`); }
        copy.prepare('DELETE FROM settings WHERE key <> ?').run(userId);
        copy.exec("UPDATE settings SET key = 'app'; DROP TABLE users; DROP TABLE sessions; DROP TABLE shares; DROP TABLE feedback; VACUUM"); // VACUUM also clears what was deleted
      }
      copy.close();
      return Buffer.from(zipSync({ 'sourdough.db': fs.readFileSync(tmp) }));
    } finally { fs.rmSync(tmp, { force: true }); }
  }
  const stamp = () => new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');

  async function backupToFolder(prefix = 'sourdough') {
    const zip = await makeZip();
    fs.mkdirSync(backupDir, { recursive: true });
    const name = `${prefix}-${stamp()}.zip`, file = path.join(backupDir, name);
    fs.writeFileSync(file + '.part', zip);
    fs.renameSync(file + '.part', file);
    for (const kind of ['sourdough', 'before-restore']) {
      const old = fs.readdirSync(backupDir).filter(f => new RegExp(`^${kind}-\\d{4}(-\\d\\d){5}\\.zip$`).test(f)).sort().slice(0, -KEEP);
      for (const f of old) fs.rmSync(path.join(backupDir, f));
    }
    return name;
  }
  async function backupByEmail() {
    let zip = await makeZip(), note = 'It contains everyone’s recipes, bakes and photos.';
    if (zip.length > EMAIL_LIMIT) {
      zip = await makeZip(false);
      note = 'Photos were left out because the full backup is too large to email. The backup folder still has them.';
    }
    const port = Number(env.SMTP_PORT) || 587;
    await nodemailer.createTransport({
      host: env.SMTP_HOST, port, secure: port === 465, requireTLS: port !== 465 && env.SMTP_ALLOW_INSECURE !== 'true',
      auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS } : undefined,
    }).sendMail({
      from: env.SMTP_FROM || env.SMTP_USER, to: env.BACKUP_EMAIL_TO,
      subject: `Sourdough backup ${new Date().toISOString().slice(0, 10)}`,
      text: `Your sourdough backup is attached. ${note}\n\nIt holds the whole server. The README explains how to put it back.`,
      attachments: [{ filename: `sourdough-${stamp()}.zip`, content: zip }],
    });
  }
  let running = null;
  function runBackup(force) {
    return running ??= (async () => {
      const due = (last, every) => force || ((status.changedAt || 0) > (last || 0) && Date.now() - (last || 0) >= every);
      if (due(status.folderAt, DAY)) {
        const at = Date.now();
        try { await backupToFolder(); saveStatus({ folderAt: at, folderError: null }); }
        catch (e) { saveStatus({ folderError: e.message }); }
      }
      if (emailOn && due(status.emailAt, emailDays * DAY)) {
        const at = Date.now();
        try { await backupByEmail(); saveStatus({ emailAt: at, emailError: null }); }
        catch (e) { saveStatus({ emailError: e.message }); }
      }
    })().finally(() => { running = null; });
  }
  const backupStatus = () => ({ folderAt: status.folderAt, folderError: status.folderError, emailAt: status.emailAt, emailError: status.emailError, folder: backupDir, emailOn, emailTo: emailOn ? env.BACKUP_EMAIL_TO : null, emailDays });

  /** Replaces one person's records with those in a zip they downloaded earlier, or one from before accounts existed. */
  async function restore(zip, userId) {
    let bytes;
    try { bytes = unzipSync(zip, { filter: f => f.name === 'sourdough.db' && f.originalSize < 2 ** 31 })['sourdough.db']; } catch { /* handled below */ }
    if (!bytes) throw new HttpError(400, 'That file is not a sourdough backup zip.');
    const tmp = path.join(dataDir, `restore-${crypto.randomUUID()}.db`);
    let src, tables;
    try {
      fs.writeFileSync(tmp, bytes);
      try {
        src = new Database(tmp, { readonly: true });
        if (src.pragma('integrity_check', { simple: true }) !== 'ok') throw new Error();
        const has = src.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name);
        if (has.includes('users')) throw new HttpError(400, 'That’s a backup of the whole server, not one person’s data. The README explains how to restore it.');
        tables = Object.keys(COLUMNS).filter(t => !ADDED_LATER.includes(t) || has.includes(t));
        for (const t of tables) src.prepare(`SELECT ${COLUMNS[t]} FROM ${t} LIMIT 1`).all();
        for (const t of tables.filter(x => ['recipes', 'bakes', ...ADDED_LATER].includes(x))) for (const r of src.prepare(`SELECT id, data FROM ${t}`).iterate()) { JSON.parse(r.data); if (!UUID.test(r.id)) throw new Error(); }
      } catch (e) { throw e instanceof HttpError ? e : new HttpError(400, 'The database inside that zip is damaged or from another app. Nothing was changed.'); }
      await backupToFolder('before-restore');
      db.transaction(() => {
        for (const t of OWNED) db.prepare(`DELETE FROM ${t} WHERE user_id = ?`).run(userId);
        db.prepare('DELETE FROM settings WHERE key = ?').run(userId);
        sharing.forgetAll(userId); // what comes back may be older than what was shared, so it starts out private
        // If someone else here already has a record (a shared backup, say), this copy gets a new id everywhere it is mentioned.
        const fresh = new Map();
        for (const t of tables.filter(x => x !== 'settings')) for (const { id } of src.prepare(`SELECT id FROM ${t}`).iterate()) if (db.prepare(`SELECT 1 FROM ${t} WHERE id = ?`).get(id)) fresh.set(id, crypto.randomUUID());
        const renew = v => typeof v === 'string' && fresh.size ? v.replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, id => fresh.get(id) ?? id) : v;
        for (const t of tables) {
          const cols = COLUMNS[t], put = db.prepare(`INSERT INTO ${t}(${cols}) VALUES(${cols.map(() => '?')})`);
          const rows = src.prepare(`SELECT ${cols} FROM ${t}${t === 'settings' ? " WHERE key = 'app'" : ''}`);
          for (const row of rows.iterate()) put.run(cols.map(c => renew(row[c])));
        }
        moveFlours(db);
        adoptRecords(db, userId);
      })();
      touch();
    } finally { src?.close(); fs.rmSync(tmp, { force: true }); }
  }

  // --- HTTP -----------------------------------------------------------------
  function body(req, limit) {
    return new Promise((resolve, reject) => {
      const chunks = []; let size = 0;
      req.on('data', c => {
        size += c.length;
        if (size <= limit) chunks.push(c);
        else { chunks.length = 0; reject(new HttpError(413, 'That file is too large.')); }
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }
  async function jsonBody(req) {
    let v;
    try { v = JSON.parse((await body(req, 1024 * 1024)).toString('utf8')); } catch (e) { if (e instanceof HttpError) throw e; }
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new HttpError(400, 'Expected a JSON object.');
    return v;
  }
  const cookie = (req, { token, maxAge }) => `sourdough=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''}`;
  const tokenOf = req => /(?:^|;\s*)sourdough=([\w-]+)/.exec(req.headers.cookie || '')?.[1];

  async function handle(req, res) {
    const send = (code, value, headers = {}) => {
      const raw = Buffer.isBuffer(value);
      res.writeHead(code, { 'Content-Type': raw ? 'application/octet-stream' : 'application/json', 'Cache-Control': 'no-store', ...headers });
      res.end(raw ? value : JSON.stringify(value));
    };
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' blob: data:; frame-ancestors 'none'");

    const { pathname, searchParams } = new URL(req.url, 'http://localhost');
    const method = req.method;
    if (!['GET', 'HEAD'].includes(method) && req.headers.origin) {
      let host; try { host = new URL(req.headers.origin).host; } catch { /* "null" origin */ }
      // A reverse proxy may pass the public address separately. Another site can't set either header.
      if (![req.headers.host, req.headers['x-forwarded-host']].includes(host)) throw new HttpError(403, 'Cross-site request blocked.');
    }

    if (!pathname.startsWith('/api/')) {
      if (!['GET', 'HEAD'].includes(method)) throw new HttpError(405, 'Method not allowed.');
      const pub = path.join(ROOT, 'public');
      const file = path.join(pub, pathname === '/' ? 'index.html' : decodeURIComponent(pathname));
      if (!file.startsWith(pub + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) throw new HttpError(404, 'Not found.');
      return send(200, fs.readFileSync(file), { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    }

    const [, , kind, id, sub] = pathname.split('/');
    const named = ['run', 'full', 'start', 'confirm', 'unlock', 'check'].includes(id);
    if (id && !named && !UUID.test(id)) throw new HttpError(400, 'Bad id.');
    const route = `${method} ${kind}${id ? (named ? '/' + id : '/:id') : ''}${sub ? '/' + sub : ''}`;
    const signIn = (user, unlocked) => send(200, { user }, { 'Set-Cookie': cookie(req, accounts.startSession(user.id, unlocked)) });
    const session = accounts.fromToken(tokenOf(req)), me = session?.user;
    switch (route) { // open to anyone
      case 'GET health': return send(200, { ok: true });
      case 'GET session': return send(200, { user: me ?? null, setup: !accounts.count() });
      case 'POST setup': { const { code, ...who } = await jsonBody(req); if (!accounts.count()) checkSetupCode(code); return signIn(await accounts.create(who, { first: true })); }
      case 'POST login': { const { user, unlocked, needCode } = await accounts.login(await jsonBody(req), req.socket.remoteAddress); return needCode ? send(200, { needCode }) : signIn(user, unlocked); }
      case 'POST logout': accounts.endSession(tokenOf(req)); return send(200, { ok: true }, { 'Set-Cookie': cookie(req, { token: '', maxAge: 0 }) });
    }
    if (!me) throw new HttpError(401, 'Sign in to continue.');
    if (session.renew) res.setHeader('Set-Cookie', cookie(req, session.renew));
    const guarded = kind === 'users' || ['GET backup/full', 'POST twostep/check'].includes(route);
    if ((guarded || kind === 'twostep' || route === 'POST backup/run') && !me.admin) throw new HttpError(403, 'Only an administrator can do that.');
    if (guarded && !me.twoStep) throw new HttpError(403, 'Turn on two-step sign-in on the Account page first.', 'setup');
    // Replacing the key needs a code from the current one.
    if ((guarded || (route === 'POST twostep/start' && me.twoStep)) && !session.unlocked) throw new HttpError(403, 'Enter a code from your authenticator app to continue.', 'code');
    switch (route) {
      case 'PUT password': {
        const { current, next } = await jsonBody(req);
        await accounts.setPassword(me.id, next, current ?? ''); touch(); return signIn(me);
      }
      case 'POST twostep/check': return send(200, { ok: true });
      case 'POST twostep/start': return send(200, await accounts.twoStepStart(me.id, (await jsonBody(req)).password));
      case 'POST twostep/confirm': { const codes = accounts.twoStepConfirm(tokenOf(req), me.id, (await jsonBody(req)).code); return send(200, { codes }); }
      case 'POST twostep/unlock':
        if (!me.twoStep) throw new HttpError(403, 'Turn on two-step sign-in on the Account page first.', 'setup');
        accounts.unlock(tokenOf(req), me.id, (await jsonBody(req)).code); return send(200, { ok: true });
      case 'GET feedback': return send(200, feedback.list(me));
      case 'POST feedback': { const sent = await feedback.send(me.id, await jsonBody(req)); touch(); return send(200, sent); }
      case 'POST users': { const user = await accounts.create(await jsonBody(req)); touch(); return send(200, { user }); }
      case 'PUT users/:id': {
        const { password, name, admin } = await jsonBody(req);
        accounts.update(id, { name, admin: admin === undefined ? undefined : Boolean(admin) });
        if (password !== undefined) await accounts.setPassword(id, password);
        touch(); return send(200, { ok: true });
      }
      case 'DELETE users/:id':
        if (id === me.id) throw new HttpError(400, 'You can’t delete the account you’re using.');
        await backupToFolder('before-restore'); accounts.remove(id); touch(); return send(200, { ok: true });
      case 'GET state': {
        const all = t => db.prepare(`SELECT id, data FROM ${t} WHERE user_id = ?`).all(me.id).map(r => ({ ...JSON.parse(r.data), id: r.id }));
        const photos = db.prepare('SELECT id, bake_id FROM photos WHERE user_id = ? ORDER BY rowid').all(me.id);
        const settings = db.prepare('SELECT data FROM settings WHERE key = ?').get(me.id);
        return send(200, {
          recipes: all('recipes'), starters: all('starters'), flours: all('flours'),
          bakes: all('bakes').map(b => ({ ...b, photos: photos.filter(p => p.bake_id === b.id).map(p => p.id) })),
          settings: settings ? JSON.parse(settings.data) : {}, shared: sharing.mine(me.id), user: me, users: me.admin ? accounts.list() : null, backup: me.admin ? backupStatus() : null, restart: codeStamp() !== STARTED_WITH,
        });
      }
      case 'PUT recipes/:id': case 'PUT bakes/:id': case 'PUT starters/:id': case 'PUT flours/:id': {
        const { photos, ...data } = await jsonBody(req);
        const { changes } = db.prepare(`INSERT INTO ${kind}(id, data, user_id) VALUES(?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data WHERE ${kind}.user_id = excluded.user_id`).run(id, JSON.stringify(data), me.id);
        if (!changes) throw new HttpError(404, 'Not found.');
        touch(); return send(200, { ok: true });
      }
      case 'DELETE recipes/:id': case 'DELETE starters/:id': case 'DELETE flours/:id': db.prepare(`DELETE FROM ${kind} WHERE id = ? AND user_id = ?`).run(id, me.id); sharing.forget(kind, id, me.id); touch(); return send(200, { ok: true });
      case 'DELETE bakes/:id':
        db.transaction(() => { db.prepare('DELETE FROM photos WHERE bake_id = ? AND user_id = ?').run(id, me.id); db.prepare('DELETE FROM bakes WHERE id = ? AND user_id = ?').run(id, me.id); sharing.forget(kind, id, me.id); })();
        touch(); return send(200, { ok: true });
      case 'POST bakes/:id/photos': {
        const bytes = await body(req, 10 * 1024 * 1024);
        if (bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new HttpError(400, 'Photos must be JPEG.');
        if (!db.prepare('SELECT 1 FROM bakes WHERE id = ? AND user_id = ?').get(id, me.id)) throw new HttpError(404, 'That bake no longer exists.');
        if (db.prepare('SELECT total(length(bytes)) n FROM photos WHERE user_id = ?').get(me.id).n + bytes.length > photoLimit) throw new HttpError(413, 'Your photo space is full. Delete some photos first.');
        const pid = crypto.randomUUID();
        db.prepare('INSERT INTO photos(id, bake_id, bytes, user_id) VALUES(?, ?, ?, ?)').run(pid, id, bytes, me.id);
        touch(); return send(200, { id: pid });
      }
      case 'GET photos/:id': {
        const p = db.prepare('SELECT bytes FROM photos WHERE id = ? AND user_id = ?').get(id, me.id);
        if (!p) {
          // Someone else's, from a bake they share. Not cached, so it's gone once they stop sharing.
          const theirs = sharing.photo(id); if (!theirs) throw new HttpError(404, 'Not found.');
          return send(200, theirs.bytes, { 'Content-Type': 'image/jpeg' });
        }
        return send(200, p.bytes, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=31536000, immutable' });
      }
      case 'DELETE photos/:id': db.prepare('DELETE FROM photos WHERE id = ? AND user_id = ?').run(id, me.id); touch(); return send(200, { ok: true });
      case 'GET shared': return send(200, sharing.list());
      case 'GET recipes/:id/shared': case 'GET bakes/:id/shared': case 'GET starters/:id/shared': return send(200, sharing.view(kind, id, me.id));
      case 'PUT recipes/:id/share': case 'PUT bakes/:id/share': case 'PUT starters/:id/share': sharing.share(kind, id, me.id); touch(); return send(200, { ok: true });
      case 'DELETE recipes/:id/share': case 'DELETE bakes/:id/share': case 'DELETE starters/:id/share': sharing.unshare(kind, id, me); touch(); return send(200, { ok: true });
      case 'PUT settings': {
        // Merge, so a device with old settings on screen can't wipe out ones it doesn't know about.
        const patch = await jsonBody(req), row = db.prepare('SELECT data FROM settings WHERE key = ?').get(me.id);
        db.prepare('INSERT INTO settings(key, data) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET data = excluded.data').run(me.id, JSON.stringify({ ...(row && JSON.parse(row.data)), ...patch }));
        touch(); return send(200, { ok: true });
      }
      case 'GET backup': return send(200, await makeZip(true, me.id), { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="my-sourdough-${stamp()}.zip"` });
      case 'GET backup/full': return send(200, await makeZip(), { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="sourdough-${stamp()}.zip"` });
      case 'POST backup/run': await runBackup(true); return send(200, backupStatus());
      case 'GET starters/:id/calendar.ics': {
        const row = db.prepare('SELECT data FROM starters WHERE id = ? AND user_id = ?').get(id, me.id), hours = Number(searchParams.get('hours')), start = searchParams.get('start');
        if (!row) throw new HttpError(404, 'That starter no longer exists.');
        const wrong = scheduleError(hours, start);
        if (wrong) throw new HttpError(400, wrong);
        return send(200, Buffer.from(feedingCalendar({ ...JSON.parse(row.data), id }, hours, start)), { 'Content-Type': 'text/calendar; charset=utf-8', 'Content-Disposition': 'inline; filename="feed-starter.ics"' });
      }
      case 'POST restore': await restore(await body(req, 1024 ** 3), me.id); return send(200, { ok: true });
      default: throw new HttpError(404, 'Not found.');
    }
  }

  const server = http.createServer((req, res) => handle(req, res).catch(e => {
    if (!e.status) console.error(e);
    if (res.headersSent) return res.destroy();
    res.writeHead(e.status || 500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.status ? e.message : 'Something went wrong on the server.', need: e.need }));
  }));
  const timer = setInterval(() => { runBackup(false); feedback.flush(); }, 36e5);
  timer.unref();
  return { server, accounts, setupCode, runBackup, close: () => new Promise(r => { clearInterval(timer); if (!server.listening) { db.close(); return r(); } server.close(() => { db.close(); r(); }); server.closeAllConnections(); }) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  loadEnv(path.join(ROOT, '.env'));
  const host = process.env.HOST || '127.0.0.1', port = Number(process.env.PORT) || 3000;
  const app = createApp();
  app.server.listen(port, host, () => {
    console.log(`Sourdough calculator: http://localhost:${port}`);
    if (!app.accounts.count()) console.log(`Open it in a browser to create the first account, which becomes the administrator.\nSetup code: ${app.setupCode}`);
    if (process.env.APP_PASSWORD) console.warn('APP_PASSWORD is no longer used, because everyone now signs in with their own account. You can remove it.');
    app.runBackup(false);
  });
  for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => app.close().then(() => process.exit(0)));
}
