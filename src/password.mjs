/**
 * The operations view's password. A person types it on the sign-in page and gets a session that expires; the password is
 * stored only as a salted scrypt hash, in a file beside the registry's data, and is read at each sign-in, so setting it
 * needs no restart. The read token stays for programs.
 *
 *   node src/password.mjs          asks twice, without echo, and writes the hash
 */
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

export const MIN_PASSWORD_LENGTH = 12;
export const SESSION_HOURS = 12;
const derive = promisify(scrypt);

export async function hashPassword(password) {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('base64')}$${(await derive(password, salt, 32)).toString('base64')}`;
}

export async function verifyPassword(password, record) {
  const [scheme, salt, expected] = String(record).split('$');
  if (scheme !== 'scrypt' || !salt || !expected) return false;
  const want = Buffer.from(expected, 'base64');
  const got = await derive(password, Buffer.from(salt, 'base64'), want.length || 32);
  return want.length === got.length && timingSafeEqual(got, want);
}

const refuse = (status, code, message) => ({ ok: false, status, code, message });

/**
 * Sign-ins and the sessions they made, held in memory: a restart signs everyone out, and so does changing the password.
 * Attempts are answered one at a time, and a wrong one holds the queue, which is what limits guessing.
 */
export function passwordSessions({ file, now = () => new Date(), failureDelayMs = 1000, maxWaiting = 10 }) {
  const sessions = new Map();
  const key = (token) => createHash('sha256').update(token).digest('hex');
  const stored = () => {
    if (!file) return null;
    try { return readFileSync(file, 'utf8').trim() || null; } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  };
  let queue = Promise.resolve();
  let waiting = 0;

  const attempt = async (password) => {
    const record = stored();
    if (!record) return refuse(404, 'PASSWORD_NOT_SET', 'no password is set on this service');
    if (typeof password !== 'string' || !(await verifyPassword(password, record))) {
      await new Promise((r) => setTimeout(r, failureDelayMs));
      return refuse(401, 'UNAUTHENTICATED', 'that password was not accepted');
    }
    for (const [k, s] of sessions) if (s.expires <= now().getTime()) sessions.delete(k);
    const token = randomBytes(32).toString('base64url');
    const expires = now().getTime() + SESSION_HOURS * 3_600_000;
    sessions.set(key(token), { expires, record });
    return { ok: true, token, expiresAt: new Date(expires).toISOString() };
  };

  return {
    signIn(password) {
      if (waiting >= maxWaiting) return Promise.resolve(refuse(429, 'TOO_MANY_ATTEMPTS', 'too many sign-in attempts; try again shortly'));
      waiting += 1;
      const turn = queue.then(() => attempt(password)).finally(() => { waiting -= 1; });
      queue = turn.catch(() => {});
      return turn;
    },
    accepts(token) {
      const session = sessions.get(key(token));
      return Boolean(session && session.expires > now().getTime() && session.record === stored());
    },
  };
}

/** Reads one line from the terminal without showing it. */
function ask(prompt) {
  return new Promise((resolve, reject) => {
    const { stdin, stdout } = process;
    if (!stdin.isTTY) return reject(new Error('run this in a terminal (with docker: docker exec -it …)'));
    stdout.write(prompt);
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    let typed = '';
    const onData = (chunk) => {
      for (const c of chunk) {
        if (c === '\r' || c === '\n') { stdin.setRawMode(false); stdin.pause(); stdin.off('data', onData); stdout.write('\n'); return resolve(typed); }
        if (c === '\u0003') { stdin.setRawMode(false); process.exit(130); }
        typed = c === '\u007f' ? typed.slice(0, -1) : typed + c;
      }
    };
    stdin.on('data', onData);
    stdin.resume();
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { resolveRuntimeConfig } = await import('./config.mjs');
  try {
    const { passwordFile } = resolveRuntimeConfig(process.env);
    if (!passwordFile) throw new Error('there is nowhere to keep it: set BOUNDRY_INTEL_PASSWORD_FILE to an absolute path on the data volume');
    const password = await ask(`New password (at least ${MIN_PASSWORD_LENGTH} characters): `);
    if (password.length < MIN_PASSWORD_LENGTH) throw new Error(`the password must be at least ${MIN_PASSWORD_LENGTH} characters`);
    if ((await ask('Again: ')) !== password) throw new Error('the two did not match');
    writeFileSync(passwordFile, `${await hashPassword(password)}\n`, { mode: 0o600 });
    console.log('Password set. Sign in with it now; existing sessions are signed out.');
  } catch (error) {
    console.error(`Not set: ${error.message}`);
    process.exitCode = 1;
  }
}
