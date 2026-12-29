import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createFeltDB } from '@feltdb/core';

import { EventAcceptor, PublisherDirectory, RegistryStore } from '../src/index.mjs';

/** A persisted FeltDB at `path` (a fresh temp directory unless given) that enforces exactly the registry contract. */
export async function openDb(path) {
  const dir = path ?? (await mkdtemp(join(tmpdir(), 'boundry-intel-registry-')));
  const db = createFeltDB({ mode: 'local', namespace: 'boundry-intel-registry', path: dir, access: 'shared' });
  await RegistryStore.prepare(db);
  return { db, path: dir };
}

export async function harness({ path, now } = {}) {
  const { db, path: dir } = await openDb(path);
  const store = new RegistryStore(db, now ? { now } : {});
  const publishers = new PublisherDirectory(db, now ? { now } : {});
  const events = new EventAcceptor(db, publishers, now ? { now } : {});
  return {
    db,
    store,
    publishers,
    events,
    path: dir,
    close: async ({ keep = false } = {}) => { await db.close(); if (!keep) await rm(dir, { recursive: true, force: true }); },
  };
}

/** A valid `boundry.event/1` envelope; override anything. */
export const envelope = (o = {}) => ({
  schema: 'boundry.event/1',
  id: 'evt_00000001',
  type: 'capability.invoked',
  occurredAt: '2026-11-09T10:00:00Z',
  product: { id: 'feltdb', version: '0.21.0' },
  capability: { name: 'collections.query', version: 1 },
  outcome: { status: 'succeeded' },
  ...o,
});

/** A provenance block: a reference to GitHub by default; override anything. */
export const provenance = (overrides = {}) => ({
  kind: 'reference',
  source: { system: 'github', locator: 'https://github.com/rkendel1/flow_db' },
  assertedBy: { type: 'operator', id: 'test-operator' },
  observedAt: '2026-11-09T10:00:00Z',
  ...overrides,
});

export const observation = (overrides = {}) => provenance({ kind: 'observation', source: { system: 'operator' }, ...overrides });

