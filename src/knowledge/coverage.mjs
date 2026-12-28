/**
 * Coverage, freshness and conflicts of Boundry knowledge, as observed facts.
 *
 * Per repository: whether it is expected (named by the knowledge sources configuration or by a registry `repository`
 * record), its current snapshot (and whether that snapshot was made by an outdated extractor), the last ingestion
 * attempt and failures since the last success (from `knowledge_ingestions`, not inferred), and, when a local mirror is
 * configured, the mirror's head compared with the snapshot: which files changed since. Release artifacts and test runs
 * are listed with their commits. Missing: expected repositories with no snapshot.
 *
 * Conflicts across repositories: a package manifest in one current snapshot declares a dependency range that the version
 * declared by that package's manifest in another current snapshot does not satisfy. Ranges that cannot be read are
 * reported as unknown, never as conflicts.
 *
 * Read-only and deterministic for a given store and set of mirrors; reads git with `rev-parse`, `log` and `diff` only.
 */
import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { join } from 'node:path';

import { EXTRACTOR_VERSION } from './extract.mjs';
import { satisfies } from './semver.mjs';

const MAX_CHANGED = 50;

function gitOut(dir, args) {
  try {
    return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 }).trim();
  } catch {
    return null;
  }
}

/** The mirror's head for `ref` (or HEAD), its commit time, when it was last fetched, and what changed since `commit`. */
export function mirrorState(dir, { ref = null, commit = null } = {}) {
  const head = gitOut(dir, ['rev-parse', '--verify', '--quiet', `${ref ? `refs/remotes/origin/${ref}` : 'HEAD'}^{commit}`]) ?? (ref ? gitOut(dir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]) : null);
  if (!head) return { readable: false, reason: `the mirror at ${dir} has no ${ref ?? 'HEAD'} commit` };
  const headCommittedAt = gitOut(dir, ['log', '-1', '--format=%cI', head]);
  let fetchedAt = null;
  try { fetchedAt = statSync(join(gitOut(dir, ['rev-parse', '--git-dir']) ?? '', 'FETCH_HEAD')).mtime.toISOString(); } catch { /* never fetched */ }
  const state = { readable: true, head, headCommittedAt: headCommittedAt ? new Date(headCommittedAt).toISOString() : null, lastFetchedAt: fetchedAt };
  if (!commit) return state;
  if (head === commit) return { ...state, relation: 'same', changedFiles: 0, changed: [] };
  if (gitOut(dir, ['cat-file', '-t', commit]) !== 'commit') return { ...state, relation: 'unknown', reason: 'the snapshot commit is not in the mirror' };
  const ahead = gitOut(dir, ['merge-base', '--is-ancestor', commit, head]) !== null;
  const changed = (gitOut(dir, ['diff', '--name-only', commit, head]) ?? '').split('\n').filter(Boolean);
  return { ...state, relation: ahead ? 'mirror-ahead' : 'diverged', changedFiles: changed.length, changed: changed.slice(0, MAX_CHANGED) };
}

/** Cross-repository dependency conflicts among current snapshots' package manifests. */
export function dependencyConflicts(manifests) {
  // manifests: [{ repositoryId, commit, path, name, version, dependencies: ['name@range'], peerDependencies: [...] }]
  const byName = new Map();
  for (const m of manifests) if (m.version) (byName.get(m.name) ?? byName.set(m.name, []).get(m.name)).push(m);
  const conflicts = [];
  const unknown = [];
  for (const m of manifests) {
    for (const [kind, list] of [['dependency', m.dependencies], ['peerDependency', m.peerDependencies]]) {
      for (const spec of list ?? []) {
        const at = spec.lastIndexOf('@');
        if (at <= 0) continue;
        const name = spec.slice(0, at);
        const range = spec.slice(at + 1);
        for (const provider of byName.get(name) ?? []) {
          if (provider.repositoryId === m.repositoryId) continue; // a monorepo's own workspaces are not cross-repository
          const ok = satisfies(range, provider.version);
          const entry = { dependent: { repositoryId: m.repositoryId, commit: m.commit, path: m.path, package: m.name }, kind, dependency: name, range, provider: { repositoryId: provider.repositoryId, commit: provider.commit, path: provider.path, version: provider.version } };
          if (ok === false) conflicts.push(entry);
          else if (ok === null) unknown.push(entry);
        }
      }
    }
  }
  return { conflicts, unknown };
}

