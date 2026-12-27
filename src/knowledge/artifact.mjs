/**
 * Release evidence: ingest one published package version (npm) as an artifact of a repository.
 *
 * 1. Read the registry's metadata for `<package>@<version>`: tarball URL, SRI integrity, publication time.
 * 2. Download the tarball and **verify its integrity before reading a byte of it**; a mismatch is refused.
 * 3. Untar (gzip + ustar, files only) and record each shipped file by its git-style blob id
 *    (`sha1("blob <size>\0" + bytes)`), so "this file shipped in V exactly as it is at commit C" is an id comparison.
 * 4. Store the file map, then the artifact record last (the completeness marker). Content is never stored; for code
 *    files the bounded identifier set is kept, so a symbol compiled into shipped JavaScript can still be recognised.
 *
 * `packageDir` says where the package lives in the repository (e.g. `packages/create`), which is how a shipped path
 * maps back to a repository path. Deterministic given the artifact; `fetch` is injectable for tests.
 */
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

import { identifiersOf } from './extract.mjs';
import { artifactIdOf, repositoryIdOf } from './store.mjs';

const REGISTRY = 'https://registry.npmjs.org';
const CODE = /\.(mjs|cjs|js|jsx|ts|tsx|mts|cts)$/;
const MAX_TARBALL = 64 * 1024 * 1024;

export class ArtifactError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'ArtifactError';
    this.code = code;
  }
}

/** The git blob id of some bytes: what `git hash-object` would print for them. */
export const gitBlobId = (bytes) => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

/** Checks bytes against a Subresource Integrity string (`sha512-<base64>`, possibly several, space-separated). */
export function verifyIntegrity(bytes, integrity) {
  const options = String(integrity ?? '').trim().split(/\s+/).filter(Boolean);
  const supported = options.filter((o) => /^(sha512|sha384|sha256)-/.test(o));
  if (supported.length === 0) return false;
  return supported.some((o) => {
    const [algorithm, expected] = [o.slice(0, o.indexOf('-')), o.slice(o.indexOf('-') + 1)];
    return createHash(algorithm).update(bytes).digest('base64') === expected;
  });
}

/** Regular files of a ustar archive: `[{ path, bytes }]`, with a leading `package/` (npm's root) removed. */
export function untar(tar) {
  const files = [];
  let at = 0;
  let longName = null;
  while (at + 512 <= tar.length) {
    const header = tar.subarray(at, at + 512);
    if (header.every((b) => b === 0)) break;
    const text = (from, len) => header.subarray(from, from + len).toString('utf8').replace(/\0.*$/s, '');
    const size = parseInt(text(124, 12).trim() || '0', 8);
    const type = text(156, 1) || '0';
    const prefix = text(345, 155);
    let name = longName ?? (prefix ? `${prefix}/${text(0, 100)}` : text(0, 100));
    longName = null;
    const body = tar.subarray(at + 512, at + 512 + size);
    if (type === 'L') longName = body.toString('utf8').replace(/\0.*$/s, '');
    else if (type === 'x') longName = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString('utf8'))?.[1] ?? null; // pax
    else if (type === '0' || type === '\0') {
      name = name.replace(/^\.?\/?/, '').replace(/^[^/]+\//, ''); // npm tarballs root everything under one directory
      if (name && !name.includes('..')) files.push({ path: name, bytes: body });
    }
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

/**
 * @param {import('./store.mjs').KnowledgeStore} store
 * @param {{ packageName: string, version: string, repository: { host?: string, owner: string, name: string }, packageDir?: string, fetch?: typeof fetch, registry?: string, fetchedBy?: string }} options
 * @returns {Promise<{ status: 'ingested' | 'unchanged', artifact: object }>}
 */
export async function ingestArtifact(store, { packageName, version, repository, packageDir = '', fetch: get = globalThis.fetch, registry = REGISTRY, fetchedBy = 'job:knowledge-artifact' }) {
  const artifactId = artifactIdOf('npm', packageName, version);
  const existing = await store.getArtifact(artifactId);
  if (existing) return { status: 'unchanged', artifact: existing };

  const encoded = packageName.startsWith('@') ? `@${encodeURIComponent(packageName.slice(1))}` : encodeURIComponent(packageName);
  const metaResponse = await get(`${registry}/${encoded}`, { headers: { accept: 'application/json' } });
  if (!metaResponse.ok) throw new ArtifactError(`${packageName}: registry answered ${metaResponse.status}`, 'ARTIFACT_NOT_FOUND');
  const meta = await metaResponse.json();
  const manifest = meta.versions?.[version];
  if (!manifest) throw new ArtifactError(`${packageName}@${version} is not published`, 'ARTIFACT_NOT_FOUND');
  const { tarball, integrity } = manifest.dist ?? {};
  if (!tarball || !integrity) throw new ArtifactError(`${packageName}@${version}: the registry gives no tarball or integrity`, 'ARTIFACT_UNVERIFIABLE');

  const tarResponse = await get(tarball);
  if (!tarResponse.ok) throw new ArtifactError(`${tarball}: ${tarResponse.status}`, 'ARTIFACT_NOT_FOUND');
  const gz = Buffer.from(await tarResponse.arrayBuffer());
  if (gz.length > MAX_TARBALL) throw new ArtifactError(`${packageName}@${version}: tarball larger than ${MAX_TARBALL} bytes`, 'ARTIFACT_TOO_LARGE');
  if (!verifyIntegrity(gz, integrity)) throw new ArtifactError(`${packageName}@${version}: tarball does not match the registry's integrity ${integrity.slice(0, 20)}…`, 'ARTIFACT_INTEGRITY');

  const files = untar(gunzipSync(gz))
    .map(({ path, bytes }) => ({ path, blob: gitBlobId(bytes), size: bytes.length, identifiers: CODE.test(path) ? identifiersOf(bytes.toString('utf8')) : null }))
    .sort((a, b) => (a.path < b.path ? -1 : 1));

  const artifact = {
    artifactId,
    registry: 'npm',
    packageName,
    version,
    integrity,
    tarball,
    publishedAt: meta.time?.[version] ? new Date(meta.time[version]).toISOString() : null,
    repositoryId: repositoryIdOf(repository),
    packageDir: packageDir.replace(/^\/+|\/+$/g, ''),
    fileCount: files.length,
    fetchedAt: store.now().toISOString(),
    fetchedBy,
  };
  await store.putArtifact(artifact, files);
  return { status: 'ingested', artifact };
}
