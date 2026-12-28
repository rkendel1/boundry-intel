#!/usr/bin/env node
/**
 * `knowledge` — ingest repositories into Boundry knowledge and ask it questions, against a local FeltDB.
 *
 *   node scripts/knowledge.mjs ingest  --dir <git checkout> --repository <owner>/<name> [--rev HEAD] [--ref main]
 *   node scripts/knowledge.mjs sync    --config <sources.json>
 *   node scripts/knowledge.mjs artifact --package <name>@<version> --repository <owner>/<name> [--package-dir <dir>]
 *   node scripts/knowledge.mjs test-run --dir <clean checkout> --repository <owner>/<name> [-- <node --test arguments>]
 *   node scripts/knowledge.mjs coverage [--repository <owner>/<name>] [--config <sources.json>]
 *   node scripts/knowledge.mjs snapshots [--repository <owner>/<name>]
 *   node scripts/knowledge.mjs context "<question>" [--repository r] [--commit c] [--limit 8] [--json]
 *
 * Which store: `--data <dir>` (default `.knowledge/`, or BOUNDRY_KNOWLEDGE_DATA) with `--namespace` (default
 * `boundry-intel`) for a store of your own; or `--service-store` for **the running service's store**, resolved by the
 * service's own configuration (`resolveRuntimeConfig`, from the same environment): inside the service's container,
 * `docker exec boundry-intel node scripts/knowledge.mjs --service-store …` writes exactly where the service reads.
 * Only a local (embedded) store can be written this way; a managed authority is refused. Source checkouts for excerpts
 * come from `--config` (see config/knowledge-sources.example.json), BOUNDRY_INTEL_KNOWLEDGE_SOURCES, or, for `ingest`,
 * `--dir`.
 *
 * Deterministic: it reads git and the local store, and calls no model. Only `artifact` uses the network (the npm
 * registry), and it verifies every tarball against the registry's integrity before reading it.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { createFeltDB } from '@feltdb/core';

import { prepare } from '../src/application.mjs';
import { resolveRuntimeConfig } from '../src/config.mjs';
import { KnowledgeReader, KnowledgeStore, ingestArtifact, ingestRepository, renderContext, repositoryIdOf, runAndRecordTests } from '../src/knowledge/index.mjs';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    data: { type: 'string', default: process.env.BOUNDRY_KNOWLEDGE_DATA ?? '.knowledge' },
    namespace: { type: 'string', default: 'boundry-intel' },
    'service-store': { type: 'boolean', default: false },
    dir: { type: 'string' },
    repository: { type: 'string' },
    rev: { type: 'string', default: 'HEAD' },
    ref: { type: 'string' },
    commit: { type: 'string' },
    config: { type: 'string', default: process.env.BOUNDRY_INTEL_KNOWLEDGE_SOURCES },
    package: { type: 'string' },
    'package-dir': { type: 'string', default: '' },
    limit: { type: 'string', default: '8' },
    json: { type: 'boolean', default: false },
  },
});
const [command, ...rest] = positionals;

const sources = values.config ? JSON.parse(readFileSync(values.config, 'utf8')) : { repositories: [] };
const configDir = values.config ? resolve(values.config, '..') : process.cwd();
const dirs = new Map(sources.repositories.map((r) => [repositoryIdOf(r), resolve(configDir, r.dir)]));
if (values.dir && values.repository) {
  const [owner, name] = values.repository.split('/');
  dirs.set(repositoryIdOf({ owner, name }), resolve(values.dir));
}

/** The store to open: the service's own (resolved as the service resolves it), or an explicit local one. */
function storeLocation() {
  if (!values['service-store']) return { path: resolve(values.data), namespace: values.namespace };
  const { storage } = resolveRuntimeConfig(process.env);
  if (storage.mode !== 'local' || !storage.path) throw new Error(`--service-store writes only to a local (embedded) store; the service is configured for "${storage.mode}"`);
  return { path: storage.path, namespace: storage.namespace };
}
const location = storeLocation();
const db = createFeltDB({ mode: 'local', namespace: location.namespace, path: location.path, access: 'shared' });
try {
  await prepare(db);
  const store = new KnowledgeStore(db);
  const reader = new KnowledgeReader(store, { sourceDir: (id) => dirs.get(id) ?? null, expected: async () => sources.repositories.map((r) => repositoryIdOf(r)) });
  const print = (o) => process.stdout.write(`${typeof o === 'string' ? o : JSON.stringify(o, null, 2)}\n`);

  if (command === 'ingest') {
    if (!values.dir || !values.repository) throw new Error('ingest needs --dir and --repository <owner>/<name>');
    const [owner, name] = values.repository.split('/');
    const r = await ingestRepository(store, { dir: resolve(values.dir), repository: { owner, name }, rev: values.rev, ref: values.ref ?? null });
    print({ status: r.status, snapshotId: r.snapshot.snapshotId, ...r.stats });
  } else if (command === 'sync') {
    // One repository failing does not stop the others. Each attempt is recorded (coverage shows it); any failure makes
    // the exit code non-zero, so a scheduler sees it.
    for (const r of sources.repositories) {
      try {
        const out = await ingestRepository(store, { dir: resolve(configDir, r.dir), repository: r, rev: r.rev ?? 'HEAD', ref: r.ref ?? null });
        print({ repository: `${r.owner}/${r.name}`, status: out.status, snapshotId: out.snapshot.snapshotId, ...out.stats });
      } catch (error) {
        print({ repository: `${r.owner}/${r.name}`, status: 'failed', error: String(error?.message ?? error).slice(0, 300) });
        process.exitCode = 1;
      }
    }
  } else if (command === 'artifact') {
    const at = values.package?.lastIndexOf('@') ?? -1;
    if (!values.package || at <= 0 || !values.repository) throw new Error('artifact needs --package <name>@<version> and --repository <owner>/<name>');
    const [owner, name] = values.repository.split('/');
    const r = await ingestArtifact(store, { packageName: values.package.slice(0, at), version: values.package.slice(at + 1), repository: { owner, name }, packageDir: values['package-dir'] });
    print({ status: r.status, artifactId: r.artifact.artifactId, publishedAt: r.artifact.publishedAt, files: r.artifact.fileCount, packageDir: r.artifact.packageDir });
  } else if (command === 'test-run') {
    if (!values.dir || !values.repository) throw new Error('test-run needs --dir <clean checkout> and --repository <owner>/<name>');
    const [owner, name] = values.repository.split('/');
    const { run, results } = await runAndRecordTests(store, { dir: resolve(values.dir), repository: { owner, name }, args: rest });
    print({ runId: run.runId, commit: run.commit, command: run.command, exitCode: run.exitCode, counts: run.counts, droppedResults: run.droppedResults, results: results.length });
  } else if (command === 'coverage') {
    print(await reader.coverage({ repository: values.repository }));
  } else if (command === 'snapshots') {
    print({
      snapshots: (await reader.snapshots({ repository: values.repository })).map(({ snapshotId, status, committedAt, fileCount, unitCount, ingestedAt }) => ({ snapshotId, status, committedAt, fileCount, unitCount, ingestedAt })),
      artifacts: await reader.artifacts({ repository: values.repository }),
    });
  } else if (command === 'context') {
    const question = rest.join(' ');
    if (!question) throw new Error('context needs a question');
    const ctx = await reader.context({ question, repository: values.repository, commit: values.commit, limit: Number(values.limit) });
    print(values.json ? ctx : renderContext(ctx));
  } else {
    print('usage: knowledge <ingest|sync|artifact|test-run|coverage|snapshots|context> … (see the header of scripts/knowledge.mjs)');
    process.exitCode = 64;
  }
} finally {
  await db.close();
}
