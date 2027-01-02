// Accounts and sign-in. Passwords are kept as salted scrypt hashes, and session tokens as SHA-256 hashes,
// so neither can be read back out of the database or a backup.
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { newSecret, newWord, plain, setupLink, stepOf } from './twostep.js';

const scrypt = promisify(crypto.scrypt), COST = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const DAY = 864e5, SESSION_DAYS = 90, WINDOW = 15 * 6e4, TRIES_PER_NAME = 10, TRIES_PER_ADDRESS = 100;
const ADMIN_LENGTH = 12, UNLOCKED = 15 * 6e4; // how long administrator tools stay open after a code
export const OWNED = ['recipes', 'bakes', 'starters', 'flours', 'photos'];

export class AccountError extends Error { constructor(status, message) { super(message); this.status = status; } }

const sha = s => crypto.createHash('sha256').update(s).digest('hex');
async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  return `scrypt$${salt.toString('base64')}$${(await scrypt(password, salt, 32, COST)).toString('base64')}`;
}
async function matches(password, stored) {
  const [, salt, hash] = stored.split('$').map(x => Buffer.from(x, 'base64'));
  return crypto.timingSafeEqual(await scrypt(password, salt, 32, COST), hash);
}
const NOBODY = await hashPassword(crypto.randomUUID()); // checked when the username is unknown, so both cases take as long

const clean = {
  name(v) { v = typeof v === 'string' ? v.trim() : ''; if (!v || v.length > 80) throw new AccountError(400, 'Enter a name.'); return v; },
  username(v) { v = typeof v === 'string' ? v.trim() : ''; if (!/^[a-z0-9._-]{2,32}$/i.test(v)) throw new AccountError(400, 'Usernames are 2 to 32 letters, numbers, dots, dashes or underscores.'); return v; },
  password(v, admin) { const least = admin ? ADMIN_LENGTH : 8; if (typeof v !== 'string' || v.length < least || v.length > 200) throw new AccountError(400, `${admin ? 'Administrator passwords' : 'Passwords'} need at least ${least} characters.`); return v; },
};

/** Adds account tables and an owner to each record. Safe to run on a database from before accounts existed. */
export function prepareAccounts(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE, name TEXT NOT NULL, password TEXT NOT NULL, admin INTEGER NOT NULL, created INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS shares(kind TEXT NOT NULL, id TEXT NOT NULL, user_id TEXT NOT NULL, created INTEGER NOT NULL, PRIMARY KEY(kind, id));
    CREATE TABLE IF NOT EXISTS feedback(id TEXT PRIMARY KEY, user_id TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, created INTEGER NOT NULL, number INTEGER, url TEXT);`);
  const add = (table, column, type) => { if (!db.pragma(`table_info(${table})`).some(c => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`); };
  for (const [column, type] of [['totp', 'TEXT'], ['totp_pending', 'TEXT'], ['totp_last', 'INTEGER'], ['recovery', 'TEXT']]) add('users', column, type);
  add('sessions', 'unlocked', 'INTEGER');
  for (const t of OWNED) {
    if (!db.pragma(`table_info(${t})`).some(c => c.name === 'user_id')) db.exec(`ALTER TABLE ${t} ADD COLUMN user_id TEXT`);
    db.exec(`CREATE INDEX IF NOT EXISTS ${t}_user ON ${t}(user_id)`);
  }
}
/** Gives records without an owner to one person: by default, the first administrator. */
export function adoptRecords(db, userId = db.prepare('SELECT id FROM users WHERE admin = 1 ORDER BY created LIMIT 1').get()?.id) {
  if (!userId) return;
  for (const t of OWNED) db.prepare(`UPDATE ${t} SET user_id = ? WHERE user_id IS NULL`).run(userId);
  // Settings are one row per person; before accounts there was a single row called "app".
  const read = key => JSON.parse(db.prepare('SELECT data FROM settings WHERE key = ?').get(key)?.data ?? 'null'), old = read('app');
  if (!old) return;
  db.prepare('INSERT INTO settings(key, data) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET data = excluded.data').run(userId, JSON.stringify({ ...read(userId), ...old }));
  db.prepare("DELETE FROM settings WHERE key = 'app'").run();
}

