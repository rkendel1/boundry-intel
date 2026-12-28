/**
 * The durable half of Boundry knowledge, on the one Boundry Intel FeltDB application contract.
 *
 * | Collection             | One per                                   | Holds                                                     |
 * |------------------------|-------------------------------------------|-----------------------------------------------------------|
 * | `knowledge_snapshots`  | (repository, commit)                      | that a commit was ingested completely, by which extractor |
 * | `knowledge_files`      | (snapshot, path)                          | the path → blob map of that commit (indexable files only) |
 * | `knowledge_units`      | (repository, path, blob, extractor, n)    | located, extracted statements about one blob              |
 * | `knowledge_artifacts`  | (registry, package, version)              | a published release: integrity, where it maps in the repo |
 * | `knowledge_artifact_files` | (artifact, path)                      | each shipped file's git-style blob id and identifiers     |
 * | `knowledge_test_runs`  | one recorded test execution               | repository, commit, command, environment, times, counts   |
 * | `knowledge_test_results` | (run, file, line, name)                 | one test's outcome in that run                            |
 * | `knowledge_ingestions` | one ingestion attempt                     | started, finished, status (ingested/unchanged/failed)     |
 *
 * **Test results are execution evidence, tied to a commit.** A run is recorded only from a clean checkout, with the
 * command, the environment and each test's identity (file, line, name) and status. Nothing promotes "a test names it"
 * to "it passed" without such a run at the same commit.
 *
 * **Attempts are recorded, successes and failures alike**, so coverage and freshness are observed facts: what was
 * tried, when, and how it ended — not an inference from a command that once exited 0.
 *
 * **Release is evidence of its own kind.** A repository commit says what is implemented; a published artifact says what
 * shipped. Artifact files are recorded by blob id (the same id git gives the same bytes), so "this file shipped in
 * version V exactly as it is in this commit" is a comparison of two ids, not an inference. No artifact content is
 * stored; for code files, the bounded set of identifiers it names is kept, as for repository files.
 *
 * **Git stays the authority for content.** A unit names its blob and line range; its signature and summary are short,
 * bounded derivations; excerpts are read from the git object when asked for. A snapshot is written last, after every
 * file and unit it covers, so a snapshot that exists is complete, and an interrupted ingestion leaves no snapshot.
 *
 * **Incremental by construction.** Units are keyed by the blob, not the commit: a new commit re-extracts only the files
 * whose blob changed, and every unchanged file's units are reused as they are. History is kept: units of an earlier
 * blob are never deleted, so an earlier snapshot can still be answered exactly as it was.
 */
import { field } from '@feltdb/core';
import { digestOf } from '@appport/protocol';

export const KNOWLEDGE_COLLECTIONS = Object.freeze({
  snapshots: 'knowledge_snapshots',
  files: 'knowledge_files',
  units: 'knowledge_units',
  artifacts: 'knowledge_artifacts',
  artifactFiles: 'knowledge_artifact_files',
  testRuns: 'knowledge_test_runs',
  testResults: 'knowledge_test_results',
  ingestions: 'knowledge_ingestions',
});

const optional = (make) => make({ required: false, nullable: true });
const required = (make) => make({ required: true });

