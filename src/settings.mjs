/**
 * Managing the stack's settings from the operations view. Resolver stays the authority: nothing is copied into the
 * registry's store, cached or logged here. This reads the per-service variable lists (`ref://prod/vars/<service>`) and
 * replaces the value behind one of them.
 *
 * The key needs `read` and `write` on `ref://prod/*` and no `reveal`, so a secret can be replaced and never read back.
 */
const PREFIX = 'ref://prod/';
const VARS = `${PREFIX}vars/`;
const SERVICE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MAX_VALUE = 16 * 1024;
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

export function settingsFrom(client) {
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
  const guard = async (work) => { try { return await work(); } catch (error) { throw translated(error); } };

  return {
    services: () => guard(async () => ({ services: (await client.list(VARS)).refs.map((r) => r.ref.slice(VARS.length)).filter((s) => SERVICE.test(s)).sort() })),
    variables: (service) => guard(async () => ({ service, variables: (await Promise.all((await entriesOf(service)).map(([name, ref]) => describe(name, ref)))).sort((a, b) => a.name.localeCompare(b.name)) })),
    change: ({ service, name, value, revision, by }) => guard(async () => {
      if (typeof value !== 'string' || value === '' || value.length > MAX_VALUE || /[\r\n\0]/.test(value)) throw new SettingsError(400, 'VALUE_REFUSED', 'the new value must be one line of text');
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

/** From the environment, or null when no key is configured: then there is no settings page at all. */
export async function settingsFromEnv(env = process.env) {
  const url = env.RESOLVER_URL?.trim();
  const apiKey = env.RESOLVER_API_KEY?.trim();
  if (!url || !apiKey) return null;
  const { ResolverClient } = await import('@appport/resolver-client');
  return settingsFrom(new ResolverClient({ url, apiKey, live: false, maxStaleSeconds: 0 }));
}
