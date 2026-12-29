/**
 * The deployable entry point: `node src/main.mjs`.
 *
 * It does four things in this order, and the order is the whole point.
 *
 * 1. Resolve the configuration. A production process with no durable storage configured exits here, before a port is
 *    bound, with the problems named. It never reaches a state where it could accept an event it cannot keep.
 * 2. Open the FeltDB the configuration names.
 * 3. Check that the store is usable, and say so in the log. On a managed authority this is where an unpublished or
 *    unpromoted contract shows up, because the authority refuses data calls until its contract is active.
 * 4. Listen.
 *
 * Readiness is re-checked on every `/ready` request rather than cached, so a process whose authority goes away stops
 * reporting itself ready without needing to be restarted.
 */
import { settingsFromEnv } from './settings.mjs';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { createFeltDB } from '@feltdb/core';

import { prepare } from './application.mjs';

import { EventAcceptor } from './acceptance.mjs';
import { PublisherDirectory } from './publishers.mjs';
import { RegistryStore } from './store.mjs';
import { RegistryIngestor } from './ingestion.mjs';
import { IngestionMonitor, IntelInspector } from './inspection.mjs';
import { createIntelApplication } from './capabilities.mjs';
import { assertPersistentMount, describeConfig, resolveRuntimeConfig, ConfigurationError } from './config.mjs';
import { startIntelServer } from './server.mjs';
import { OperationsView } from './operations.mjs';
import { CollectionRuns } from './collections.mjs';
import { KnowledgeReader, KnowledgeStore, repositoryIdOf } from './knowledge/index.mjs';

/**
 * repositoryId → git checkout, from the optional knowledge sources file (config/knowledge-sources.example.json). An
 * unreadable or malformed file is a configuration error, reported like every other one, never a crash.
 */
export function knowledgeSourceDirs(file) {
  if (!file) return new Map();
  let repositories;
  try {
    ({ repositories } = JSON.parse(readFileSync(file, 'utf8')));
  } catch (error) {
    throw new ConfigurationError('the knowledge sources file cannot be read', { problems: [`BOUNDRY_INTEL_KNOWLEDGE_SOURCES (${file}): ${error.code ?? error.message}`] });
  }
  const bad = Array.isArray(repositories) ? repositories.filter((r) => !r || typeof r.owner !== 'string' || typeof r.name !== 'string' || typeof r.dir !== 'string') : null;
  if (!bad || bad.length) throw new ConfigurationError('the knowledge sources file is malformed', { problems: ['BOUNDRY_INTEL_KNOWLEDGE_SOURCES must hold { "repositories": [{ "owner", "name", "dir", "host"? }] }'] });
  return new Map(repositories.map((r) => [repositoryIdOf(r), resolve(dirname(file), r.dir)]));
}

/**
 * Whether the configured store can be used right now.
 *
 * It reads one event count, which is a real query against the real collections: it needs the contract to be active
 * and the credential to be accepted, so it fails exactly when a write would fail. It does not write, so a readiness
 * probe never leaves anything behind.
 */
export function storageReadiness(events) {
  return async () => {
    try {
      await events.count();
      return { ready: true };
    } catch (error) {
      return { ready: false, detail: `${error?.code ?? error?.name ?? 'UNKNOWN'}: ${String(error?.message ?? error).slice(0, 300)}` };
    }
  };
}

const log = (entry) => process.stdout.write(`${JSON.stringify(entry)}\n`);

export async function main() {
  let config;
  let sourceDirs;
  try {
    config = resolveRuntimeConfig(process.env);
    sourceDirs = knowledgeSourceDirs(config.knowledgeSources);
  } catch (error) {
    if (error instanceof ConfigurationError) {
      log({ event: 'configuration.invalid', problems: error.problems, at: new Date().toISOString() });
      process.exitCode = 78; // EX_CONFIG
      return null;
    }
    throw error;
  }

  let db;
  try {
    if (config.storage.embedded) {
      // Embedded FeltDB: the volume check comes before the database is opened, so nothing is ever written to a path
      // that would not survive. The contract is installed in-process (`prepare`), which is how a local store is governed.
      let mountinfo;
      try {
        mountinfo = readFileSync('/proc/self/mountinfo', 'utf8');
      } catch (error) {
        throw new ConfigurationError('cannot verify the embedded store is on a persistent volume', { problems: [`/proc/self/mountinfo is unreadable (${error.code}); embedded storage is only supported on Linux with a mounted volume.`] });
      }
      assertPersistentMount(config.storage.path, mountinfo);
      db = createFeltDB({ mode: 'local', namespace: config.storage.namespace, path: config.storage.path, access: 'shared' });
      await prepare(db);
    } else {
      db = createFeltDB();
    }
  } catch (error) {
    if (error instanceof ConfigurationError) {
      log({ event: 'configuration.invalid', problems: error.problems, at: new Date().toISOString() });
      process.exitCode = 78;
      return null;
    }
    throw error;
  }
  const publishers = new PublisherDirectory(db);
  const events = new EventAcceptor(db, publishers);
  const readiness = storageReadiness(events);
  const store = new RegistryStore(db);
  const registry = new RegistryIngestor(db, store);
  const startedAt = new Date().toISOString();

  // The read surface: the same stores, read through one inspector, published as an AppPort application (and, from it,
  // MCP tools). It holds no state of its own except the in-process ingestion tally, which says so in every answer.
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const monitor = new IngestionMonitor();
  const inspector = new IntelInspector({
    db,
    events,
    publishers,
    registry: store,
    observations: registry,
    monitor,
    readiness,
    service: { name: 'boundry-intel', version, startedAt, storage: describeConfig(config).storage },
  });
  // Expected repositories: those the knowledge sources configuration names, and those the registry records.
  const registryForCoverage = new RegistryStore(db);
  const expected = async () => [...sourceDirs.keys(), ...(await registryForCoverage.list({ kind: 'repository' }).then((r) => r.records.map((x) => x.id)).catch(() => []))];
  const knowledge = new KnowledgeReader(new KnowledgeStore(db), { sourceDir: (id) => sourceDirs.get(id) ?? null, expected });
  const application = createIntelApplication(inspector, {
    version,
    knowledge,
    onRead: (read) => log({ event: 'intel.read', ...read, at: new Date().toISOString() }),
  });

  // Said once at startup, so a deploy's log makes plain which authority this process is bound to, and whether that
  // authority answered. A process that starts unready is not an error: it serves /health, refuses /ready, and takes
  // no traffic until the authority is there.
  const probe = await readiness();
  log({ event: 'storage.checked', ready: probe.ready, ...(probe.detail ? { detail: probe.detail } : {}), ...describeConfig(config).storage, at: new Date().toISOString() });

  const running = await startIntelServer({
    config,
    publishers,
    events,
    registry,
    store,
    readiness,
    application,
    operations: new OperationsView({ db, publishers }),
    runs: new CollectionRuns(db),
    settings: await settingsFromEnv(process.env),
    monitor,
    log,
    onShutdown: async () => {
      await db.close?.().catch(() => {});
    },
  });
  return { ...running, db, config, publishers, events, registry, store, inspector, application };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await main();
}