export const KNOWLEDGE_COLLECTION_SPEC = Object.freeze({
  [KNOWLEDGE_COLLECTIONS.snapshots]: {
    fields: {
      snapshotId: required(field.string),
      repositoryId: required(field.string),
      ref: optional(field.string),
      commit: required(field.string),
      committedAt: required(field.string),
      subject: optional(field.string),
      extractorVersion: required(field.string),
      fileCount: required(field.integer),
      unitCount: required(field.integer),
      filesDigest: required(field.string),
      locator: required(field.string),
      ingestedAt: required(field.string),
      ingestedBy: required(field.string),
    },
    unique: [['snapshotId']],
    indexes: [
      { name: 'snapshots_by_id', fields: ['snapshotId'] },
      { name: 'snapshots_by_repository', fields: ['repositoryId'] },
    ],
  },
  [KNOWLEDGE_COLLECTIONS.files]: {
    fields: {
      snapshotId: required(field.string),
      path: required(field.string),
      blob: required(field.string),
      role: required(field.string),
      size: required(field.integer),
      fileKey: required(field.string),
    },
    indexes: [{ name: 'files_by_snapshot', fields: ['snapshotId'] }],
  },
  [KNOWLEDGE_COLLECTIONS.units]: {
    fields: {
      fileKey: required(field.string),
      ordinal: required(field.integer),
      repositoryId: required(field.string),
      path: required(field.string),
      blob: required(field.string),
      extractorVersion: required(field.string),
      role: required(field.string),
      kind: required(field.string),
      name: required(field.string),
      lineStart: required(field.integer),
      lineEnd: required(field.integer),
      signature: required(field.string),
      summary: required(field.string),
      exported: required(field.boolean),
      attributes: optional(field.json),
    },
    indexes: [
      { name: 'units_by_file', fields: ['fileKey'] },
      { name: 'units_by_repository', fields: ['repositoryId'] },
    ],
  },
  [KNOWLEDGE_COLLECTIONS.artifacts]: {
    fields: {
      artifactId: required(field.string),
      registry: required(field.string),
      packageName: required(field.string),
      version: required(field.string),
      integrity: required(field.string),
      tarball: required(field.string),
      publishedAt: optional(field.string),
      repositoryId: required(field.string),
      packageDir: required(field.string),
      fileCount: required(field.integer),
      fetchedAt: required(field.string),
      fetchedBy: required(field.string),
    },
    unique: [['artifactId']],
    indexes: [
      { name: 'artifacts_by_id', fields: ['artifactId'] },
      { name: 'artifacts_by_repository', fields: ['repositoryId'] },
    ],
  },
  [KNOWLEDGE_COLLECTIONS.artifactFiles]: {
    fields: {
      artifactId: required(field.string),
      path: required(field.string),
      blob: required(field.string),
      size: required(field.integer),
      identifiers: optional(field.json),
    },
    indexes: [{ name: 'artifact_files_by_artifact', fields: ['artifactId'] }],
  },
  [KNOWLEDGE_COLLECTIONS.testRuns]: {
    fields: {
      runId: required(field.string),
      repositoryId: required(field.string),
      commit: required(field.string),
      command: required(field.string),
      reporter: required(field.string),
      environment: required(field.json),
      startedAt: required(field.string),
      finishedAt: required(field.string),
      exitCode: optional(field.integer),
      counts: required(field.json),
      droppedResults: required(field.integer),
      recordedAt: required(field.string),
      recordedBy: required(field.string),
    },
    unique: [['runId']],
    indexes: [
      { name: 'test_runs_by_id', fields: ['runId'] },
      { name: 'test_runs_by_repository', fields: ['repositoryId'] },
    ],
  },
  [KNOWLEDGE_COLLECTIONS.testResults]: {
    fields: {
      runId: required(field.string),
      file: required(field.string),
      line: optional(field.integer),
      name: required(field.string),
      nesting: required(field.integer),
      status: required(field.string),
      durationMs: optional(field.number),
    },
    indexes: [{ name: 'test_results_by_run', fields: ['runId'] }],
  },
  [KNOWLEDGE_COLLECTIONS.ingestions]: {
    fields: {
      attemptId: required(field.string),
      repositoryId: required(field.string),
      rev: required(field.string),
      commit: optional(field.string),
      startedAt: required(field.string),
      finishedAt: required(field.string),
      status: required(field.string),
      snapshotId: optional(field.string),
      error: optional(field.string),
      extracted: optional(field.integer),
      reused: optional(field.integer),
    },
    indexes: [{ name: 'ingestions_by_repository', fields: ['repositoryId'] }],
  },
});

const PAGE = 1000;
const hex = (parts, n = 32) => digestOf(parts).slice('sha256:'.length, 'sha256:'.length + n);

/** The registry-style id of a repository on a host, e.g. `repository:github.com/rkendel1/feltkit`. */
export const repositoryIdOf = ({ host = 'github.com', owner, name }) => `repository:${host}/${owner}/${name}`;
/** `knowledge-snapshot:<host>/<owner>/<name>@<commit>`. */
export const snapshotIdOf = (repositoryId, commit) => `knowledge-snapshot:${repositoryId.slice('repository:'.length)}@${commit}`;
/** The key shared by every unit extracted from one blob at one path by one extractor. */
export const fileKeyOf = (repositoryId, path, blob, extractorVersion) => `kf_${hex([repositoryId, path, blob, extractorVersion])}`;
const snapshotKey = (snapshotId) => `ks_${hex([snapshotId])}`;
const fileRecordKey = (snapshotId, path) => `kp_${hex([snapshotId, path])}`;
const unitKey = (fileKey, ordinal) => `ku_${hex([fileKey, ordinal])}`;
const artifactKey = (artifactId) => `ka_${hex([artifactId])}`;
const artifactFileKey = (artifactId, path) => `kaf_${hex([artifactId, path])}`;
const testRunKey = (runId) => `ktr_${hex([runId])}`;
const testResultKey = (runId, i) => `kts_${hex([runId, i])}`;
const ingestionKey = (attemptId) => `kin_${hex([attemptId])}`;
/** `npm:<package>@<version>`. */
export const artifactIdOf = (registry, packageName, version) => `${registry}:${packageName}@${version}`;

