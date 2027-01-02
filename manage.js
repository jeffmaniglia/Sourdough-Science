// Account tasks from a terminal, mainly for a forgotten administrator password.
//   node manage.js list
//   node manage.js add-user <username> <name> [--admin]
//   node manage.js reset-password <username>
//   node manage.js reset-two-step <username>     for a lost phone and lost recovery codes
// The new password is typed when asked, or piped in.
import readline from 'node:readline/promises';
import { createApp, loadEnv } from './server.js';

loadEnv(new URL('.env', import.meta.url));
const [task, username, ...rest] = process.argv.slice(2);
const app = createApp(), { accounts } = app;
async function password() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdin.isTTY ? process.stdout : undefined });
  try { return process.stdin.isTTY ? await rl.question('New password (it will be visible): ') : (await rl[Symbol.asyncIterator]().next()).value ?? ''; } finally { rl.close(); }
}
try {
  if (task === 'list') for (const u of accounts.list()) console.log(`${u.username}  ${u.name}${u.admin ? `  (administrator${u.twoStep ? ', two-step sign-in on' : ''})` : ''}`);
  else if (task === 'add-user' && username) {
    const u = await accounts.create({ username, name: rest.filter(x => x !== '--admin').join(' ') || username, password: await password(), admin: rest.includes('--admin') });
    console.log(`Added ${u.username}${u.admin ? ' as an administrator' : ''}.`);
  } else if (task === 'reset-password' && username) {
    const u = accounts.find(username);
    if (!u) throw new Error('There is no account with that username.');
    await accounts.setPassword(u.id, await password()); console.log(`Password changed for ${u.username}. They are signed out everywhere.`);
  } else if (task === 'reset-two-step' && username) {
    const u = accounts.find(username);
    if (!u) throw new Error('There is no account with that username.');
    accounts.twoStepOff(u.id); console.log(`Two-step sign-in turned off for ${u.username}. They are signed out everywhere, and should set it up again.`);
  } else { console.log('Use: list | add-user <username> <name> [--admin] | reset-password <username> | reset-two-step <username>'); process.exitCode = 1; }
} catch (e) { console.error(e.message); process.exitCode = 1; }
await app.close();
