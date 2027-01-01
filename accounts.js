// Accounts and sign-in. Passwords are kept as salted scrypt hashes, and session tokens as SHA-256 hashes,
// so neither can be read back out of the database or a backup.
import crypto from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(crypto.scrypt), COST = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const DAY = 864e5, SESSION_DAYS = 90, WINDOW = 15 * 6e4, TRIES_PER_NAME = 10, TRIES_PER_ADDRESS = 100;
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
  password(v) { if (typeof v !== 'string' || v.length < 8 || v.length > 200) throw new AccountError(400, 'Passwords need at least 8 characters.'); return v; },
};

/** Adds account tables and an owner to each record. Safe to run on a database from before accounts existed. */
export function prepareAccounts(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE, name TEXT NOT NULL, password TEXT NOT NULL, admin INTEGER NOT NULL, created INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS shares(kind TEXT NOT NULL, id TEXT NOT NULL, user_id TEXT NOT NULL, created INTEGER NOT NULL, PRIMARY KEY(kind, id));`);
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
  const shown = u => u && { id: u.id, username: u.username, name: u.name, admin: Boolean(u.admin) };
  const byId = id => db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  const count = () => db.prepare('SELECT count(*) n FROM users').get().n;
  const fails = new Map();
  const blocked = (key, limit) => { const f = fails.get(key); return f && f.until > Date.now() && f.n >= limit; };
  const addFail = key => { const f = fails.get(key); if (f && f.until > Date.now()) f.n++; else fails.set(key, { n: 1, until: Date.now() + WINDOW }); };

  async function create({ name, username, password, admin }, { first = false } = {}) {
    const row = { id: crypto.randomUUID(), name: clean.name(name), username: clean.username(username), hash: await hashPassword(clean.password(password)) };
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
    create, count,
    list: () => db.prepare('SELECT * FROM users ORDER BY name COLLATE NOCASE').all().map(shown),
    find: username => shown(db.prepare('SELECT * FROM users WHERE username = ?').get(username)),
    startSession(userId) {
      const token = crypto.randomBytes(32).toString('base64url');
      db.prepare('DELETE FROM sessions WHERE expires < ?').run(Date.now());
      db.prepare('INSERT INTO sessions(token, user_id, expires) VALUES(?, ?, ?)').run(sha(token), userId, Date.now() + SESSION_DAYS * DAY);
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
      return user ? { user, renew: renew && { token, maxAge: SESSION_DAYS * 86400 } } : null;
    },
    endSession: token => token && db.prepare('DELETE FROM sessions WHERE token = ?').run(sha(token)),
    async login({ username, password }, address) {
      const name = `name ${String(username).trim().toLowerCase().slice(0, 64)}`, from = `from ${address}`;
      for (const [k, f] of fails) if (f.until <= Date.now()) fails.delete(k);
      if (blocked(name, TRIES_PER_NAME) || blocked(from, TRIES_PER_ADDRESS)) throw new AccountError(429, 'Too many attempts. Wait 15 minutes and try again.');
      addFail(name); addFail(from); // counted before checking, so parallel guesses can't slip through
      const u = typeof username === 'string' ? db.prepare('SELECT * FROM users WHERE username = ?').get(username.trim()) : null;
      const ok = await matches(typeof password === 'string' ? password.slice(0, 200) : '', u?.password ?? NOBODY);
      if (!u || !ok) throw new AccountError(401, 'That username and password don’t match.');
      fails.delete(name); fails.get(from).n--;
      return shown(u);
    },
    async setPassword(id, next, current) {
      const u = need(id);
      if (current !== undefined) {
        const key = `change ${id}`;
        if (blocked(key, TRIES_PER_NAME)) throw new AccountError(429, 'Too many attempts. Wait 15 minutes and try again.');
        addFail(key);
        if (!await matches(String(current ?? '').slice(0, 200), u.password)) throw new AccountError(400, 'Your current password isn’t right.');
        fails.delete(key);
      }
      db.prepare('UPDATE users SET password = ? WHERE id = ?').run(await hashPassword(clean.password(next)), id);
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id); // signs out every device
    },
    update(id, { name, admin }) {
      const u = need(id);
      if (admin === false && u.admin) keepAnAdmin(id);
      db.prepare('UPDATE users SET name = ?, admin = ? WHERE id = ?').run(name === undefined ? u.name : clean.name(name), (admin === undefined ? u.admin : admin) ? 1 : 0, id);
    },
    remove(id) {
      if (need(id).admin) keepAnAdmin(id);
      db.transaction(() => {
        for (const t of OWNED) db.prepare(`DELETE FROM ${t} WHERE user_id = ?`).run(id);
        db.prepare('DELETE FROM settings WHERE key = ?').run(id);
        db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
        db.prepare('DELETE FROM shares WHERE user_id = ?').run(id);
        db.prepare('DELETE FROM users WHERE id = ?').run(id);
      })();
    },
  };
}