async function findAll(db, collection, where, max = 200_000) {
  const conditions = Object.entries(where).map(([name, eq]) => ({ field: name, eq }));
  const found = [];
  let cursor;
  while (found.length < max) {
    const page = await db.query({ collection, where: conditions, limit: PAGE, ...(cursor ? { cursor } : {}) });
    found.push(...page.records.filter((r) => Object.entries(where).every(([k, v]) => r[k] === v)));
    if (page.exhausted || !page.nextCursor || page.records.length === 0) break;
    cursor = page.nextCursor;
  }
  return found;
}

/** What readers get: the stored fields, never FeltDB's own record id or version. */
const strip = ({ __version, __id, id, ...rest }) => rest;

export class KnowledgeStore {
  #db;
  #now;

  constructor(db, { now = () => new Date() } = {}) {
    this.#db = db;
    this.#now = now;
  }

  get db() {
    return this.#db;
  }

  now() {
    return this.#now();
  }

  /** Whether units for (path, blob, extractor) are already stored: the reuse test of incremental ingestion. */
  async hasFile(fileKey) {
    const page = await this.#db.query({ collection: KNOWLEDGE_COLLECTIONS.units, where: [{ field: 'fileKey', eq: fileKey }], limit: 1 });
    return page.records.some((r) => r.fileKey === fileKey);
  }