/**
 * @param {import('./retrieve.mjs').KnowledgeReader} reader
 * @param {import('./store.mjs').KnowledgeStore} store
 * @param {{ expected?: Iterable<string>, sourceDir?: (id: string) => string | null, refs?: Map<string, string> }} options
 */
export async function coverageReport(reader, store, { expected = [], sourceDir = () => null, refs = new Map(), repository = null } = {}) {
  const snapshots = await reader.snapshots();
  const attempts = await store.listIngestions();
  const artifacts = await store.listArtifacts();
  const runs = await store.listTestRuns();
  const ids = new Set([...expected, ...snapshots.map((s) => s.repositoryId), ...attempts.map((a) => a.repositoryId)]);
  const wanted = (id) => !repository || id === repository || id.endsWith(`/${repository}`) || id === `repository:github.com/${repository}`;
  const expectedSet = new Set(expected);
  const repositories = [];
  const manifests = [];
  for (const id of [...ids].filter(wanted).sort()) {
    const mine = snapshots.filter((s) => s.repositoryId === id);
    const current = mine.find((s) => s.status === 'current') ?? null;
    const tries = attempts.filter((a) => a.repositoryId === id);
    const lastSuccessIdx = tries.findIndex((a) => a.status !== 'failed');
    const dir = sourceDir(id);
    const mirror = dir ? mirrorState(dir, { ref: refs.get(id) ?? current?.ref ?? null, commit: current?.commit ?? null }) : null;
    const freshness = !current ? 'no-snapshot' : current.extractorVersion !== EXTRACTOR_VERSION ? 'extractor-outdated' : !mirror ? 'unknown-no-mirror' : !mirror.readable ? 'unknown-mirror-unreadable' : mirror.relation === 'same' ? 'current-with-mirror' : mirror.relation === 'mirror-ahead' ? 'behind-mirror' : mirror.relation === 'diverged' ? 'diverged-from-mirror' : 'unknown';
    repositories.push({
      repositoryId: id,
      expected: expectedSet.has(id),
      current: current ? { snapshotId: current.snapshotId, commit: current.commit, committedAt: current.committedAt, ingestedAt: current.ingestedAt, extractorVersion: current.extractorVersion, fileCount: current.fileCount, unitCount: current.unitCount } : null,
      historicalSnapshots: mine.filter((s) => s.status === 'historical').map((s) => ({ commit: s.commit, committedAt: s.committedAt })),
      freshness,
      mirror,
      lastAttempt: tries[0] ? { status: tries[0].status, rev: tries[0].rev, commit: tries[0].commit, finishedAt: tries[0].finishedAt, error: tries[0].error } : null,
      lastSuccessAt: lastSuccessIdx >= 0 ? tries[lastSuccessIdx].finishedAt : null,
      failuresSinceLastSuccess: lastSuccessIdx >= 0 ? lastSuccessIdx : tries.length,
      artifacts: artifacts.filter((a) => a.repositoryId === id).map((a) => ({ artifactId: a.artifactId, publishedAt: a.publishedAt })),
      testRuns: runs.filter((r) => r.repositoryId === id).map((r) => ({ runId: r.runId, commit: r.commit, atCurrentCommit: current ? r.commit === current.commit : false, finishedAt: r.finishedAt, counts: r.counts })),
    });
    if (current) {
      const units = (await store.unitsOf(current)).units.filter((u) => u.kind === 'package');
      for (const u of units) manifests.push({ repositoryId: id, commit: current.commit, path: u.path, name: u.name, version: u.attributes?.facts?.version ?? null, dependencies: u.attributes?.facts?.dependencies ?? [], peerDependencies: u.attributes?.facts?.peerDependencies ?? [] });
    }
  }
  const { conflicts, unknown } = dependencyConflicts(manifests);
  return {
    schema: 'boundry.coverage/1',
    extractorVersion: EXTRACTOR_VERSION,
    repositories,
    missing: repositories.filter((r) => r.expected && !r.current).map((r) => r.repositoryId),
    conflicts,
    unreadableRanges: unknown.length,
    limitations: [
      'Freshness compares the snapshot with the configured local mirror; how recent the mirror itself is, is its last fetch time, not the remote.',
      'Conflicts compare dependency ranges with the versions declared by manifests in other current snapshots; ranges that cannot be read (workspace:, file:, tags) are counted as unreadableRanges, not judged.',
    ],
  };
}
