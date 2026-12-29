/**
 * Managing the stack's settings from the operations view. Resolver stays the authority: nothing is copied into the
 * registry's store, cached or logged here. This reads the per-service variable lists (`ref://prod/vars/<service>`) and
 * replaces the value behind one of them.
 *
 * The key needs `read` and `write` on `ref://prod/*` and no `reveal`, so a secret can be replaced and never read back.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

const PREFIX = 'ref://prod/';
const VARS = `${PREFIX}vars/`;
const SERVICE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MAX_VALUE = 16 * 1024;
/** Names that make a program load or run code, or that are not this host's to hand out: never added or applied. */
const FORBIDDEN_NAME = /^(LD_|DYLD_|NODE_(?!ENV$)|PYTHON|PERL|RUBY|GIT_|SSL_|OPENSSL_|NPM_CONFIG_|YARN_|BASH_|JAVA|_JAVA|JDK_|XDG_|GLIBC_|MALLOC_)|^(ENV|PATH|HOME|SHELL|IFS|TMPDIR|PS4|PROMPT_COMMAND|SHELLOPTS|BASHOPTS|RESOLVER_[A-Z_]+|FELTDB_MASTER_KEY)$|_PROXY$/;
/** What stays in the files: deployment values are not settings (resolver-config.mjs kindOf). */
const DEPLOYMENT_NAME = /(_IMAGE|_REVISION|_UID|_GID|_ETC|_VAR|_SUBNET|_NETWORK|_PORT_RANGE)$|^(BOUNDRY_UID_|BOUNDRY_PORT_|BCI_PORT_)/;
const NEW_NAME = /^[A-Z][A-Z0-9_]{0,127}$/;
/** A setting that carries a password inside a URL is treated as a secret is: never shown. */
const CREDENTIAL_IN_URL = /:\/\/[^/\s]*:[^/\s]*@/;

export class SettingsError extends Error {
  constructor(status, code, message) {
    super(message);
    Object.assign(this, { status, code });
  }
}

/** Resolver's own message is not passed on: it is not this service's to vouch that it repeats nothing sent to it. */
function translated(error) {
  if (error instanceof SettingsError) return error;
  const code = String(error?.code ?? '');
  if (code === 'CONFLICT') return new SettingsError(409, 'CONFLICT', 'it was changed since this page was loaded; reload and try again');
  if (code === 'FORBIDDEN' || code === 'UNAUTHORIZED') return new SettingsError(502, 'RESOLVER_REFUSED', 'Resolver refused the registry’s key');
  if (code === 'INVALID_INPUT' || code === 'INVALID_REQUEST') return new SettingsError(400, 'VALUE_REFUSED', 'Resolver did not accept that value');
  return new SettingsError(502, 'RESOLVER_UNAVAILABLE', 'Resolver could not be reached; nothing was changed');
}

const unwrap = (value) => value?.value ?? value;

/**
 * Asking the host to apply a service's settings. This process can only leave a request; what may be applied and how is
 * decided by the program on the host, which holds the key that reads secrets. Its answers are mounted read-only here.
 */
export function applyThrough(directory) {
  const read = (path) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } };
  const enabled = (service) => SERVICE.test(service) && (read(`${directory}/results/enabled.json`) ?? []).includes(service);
  return {
    status(service) {
      if (!enabled(service)) return { available: false };
      const waiting = existsSync(`${directory}/requests/${service}.json`);
      return { available: true, ...(waiting ? { state: 'waiting', message: 'asked; waiting for the server' } : read(`${directory}/results/${service}.json`)) };
    },
    ask(service, by) {
      if (!enabled(service)) throw new SettingsError(404, 'APPLY_OFF', 'applying is not turned on for this service');
      const next = `${directory}/requests/.${randomBytes(6).toString('hex')}`;
      writeFileSync(next, `${JSON.stringify({ by })}\n`, { flag: 'wx' });
      renameSync(next, `${directory}/requests/${service}.json`);
      return { available: true, state: 'waiting', message: 'asked; waiting for the server' };
    },
  };
}