/** Valid documents of every kind; override anything. */
export const docs = {
  product: (o = {}) => ({ schema: 'boundry.registry/1', kind: 'product', productId: 'feltdb', name: 'FeltDB', status: 'preview', provenance: observation(), ...o }),
  version: (o = {}) => ({ schema: 'boundry.registry/1', kind: 'product-version', productId: 'feltdb', version: '0.21.0', releasedAt: '2026-11-01T00:00:00Z', channel: 'release', packages: [{ registry: 'npm', name: '@feltdb/core', version: '0.21.0' }], provenance: provenance({ source: { system: 'npm', locator: 'https://registry.npmjs.org/@feltdb/core/0.21.0' } }), ...o }),
  repository: (o = {}) => ({ schema: 'boundry.registry/1', kind: 'repository', host: 'github.com', owner: 'rkendel1', name: 'flow_db', defaultBranch: 'main', visibility: 'public', provenance: provenance(), ...o }),
  capability: (o = {}) => ({ schema: 'boundry.registry/1', kind: 'capability', name: 'collections.query', version: 1, summary: 'Bounded, indexed query over a collection', provenance: provenance({ source: { system: 'product-manifest', locator: 'https://feltdb.com/.well-known/appport' } }), ...o }),
  integration: (o = {}) => ({ schema: 'boundry.registry/1', kind: 'integration', integrationId: 'ecosystem-dashboard', name: 'Ecosystem dashboard', integrationKind: 'dashboard', boundary: { mode: 'read', scopes: ['registry:read', 'events:read'] }, principal: { type: 'service', id: 'svc_dashboard' }, provenance: observation(), ...o }),
  release: (o = {}) => ({ schema: 'boundry.registry/1', kind: 'release', repository: 'repository:github.com/rkendel1/flow_db', tag: 'v0.29.0', source: 'release', commit: 'c72c1be', publishedAt: '2026-11-01T00:00:00Z', prerelease: false, provenance: provenance(), ...o }),
  workflow: (o = {}) => ({ schema: 'boundry.registry/1', kind: 'workflow', repository: 'repository:github.com/rkendel1/flow_db', workflowId: 42, name: 'ci', path: '.github/workflows/ci.yml', run: { runId: 7, status: 'completed', conclusion: 'success', commit: 'c72c1be', branch: 'main', url: 'https://github.com/rkendel1/flow_db/actions/runs/7' }, provenance: provenance(), ...o }),
  build: (o = {}) => ({ schema: 'boundry.registry/1', kind: 'build', repository: 'repository:github.com/rkendel1/boundry-ci', ledger: 'boundry-ci', releaseId: '20261222T204110Z-017807aa0a63', commit: '017807aa0a633dc229a8b1f1d808c09bb4444bdb', artifacts: [{ name: 'control', image: 'boundry-ci:017807a', digest: `sha256:${'a'.repeat(64)}` }], provenance: provenance({ source: { system: 'boundry-ci', locator: 'boundry-ci:releases/20261222T204110Z-017807aa0a63' } }), ...o }),
  deployment: (o = {}) => ({ schema: 'boundry.registry/1', kind: 'deployment', repository: 'repository:github.com/rkendel1/boundry-ci', ledger: 'boundry-ci', deploymentId: 'dep_1', releaseId: '20261222T204110Z-017807aa0a63', target: { host: 'host-1', service: 'boundry-ci' }, outcome: 'committed', startedAt: '2026-12-22T20:41:00Z', finishedAt: '2026-12-22T20:42:00Z', entries: { firstSeq: 1, lastSeq: 4, lastHash: 'b'.repeat(64) }, provenance: provenance({ source: { system: 'boundry-ci', locator: 'boundry-ci:deployments.jsonl#seq=4' } }), ...o }),
  host: (o = {}) => ({ schema: 'boundry.registry/1', kind: 'host', name: 'host-1', os: 'Ubuntu 24.04', cpus: 8, memoryBytes: 1024, provenance: observation({ source: { system: 'host' } }), ...o }),
  runtime: (o = {}) => ({ schema: 'boundry.registry/1', kind: 'runtime', host: 'host:host-1', type: 'container', name: 'web', state: 'running', health: 'healthy', restartCount: 0, image: 'web:1', imageId: `sha256:${'a'.repeat(64)}`, ports: [21000], provenance: observation({ source: { system: 'host' } }), ...o }),
  recovery: (o = {}) => ({ schema: 'boundry.registry/1', kind: 'recovery', host: 'host:host-1', name: 'local-backup', outcome: 'succeeded', performedAt: '2026-12-28T06:30:00Z', provenance: observation({ source: { system: 'host' } }), ...o }),
  datastore: (o = {}) => ({ schema: 'boundry.registry/1', kind: 'datastore', host: 'host:host-1', name: 'control', ready: true, bytes: 100000000, auditBytes: 0, provenance: observation({ source: { system: 'feltdb' } }), ...o }),
  'config-store': (o = {}) => ({ schema: 'boundry.registry/1', kind: 'config-store', host: 'host:host-1', name: 'resolver', values: 0, secrets: 0, provenance: observation({ source: { system: 'resolver' } }), ...o }),
  'hosted-app': (o = {}) => ({ schema: 'boundry.registry/1', kind: 'hosted-app', host: 'host:host-1', name: 'hub', state: 'running', provenance: observation({ source: { system: 'appboundry' } }), ...o }),
  route: (o = {}) => ({ schema: 'boundry.registry/1', kind: 'route', host: 'host:host-1', router: 'edge', name: 'web', enabled: true, domains: ['example.test'], path: '/', upstreams: [{ url: 'http://127.0.0.1:21000', check: 'tcp', healthy: true }], health: 'healthy', https: 'ok', certificates: [{ domain: 'example.test', state: 'valid', notAfter: '2027-02-01T00:00:00Z' }], provenance: observation({ source: { system: 'edge' } }), ...o }),
  relationship: (type, from, to, attributes, o = {}) => ({ schema: 'boundry.registry/1', kind: 'relationship', type, from, to, ...(attributes ? { attributes } : {}), provenance: provenance(), ...o }),
};
