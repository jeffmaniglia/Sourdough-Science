// Feedback from people using the app, posted as issues on GitHub. The token stays on the server.
// Issues are public, so the sender's name is never included. It's kept here, where administrators can see it.
import crypto from 'node:crypto';

const DAY = 864e5, PER_PERSON = 10, PER_SERVER = 50, LONGEST = 5000;
const KINDS = { problem: ['Problem', 'bug'], idea: ['Idea', 'enhancement'], other: ['Feedback', null] };
export class FeedbackError extends Error { constructor(status, message) { super(message); this.status = status; } }

/** Stops an @name from notifying a stranger on GitHub. */
const quiet = s => s.replaceAll('@', '@\u200b');
export function issueFrom({ kind, text }) {
  const [name, label] = KINDS[kind], line = text.split('\n')[0].trim(), short = line.length > 80 ? `${line.slice(0, 80).replace(/\s+\S*$/, '')}…` : line;
  return { title: quiet(`${name}: ${short}`), body: `${quiet(text)}\n\n---\n*Sent from the app’s Feedback page.*`, ...(label && { labels: [label] }) };
}

export function createFeedback(db, env) {
  const token = env.GITHUB_FEEDBACK_TOKEN?.trim(), repo = env.GITHUB_FEEDBACK_REPO?.trim() || 'jeffmaniglia/Sourdough-Science';
  const on = Boolean(token) && /^[\w.-]+\/[\w.-]+$/.test(repo);
  let error = null, queue = Promise.resolve();

  async function post(row) {
    let res;
    try {
      res = await fetch(`${env.GITHUB_API_URL || 'https://api.github.com'}/repos/${repo}/issues`, {
        method: 'POST', body: JSON.stringify(issueFrom(row)), signal: AbortSignal.timeout(15000),
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'sourdough-calculator', 'X-GitHub-Api-Version': '2022-11-28' },
      });
    } catch { throw new Error('GitHub couldn’t be reached.'); }
    if (res.status !== 201) throw new Error({ 401: 'GitHub didn’t accept the token. It may have expired.', 403: 'The GitHub token isn’t allowed to create issues, or GitHub is limiting requests.', 404: `The GitHub token can’t reach ${repo}.`, 410: `Issues are turned off for ${repo}.` }[res.status] ?? `GitHub answered with error ${res.status}.`);
    const { number, html_url } = await res.json();
    db.prepare('UPDATE feedback SET number = ?, url = ? WHERE id = ?').run(number, /^https:\/\//.test(html_url) ? html_url : null, row.id);
  }
  /** Posts everything waiting, oldest first, one run at a time so nothing is posted twice. Stops at the first failure. */
  const flush = () => queue = queue.then(async () => {
    if (!on) return;
    for (const row of db.prepare('SELECT * FROM feedback WHERE number IS NULL ORDER BY created').all()) {
      try { await post(row); error = null; } catch (e) { error = e.message; console.error(`Feedback not posted: ${e.message}`); return; }
    }
  });

  return {
    flush,
    async send(userId, { kind, text }) {
      if (!on) throw new FeedbackError(400, 'Feedback isn’t connected to GitHub on this server.');
      text = typeof text === 'string' ? text.replace(/\r\n?/g, '\n').trim() : '';
      if (!Object.hasOwn(KINDS, kind)) throw new FeedbackError(400, 'Choose what kind of feedback this is.');
      if (text.length < 5) throw new FeedbackError(400, 'Write a little more first.');
      if (text.length > LONGEST) throw new FeedbackError(400, `Feedback can be up to ${LONGEST.toLocaleString('en')} characters.`);
      const since = Date.now() - DAY, sent = db.prepare('SELECT count(*) n, total(user_id = ?) mine FROM feedback WHERE created > ?').get(userId, since);
      if (sent.mine >= PER_PERSON || sent.n >= PER_SERVER) throw new FeedbackError(429, 'That’s a lot of feedback for one day. Please try again tomorrow.');
      const id = crypto.randomUUID();
      db.prepare('INSERT INTO feedback(id, user_id, kind, text, created) VALUES(?, ?, ?, ?, ?)').run(id, userId, kind, text, Date.now());
      await flush();
      return { posted: db.prepare('SELECT number FROM feedback WHERE id = ?').get(id)?.number != null };
    },
    /** A person's own feedback, or everyone's with names for an administrator. */
    list(me) {
      const rows = db.prepare(`SELECT f.id, f.kind, f.text, f.created, f.number, f.url, u.name, f.user_id = ? mine FROM feedback f JOIN users u ON u.id = f.user_id ${me.admin ? '' : 'WHERE f.user_id = ?'} ORDER BY f.created DESC LIMIT 200`).all(...(me.admin ? [me.id] : [me.id, me.id]));
      return { on, repo, error: me.admin ? error : null, items: rows.map(({ mine, name, ...f }) => ({ ...f, by: me.admin ? mine ? 'You' : name : null })) };
    },
  };
}
