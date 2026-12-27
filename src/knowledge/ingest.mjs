/**
 * Ingests one commit of one git repository into the knowledge store, incrementally.
 *
 * 1. Resolve the revision to a commit (git is the authority).
 * 2. If a complete snapshot of that commit by this extractor exists, answer `unchanged` and write nothing.
 * 3. List the tree; keep indexable files (`isIndexable`).
 * 4. For each file, its units are keyed by (repository, path, blob, extractor). If they are stored, reuse them; if not,
 *    read the blob from git, extract, and store the file's units in one transaction.
 * 5. Write the snapshot's file map, then the snapshot record last, as the completeness marker.
 *
 * Deterministic: no model, no network, no clock except `ingestedAt` (taken from the store's clock).
 */
import { digestOf } from '@appport/protocol';

import { EXTRACTOR_VERSION, extractFile, isIndexable, roleOf } from './extract.mjs';
import { listTree, readBlobs, resolveCommit } from './git.mjs';
import { fileKeyOf, repositoryIdOf, snapshotIdOf } from './store.mjs';

const BATCH = 200;

/**
 * @param {import('./store.mjs').KnowledgeStore} store
 * @param {{ dir: string, repository: { host?: string, owner: string, name: string }, rev?: string, ref?: string, ingestedBy?: string }} options
 * @returns {Promise<{ status: 'ingested' | 'unchanged', snapshot: object, stats: object }>}
 */
export async function ingestRepository(store, { dir, repository, rev = 'HEAD', ref = null, ingestedBy = 'job:knowledge-ingest' }) {
  const started = Date.now();
  const repositoryId = repositoryIdOf(repository);
  const { commit, committedAt, subject } = await resolveCommit(dir, rev);
  const snapshotId = snapshotIdOf(repositoryId, commit);

  const existing = await store.getSnapshot(snapshotId);
  if (existing && existing.extractorVersion === EXTRACTOR_VERSION) {
    return { status: 'unchanged', snapshot: existing, stats: { files: existing.fileCount, units: existing.unitCount, extracted: 0, reused: existing.fileCount, ms: Date.now() - started } };
  }

  const tree = (await listTree(dir, commit)).filter((f) => isIndexable(f.path, f.size));
  const files = [];
  const pending = [];
  for (const f of tree) {
    const fileKey = fileKeyOf(repositoryId, f.path, f.blob, EXTRACTOR_VERSION);
    files.push({ ...f, fileKey });
    if (!(await store.hasFile(fileKey))) pending.push({ ...f, fileKey });
  }

  let unitCount;
  let extractedUnits = 0;
  for (let i = 0; i < pending.length; i += BATCH) {
    const batch = pending.slice(i, i + BATCH);
    const texts = await readBlobs(dir, batch.map((f) => f.blob));
    for (const f of batch) {
      const text = texts.get(f.blob);
      if (text === undefined) throw new Error(`git: blob ${f.blob} (${f.path}) is not in ${dir}`);
      const { role, units, identifiers } = extractFile(f.path, text);
      await store.putFileUnits({ fileKey: f.fileKey, repositoryId, path: f.path, blob: f.blob, extractorVersion: EXTRACTOR_VERSION, role, units, identifiers });
      f.role = role;
      extractedUnits += units.length;
    }
  }

  // The file map carries each file's role; reused files take it from the path rule, which is what produced it.
  const fileRows = files.map((f) => ({ path: f.path, blob: f.blob, size: f.size, role: f.role ?? roleOf(f.path), fileKey: f.fileKey }));
  unitCount = await countUnits(store, repositoryId, new Set(fileRows.map((f) => f.fileKey)));

  const host = repository.host ?? 'github.com';
  const snapshot = {
    snapshotId,
    repositoryId,
    ref,
    commit,
    committedAt,
    subject: subject?.slice(0, 300) ?? null,
    extractorVersion: EXTRACTOR_VERSION,
    fileCount: fileRows.length,
    unitCount,
    filesDigest: digestOf(fileRows.map((f) => [f.path, f.blob])),
    locator: host === 'github.com' ? `https://github.com/${repository.owner}/${repository.name}/tree/${commit}` : `${host}/${repository.owner}/${repository.name}@${commit}`,
    ingestedAt: store.now().toISOString(),
    ingestedBy,
  };
  await store.putSnapshot(snapshot, fileRows);
  return {
    status: 'ingested',
    snapshot,
    stats: { files: fileRows.length, extracted: pending.length, reused: fileRows.length - pending.length, units: unitCount, extractedUnits, ms: Date.now() - started },
  };
}

async function countUnits(store, repositoryId, keys) {
  let n = 0;
  let cursor;
  for (;;) {
    const page = await store.db.query({ collection: 'knowledge_units', where: [{ field: 'repositoryId', eq: repositoryId }], limit: 1000, ...(cursor ? { cursor } : {}) });
    for (const r of page.records) if (r.repositoryId === repositoryId && keys.has(r.fileKey)) n += 1;
    if (page.exhausted || !page.nextCursor || page.records.length === 0) break;
    cursor = page.nextCursor;
  }
  return n;
}