  /** Stores every unit of one extracted file in one transaction: a file's units are all there or none are. */
  async putFileUnits({ fileKey, repositoryId, path, blob, extractorVersion, role, units, identifiers }) {
    await this.#db.transaction(async (tx) => {
      const c = tx.collection(KNOWLEDGE_COLLECTIONS.units);
      units.forEach((u, ordinal) => {
        const attributes = {};
        if (u.facts) attributes.facts = u.facts;
        if (u.mentions?.length) attributes.mentions = u.mentions;
        if (u.versionClaims?.length) attributes.versionClaims = u.versionClaims;
        if (u.kind === 'file' && identifiers?.length) attributes.identifiers = identifiers;
        c.insert(
          {
            fileKey, ordinal, repositoryId, path, blob, extractorVersion, role,
            kind: u.kind, name: u.name, lineStart: u.lineStart, lineEnd: u.lineEnd,
            signature: u.signature ?? '', summary: u.summary ?? '', exported: Boolean(u.exported),
            attributes: Object.keys(attributes).length ? attributes : null,
          },
          unitKey(fileKey, ordinal),
          { requireAbsent: true },
        );
      });
    });
  }

  async getSnapshot(snapshotId) {
    const r = await this.#db.collection(KNOWLEDGE_COLLECTIONS.snapshots).get(snapshotKey(snapshotId));
    return r ? strip(r) : null;
  }

  /**
   * Writes the file map and then the snapshot record. Files first, snapshot last: the snapshot's existence is the
   * completeness marker. Files are written in bounded transactions; a crash between them leaves orphan file rows under
   * a snapshot id that does not exist, which a retry overwrites idempotently and no reader ever sees.
   */
  async putSnapshot(snapshot, files, { replaces = null } = {}) {
    for (let i = 0; i < files.length; i += 500) {
      await this.#db.transaction(async (tx) => {
        const c = tx.collection(KNOWLEDGE_COLLECTIONS.files);
        for (const f of files.slice(i, i + 500)) c.set(fileRecordKey(snapshot.snapshotId, f.path), { snapshotId: snapshot.snapshotId, ...f });
      });
    }
    // A new snapshot is inserted once. A snapshot re-extracted by a newer extractor replaces the record it read, under
    // compare-and-set on that record's version: a concurrent writer is refused, never silently overwritten.
    await this.#db.transaction(async (tx) => {
      const c = tx.collection(KNOWLEDGE_COLLECTIONS.snapshots);
      if (replaces) c.set(snapshotKey(snapshot.snapshotId), snapshot, { expectedVersion: replaces.__version });
      else c.insert(snapshot, snapshotKey(snapshot.snapshotId), { requireAbsent: true });
    });
  }

  /** The stored snapshot record with its FeltDB version, for compare-and-set replacement. */
  async getSnapshotRecord(snapshotId) {
    return (await this.#db.collection(KNOWLEDGE_COLLECTIONS.snapshots).get(snapshotKey(snapshotId))) ?? null;
  }

  /**
   * Every complete snapshot, optionally of one repository, newest commit first. Commit times can tie (commits made in
   * the same second); then the later ingestion comes first, and only then the snapshot id, so "current" never depends on
   * a hash. Ancestry is not consulted: a tie between unrelated commits is decided by ingestion order.
   */
  async listSnapshots({ repositoryId } = {}) {
    const rows = await findAll(this.#db, KNOWLEDGE_COLLECTIONS.snapshots, repositoryId ? { repositoryId } : {}, 10_000);
    const desc = (x, y) => (x < y ? 1 : x > y ? -1 : 0);
    return rows.map(strip).sort((a, b) => desc(a.committedAt, b.committedAt) || desc(a.ingestedAt, b.ingestedAt) || (a.snapshotId < b.snapshotId ? -1 : 1));
  }

  async filesOf(snapshotId) {
    return (await findAll(this.#db, KNOWLEDGE_COLLECTIONS.files, { snapshotId })).map(strip).sort((a, b) => (a.path < b.path ? -1 : 1));
  }

  async getArtifact(artifactId) {
    const r = await this.#db.collection(KNOWLEDGE_COLLECTIONS.artifacts).get(artifactKey(artifactId));
    return r ? strip(r) : null;
  }

  /** Files first, the artifact record last: as with snapshots, the record's existence is the completeness marker. */
  async putArtifact(artifact, files) {
    for (let i = 0; i < files.length; i += 500) {
      await this.#db.transaction(async (tx) => {
        const c = tx.collection(KNOWLEDGE_COLLECTIONS.artifactFiles);
        for (const f of files.slice(i, i + 500)) c.set(artifactFileKey(artifact.artifactId, f.path), { artifactId: artifact.artifactId, ...f });
      });
    }
    await this.#db.transaction(async (tx) => {
      tx.collection(KNOWLEDGE_COLLECTIONS.artifacts).insert(artifact, artifactKey(artifact.artifactId), { requireAbsent: true });
    });
  }

  /** Every complete artifact, optionally of one repository, newest publication first. */
  async listArtifacts({ repositoryId } = {}) {
    const rows = await findAll(this.#db, KNOWLEDGE_COLLECTIONS.artifacts, repositoryId ? { repositoryId } : {}, 10_000);
    return rows.map(strip).sort((a, b) => ((a.publishedAt ?? '') < (b.publishedAt ?? '') ? 1 : (a.publishedAt ?? '') > (b.publishedAt ?? '') ? -1 : a.artifactId < b.artifactId ? -1 : 1));
  }

  async artifactFiles(artifactId) {
    return (await findAll(this.#db, KNOWLEDGE_COLLECTIONS.artifactFiles, { artifactId })).map(strip);
  }

  /** Results first, the run record last: a run that exists is complete. */
  async putTestRun(run, results) {
    for (let i = 0; i < results.length; i += 500) {
      await this.#db.transaction(async (tx) => {
        const c = tx.collection(KNOWLEDGE_COLLECTIONS.testResults);
        results.slice(i, i + 500).forEach((r, k) => c.set(testResultKey(run.runId, i + k), { runId: run.runId, ...r }));
      });
    }
    await this.#db.transaction(async (tx) => {
      tx.collection(KNOWLEDGE_COLLECTIONS.testRuns).insert(run, testRunKey(run.runId), { requireAbsent: true });
    });
  }

  /** Complete test runs, optionally of one repository, newest finish first. */
  async listTestRuns({ repositoryId } = {}) {
    const rows = await findAll(this.#db, KNOWLEDGE_COLLECTIONS.testRuns, repositoryId ? { repositoryId } : {}, 10_000);
    return rows.map(strip).sort((a, b) => (a.finishedAt < b.finishedAt ? 1 : a.finishedAt > b.finishedAt ? -1 : a.runId < b.runId ? -1 : 1));
  }

  async testResults(runId) {
    return (await findAll(this.#db, KNOWLEDGE_COLLECTIONS.testResults, { runId })).map(strip);
  }

  /** One ingestion attempt, written when it ends, whatever its outcome. */
  async recordIngestion(attempt) {
    await this.#db.transaction(async (tx) => {
      tx.collection(KNOWLEDGE_COLLECTIONS.ingestions).insert(attempt, ingestionKey(attempt.attemptId), { requireAbsent: true });
    });
  }

  /** Ingestion attempts, optionally of one repository, newest first. */
  async listIngestions({ repositoryId } = {}) {
    const rows = await findAll(this.#db, KNOWLEDGE_COLLECTIONS.ingestions, repositoryId ? { repositoryId } : {}, 50_000);
    return rows.map(strip).sort((a, b) => (a.finishedAt < b.finishedAt ? 1 : a.finishedAt > b.finishedAt ? -1 : a.attemptId < b.attemptId ? -1 : 1));
  }

  /** Every unit that belongs to a snapshot: the units of exactly the (path, blob) pairs its file map names. */
  async unitsOf(snapshot) {
    const files = await this.filesOf(snapshot.snapshotId);
    const keys = new Set(files.map((f) => f.fileKey));
    const all = await findAll(this.#db, KNOWLEDGE_COLLECTIONS.units, { repositoryId: snapshot.repositoryId });
    return { files, units: all.filter((u) => keys.has(u.fileKey)).map(strip) };
  }
}