export function settingsFrom(client, applier) {
  const entriesOf = async (service) => {
    if (typeof service !== 'string' || !SERVICE.test(service)) throw new SettingsError(404, 'NOT_FOUND', 'no such service');
    let held;
    try { held = unwrap(await client.get(`${VARS}${service}`)); } catch (error) {
      if (error?.code === 'NOT_FOUND') throw new SettingsError(404, 'NOT_FOUND', 'no such service');
      throw error;
    }
    // A list may only point at this environment's values, never at another list.
    return Object.entries(held ?? {}).filter(([, ref]) => typeof ref === 'string' && ref.startsWith(PREFIX) && !ref.startsWith(VARS));
  };
  const describe = async (name, ref) => {
    const { kind, revision } = await client.resolve(ref);
    if (kind !== 'value') return { name, kind, revision, editable: kind === 'secret' };
    const value = unwrap(await client.get(ref));
    const shown = typeof value === 'string' && !CREDENTIAL_IN_URL.test(value);
    return { name, kind, revision, editable: typeof value === 'string', ...(shown ? { value } : {}) };
  };
  const checked = (value) => {
    if (typeof value !== 'string' || value === '' || value.length > MAX_VALUE || /[\r\n\0]/.test(value)) throw new SettingsError(400, 'VALUE_REFUSED', 'the value must be one line of text');
    return value;
  };
  const heldAt = async (ref) => {
    try {
      const { revision, kind } = await client.resolve(ref);
      return { revision, kind, value: kind === 'value' ? unwrap(await client.get(ref)) : undefined };
    } catch (error) { if (error?.code === 'NOT_FOUND') return null; throw error; }
  };
  /** The service's list, and a record of what was added or removed, which is how the host tells that from a hand edit. */
  const relist = async (service, name, op, ref, by) => {
    const reason = `registry: ${by}`.slice(0, 200);
    const record = `${PREFIX}changes/${service}`;
    const changes = await heldAt(record);
    await client.put({ ref: record, expectedRevision: changes?.revision ?? 0, reason, binding: { value: { ...changes?.value, [name]: { op, at: new Date().toISOString() } } }, ...(changes ? {} : { kind: 'value' }) });
    const list = await heldAt(`${VARS}${service}`);
    const entries = { ...list.value };
    if (op === 'added') entries[name] = ref; else delete entries[name];
    await client.put({ ref: `${VARS}${service}`, expectedRevision: list.revision, reason, binding: { value: entries } });
  };
  const guard = async (work) => { try { return await work(); } catch (error) { throw translated(error); } };

  return {
    services: () => guard(async () => ({ services: (await client.list(VARS)).refs.map((r) => r.ref.slice(VARS.length)).filter((s) => SERVICE.test(s)).sort() })),
    add: ({ service, name, value, secret, by }) => guard(async () => {
      if (typeof name !== 'string' || !NEW_NAME.test(name)) throw new SettingsError(400, 'NAME_REFUSED', 'use capital letters, digits and underscores, starting with a letter');
      if (FORBIDDEN_NAME.test(name)) throw new SettingsError(400, 'NAME_REFUSED', `${name} can change what a program runs or trusts, and is not added from here`);
      if (DEPLOYMENT_NAME.test(name)) throw new SettingsError(400, 'NAME_REFUSED', `${name} is a deployment value and stays in the file`);
      checked(value);
      if ((await entriesOf(service)).some(([n]) => n === name)) throw new SettingsError(409, 'CONFLICT', 'that variable already exists; change it instead');
      const ref = `${PREFIX}${service}/${name.toLowerCase()}`;
      const kind = secret === true ? 'secret' : 'value';
      // A deleted variable leaves its reference behind; adding it again writes the next revision of it.
      const old = await heldAt(ref);
      if (old && old.kind !== kind) throw new SettingsError(409, 'CONFLICT', `${name} was a ${old.kind} before; add it as one`);
      await client.put({ ref, expectedRevision: old?.revision ?? 0, reason: `registry: ${by}`.slice(0, 200), ...(old ? {} : { kind }), ...(kind === 'secret' ? { secret: value } : { binding: { value } }) });
      await relist(service, name, 'added', ref, by);
      return { service, name, revision: (old?.revision ?? 0) + 1 };
    }),
    remove: ({ service, name, by }) => guard(async () => {
      const entries = await entriesOf(service);
      if (!entries.some(([n]) => n === name)) throw new SettingsError(404, 'NOT_FOUND', 'no such variable');
      if (entries.length === 1) throw new SettingsError(400, 'LAST_VARIABLE', 'a service’s last variable is not deleted from here');
      await relist(service, name, 'removed', null, by);
      return { service, name };
    }),
    apply: ({ service, by }) => guard(async () => {
      await entriesOf(service);
      if (!applier) throw new SettingsError(404, 'APPLY_OFF', 'applying is not turned on');
      return applier.ask(service, by);
    }),
    variables: (service) => guard(async () => ({ service, apply: applier?.status(service) ?? { available: false }, variables: (await Promise.all((await entriesOf(service)).map(([name, ref]) => describe(name, ref)))).sort((a, b) => a.name.localeCompare(b.name)) })),
    change: ({ service, name, value, revision, by }) => guard(async () => {
      checked(value);
      if (!Number.isInteger(revision) || revision < 1) throw new SettingsError(400, 'REVISION_REQUIRED', 'say which revision is being replaced');
      const found = (await entriesOf(service)).find(([n]) => n === name);
      if (!found) throw new SettingsError(404, 'NOT_FOUND', 'no such variable');
      const [, ref] = found;
      const { kind } = await client.resolve(ref);
      if (kind !== 'value' && kind !== 'secret') throw new SettingsError(400, 'VALUE_REFUSED', `a ${kind} reference is not edited here`);
      const written = await client.put({ ref, expectedRevision: revision, reason: `registry: ${by}`.slice(0, 200), ...(kind === 'secret' ? { secret: value } : { binding: { value } }) });
      return { service, name, revision: written?.revision ?? revision + 1 };
    }),
  };
}

/**
 * A client per call. The library keeps what it has read for the reference's lifetime, so a shared one shows a value
 * from before a save and then refuses the next save as out of date.
 */
export function uncached(make) {
  const call = (method) => async (...args) => {
    const client = make();
    try { return await client[method](...args); } finally { await client.close(); }
  };
  return Object.fromEntries(['list', 'resolve', 'get', 'put'].map((method) => [method, call(method)]));
}

/** From the environment, or null when no key is configured: then there is no settings page at all. */
export async function settingsFromEnv(env = process.env) {
  const url = env.RESOLVER_URL?.trim();
  const apiKey = env.RESOLVER_API_KEY?.trim();
  if (!url || !apiKey) return null;
  const { ResolverClient } = await import('@appport/resolver-client');
  const directory = env.BOUNDRY_INTEL_APPLY_DIR?.trim() || '/apply';
  return settingsFrom(uncached(() => new ResolverClient({ url, apiKey, live: false, maxStaleSeconds: 0 })), existsSync(`${directory}/requests`) ? applyThrough(directory) : null);
}