export function createAccounts(db) {
  const shown = u => u && { id: u.id, username: u.username, name: u.name, admin: Boolean(u.admin), twoStep: Boolean(u.admin && u.totp) };
  const byId = id => db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  const count = () => db.prepare('SELECT count(*) n FROM users').get().n;
  const fails = new Map();
  const blocked = (key, limit) => { const f = fails.get(key); return f && f.until > Date.now() && f.n >= limit; };
  const addFail = key => { const f = fails.get(key); if (f && f.until > Date.now()) f.n++; else fails.set(key, { n: 1, until: Date.now() + WINDOW }); };

  /** Counts a try before it's checked, so parallel guesses can't slip through. Returns what to call when it was right. */
  function oneTry(key, limit) {
    if (blocked(key, limit)) throw new AccountError(429, 'Too many attempts. Wait 15 minutes and try again.');
    addFail(key); return () => fails.delete(key);
  }
  async function ownPassword(u, password) {
    const right = oneTry(`change ${u.id}`, TRIES_PER_NAME);
    if (!await matches(String(password ?? '').slice(0, 200), u.password)) throw new AccountError(400, 'Your current password isn’t right.');
    right();
  }
  /** Checks a code from someone's authenticator app, or uses up one of their recovery codes. */
  function useCode(u, typed) {
    const right = oneTry(`code ${u.id}`, TRIES_PER_NAME), code = plain(typed);
    if (/^\d{6}$/.test(code)) {
      const step = stepOf(u.totp, code, u.totp_last);
      if (step && db.prepare('UPDATE users SET totp_last = ? WHERE id = ? AND coalesce(totp_last, 0) < ?').run(step, u.id, step).changes) return right();
    } else {
      const left = JSON.parse(u.recovery ?? '[]'), i = left.indexOf(sha(code));
      if (i >= 0) { left.splice(i, 1); db.prepare('UPDATE users SET recovery = ? WHERE id = ?').run(JSON.stringify(left), u.id); return right(); }
    }
    throw new AccountError(400, 'That code isn’t right, or was already used. Wait for the next one and try again.');
  }

  async function create({ name, username, password, admin }, { first = false } = {}) {
    const row = { id: crypto.randomUUID(), name: clean.name(name), username: clean.username(username), hash: await hashPassword(clean.password(password, first || Boolean(admin) || !count())) };
    return db.transaction(() => {
      if (first && count()) throw new AccountError(403, 'This app is already set up. Sign in instead.');
      if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(row.username)) throw new AccountError(409, 'That username is taken.');
      const isAdmin = first || !count() || Boolean(admin);
      db.prepare('INSERT INTO users(id, username, name, password, admin, created) VALUES(?, ?, ?, ?, ?, ?)').run(row.id, row.username, row.name, row.hash, isAdmin ? 1 : 0, Date.now());
      adoptRecords(db);
      return shown(byId(row.id));
    })();
  }
  const keepAnAdmin = id => { if (!db.prepare('SELECT 1 FROM users WHERE admin = 1 AND id <> ?').get(id)) throw new AccountError(400, 'There has to be at least one administrator.'); };
  const need = id => { const u = byId(id); if (!u) throw new AccountError(404, 'That account no longer exists.'); return u; };

  return {
    create, count, oneTry,
    list: () => db.prepare('SELECT * FROM users ORDER BY name COLLATE NOCASE').all().map(shown),
    find: username => shown(db.prepare('SELECT * FROM users WHERE username = ?').get(username)),
    startSession(userId, unlocked = false) {
      const token = crypto.randomBytes(32).toString('base64url');
      db.prepare('DELETE FROM sessions WHERE expires < ?').run(Date.now());
      db.prepare('INSERT INTO sessions(token, user_id, expires, unlocked) VALUES(?, ?, ?, ?)').run(sha(token), userId, Date.now() + SESSION_DAYS * DAY, unlocked ? Date.now() + UNLOCKED : null);
      return { token, maxAge: SESSION_DAYS * 86400 };
    },
    /** The signed-in person, or null. Being used keeps a session alive. */
    fromToken(token) {
      if (!token) return null;
      const s = db.prepare('SELECT * FROM sessions WHERE token = ? AND expires > ?').get(sha(token), Date.now());
      if (!s) return null;
      const renew = s.expires - Date.now() < (SESSION_DAYS - 7) * DAY;
      if (renew) db.prepare('UPDATE sessions SET expires = ? WHERE token = ?').run(Date.now() + SESSION_DAYS * DAY, s.token);
      const user = shown(byId(s.user_id));
      return user ? { user, unlocked: user.twoStep && s.unlocked > Date.now(), renew: renew && { token, maxAge: SESSION_DAYS * 86400 } } : null;
    },
    endSession: token => token && db.prepare('DELETE FROM sessions WHERE token = ?').run(sha(token)),
    async login({ username, password, code }, address) {
      const name = `name ${String(username).trim().toLowerCase().slice(0, 64)}`, from = `from ${address}`;
      for (const [k, f] of fails) if (f.until <= Date.now()) fails.delete(k);
      if (blocked(name, TRIES_PER_NAME) || blocked(from, TRIES_PER_ADDRESS)) throw new AccountError(429, 'Too many attempts. Wait 15 minutes and try again.');
      addFail(name); addFail(from); // counted before checking, so parallel guesses can't slip through
      const u = typeof username === 'string' ? db.prepare('SELECT * FROM users WHERE username = ?').get(username.trim()) : null;
      const ok = await matches(typeof password === 'string' ? password.slice(0, 200) : '', u?.password ?? NOBODY);
      if (!u || !ok) throw new AccountError(401, 'That username and password don’t match.');
      if (u.admin && u.totp) {
        if (!plain(code)) { for (const k of [name, from]) if (fails.has(k)) fails.get(k).n--; return { needCode: true }; }
        useCode(u, code);
      }
      fails.delete(name); if (fails.has(from)) fails.get(from).n--;
      return { user: shown(u), unlocked: Boolean(u.admin && u.totp) };
    },
    /** Opens the administrator tools on one device for a while. */
    unlock(token, id, code) { useCode(need(id), code); db.prepare('UPDATE sessions SET unlocked = ? WHERE token = ?').run(Date.now() + UNLOCKED, sha(token)); },
    /** Asks for the password too, so a device left signed in can't be used to set this up. */
    async twoStepStart(id, password) {
      const u = need(id); await ownPassword(u, password);
      if (password.length < ADMIN_LENGTH) throw new AccountError(400, `Administrator passwords need at least ${ADMIN_LENGTH} characters. Change yours above first.`);
      const secret = newSecret(); db.prepare('UPDATE users SET totp_pending = ? WHERE id = ?').run(secret, id);
      return setupLink(secret, u.username);
    },
    /** Turns it on once a code proves the app has the key. Returns the recovery codes, which can't be seen again. */
    twoStepConfirm(token, id, typed) {
      const u = need(id), right = oneTry(`code ${id}`, TRIES_PER_NAME), code = plain(typed), step = u.totp_pending && /^\d{6}$/.test(code) ? stepOf(u.totp_pending, code) : null;
      if (!step) throw new AccountError(400, 'That code isn’t right. Check the time on your phone is correct, and try the next one.');
      right(); const codes = Array.from({ length: 8 }, newWord);
      db.prepare('UPDATE users SET totp = totp_pending, totp_pending = NULL, totp_last = ?, recovery = ? WHERE id = ?').run(step, JSON.stringify(codes.map(c => sha(plain(c)))), id);
      db.prepare('UPDATE sessions SET unlocked = NULL WHERE user_id = ?').run(id);
      db.prepare('UPDATE sessions SET unlocked = ? WHERE token = ?').run(Date.now() + UNLOCKED, sha(token));
      return codes;
    },
    twoStepOff(id) { need(id); db.prepare('UPDATE users SET totp = NULL, totp_pending = NULL, totp_last = NULL, recovery = NULL WHERE id = ?').run(id); db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id); },
    async setPassword(id, next, current) {
      const u = need(id);
      if (current !== undefined) await ownPassword(u, current);
      db.prepare('UPDATE users SET password = ? WHERE id = ?').run(await hashPassword(clean.password(next, u.admin)), id);
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id); // signs out every device
    },
    update(id, { name, admin }) {
      const u = need(id);
      if (admin === false && u.admin) keepAnAdmin(id);
      db.prepare('UPDATE users SET name = ?, admin = ? WHERE id = ?').run(name === undefined ? u.name : clean.name(name), (admin === undefined ? u.admin : admin) ? 1 : 0, id);
      if (admin === false) db.prepare('UPDATE users SET totp = NULL, totp_pending = NULL, totp_last = NULL, recovery = NULL WHERE id = ?').run(id);
    },
    remove(id) {
      if (need(id).admin) keepAnAdmin(id);
      db.transaction(() => {
        for (const t of OWNED) db.prepare(`DELETE FROM ${t} WHERE user_id = ?`).run(id);
        db.prepare('DELETE FROM settings WHERE key = ?').run(id);
        db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
        db.prepare('DELETE FROM shares WHERE user_id = ?').run(id);
        db.prepare('DELETE FROM feedback WHERE user_id = ?').run(id);
        db.prepare('DELETE FROM users WHERE id = ?').run(id);
      })();
    },
  };
}
