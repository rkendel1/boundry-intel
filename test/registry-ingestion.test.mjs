/**
 * Registry ingestion over the HTTP boundary: a publisher bound to one repository submits evidence about it, and the
 * registry validates, persists, reconciles and returns it. A real `node:http` server over a real local FeltDB; no
 * network beyond the loopback.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createFeltDB, defineStateContract } from '@feltdb/core';

import { createIntelHandler } from '../src/server.mjs';
import { resolveRuntimeConfig } from '../src/config.mjs';
import { storageReadiness } from '../src/main.mjs';
import { RegistryIngestor, OBSERVATION_COLLECTIONS } from '../src/ingestion.mjs';
import { APPLICATION_NAME, APPLICATION_VERSION, BOUNDRY_INTEL_CONTRACT, prepare } from '../src/application.mjs';
import { IntelInspector } from '../src/inspection.mjs';
import { RegistryStore } from '../src/store.mjs';
import { harness } from './support.mjs';

const SUBJECT = 'repository:github.com/rkendel1/boundry-intel';
const COMMIT_A = '8c0e7e8d2b6f4a1c9e0d3f5a7b9c1d2e4f6a8b0c';
const COMMIT_B = '1f2e3d4c5b6a79881726354453627180a9b8c7d6';

/** What stack-intel submits for a repository it read from GitHub's API. */
const submission = ({ observedAt = '2026-12-28T08:27:50Z', collectedAt = '2026-12-28T08:27:49Z', commit = COMMIT_A, ...facts } = {}) => ({
  document: {
    schema: 'boundry.registry/1',
    kind: 'repository',
    host: 'github.com',
    owner: 'rkendel1',
    name: 'boundry-intel',
    defaultBranch: 'main',
    visibility: 'public',
    archived: false,
    ...facts,
    provenance: { kind: 'reference', source: { system: 'github', locator: 'https://github.com/rkendel1/boundry-intel' }, assertedBy: { type: 'job', id: 'stack-intel' }, observedAt },
  },
  evidence: { collectedAt, commit, run: 'https://github.com/rkendel1/stack-intel/actions/runs/1' },
});

/** The registry's clock in these tests: after every observation they submit, so none is "in the future". */
const NOW = () => new Date('2026-12-31T00:00:00Z');

async function serve({ path, now = NOW, registryOverride } = {}) {
  const h = await harness({ path, now });
  const registry = registryOverride?.(h) ?? new RegistryIngestor(h.db, h.store, now ? { now } : {});
  const config = resolveRuntimeConfig({ NODE_ENV: 'test', PORT: '0' });
  const logged = [];
  const server = createServer(createIntelHandler({ config: { ...config, port: 0 }, publishers: h.publishers, events: h.events, registry, store: h.store, readiness: storageReadiness(h.events), log: (e) => logged.push(e) }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, route, { body, token } = {}) => {
    const response = await fetch(`${base}${route}`, { method, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  const issue = async (scopes = ['registry:assert'], subject = SUBJECT) => (await h.publishers.issue({ subject, name: 'stack-intel collector', scopes, createdBy: 'operator:test' })).key;
  const submit = (body, token) => call('POST', '/v1/registry', { body, token });
  const read = (token, id = SUBJECT) => call('GET', `/v1/registry/${encodeURIComponent(id)}`, { token });
  const count = async () => (await h.db.query({ collection: OBSERVATION_COLLECTIONS.observations, where: [], limit: 1000 })).records.length;
  return { ...h, registry, call, submit, read, issue, count, logged, close: async (o) => { await new Promise((r) => server.close(r)); await h.close(o); } };
}

test('a submission without a valid key is refused and writes nothing', async () => {
  const s = await serve();
  try {
    assert.equal((await s.submit(submission())).status, 401);
    assert.equal((await s.submit(submission(), 'bik_000000000000_' + 'A'.repeat(43))).status, 401);
    const key = await s.issue();
    await s.publishers.revoke(key.slice(4, 16), { revokedBy: 'operator:test' });
    assert.equal((await s.submit(submission(), key)).status, 401, 'a revoked key');
    assert.equal(await s.store.get(SUBJECT), null);
    assert.equal(await s.count(), 0);
    assert.ok(!JSON.stringify(s.logged).includes(key), 'the key is never logged');
  } finally {
    await s.close();
  }
});

test('a key is bound to its subject and its scopes', async () => {
  const s = await serve();
  try {
    const eventsOnly = await s.issue(['events:write']);
    const scope = await s.submit(submission(), eventsOnly);
    assert.equal(scope.status, 403);
    assert.deepEqual(scope.body.issues.map((i) => i.code), ['publisher.scope']);

    const other = await s.issue(['registry:assert'], 'repository:github.com/rkendel1/stack-intel');
    const subject = await s.submit(submission(), other);
    assert.equal(subject.status, 403);
    assert.deepEqual(subject.body.issues.map((i) => i.code), ['publisher.subject']);
    assert.equal((await s.read(other)).status, 403, 'nor read another subject');
    assert.equal(await s.store.get(SUBJECT), null);
    assert.equal(await s.count(), 0);
  } finally {
    await s.close();
  }
});

test('an authenticated submission is validated, persisted with provenance, and read back as submitted', async () => {
  const s = await serve();
  try {
    const key = await s.issue();
    const sent = submission();
    const answer = await s.submit(sent, key);
    assert.equal(answer.status, 201);
    assert.equal(answer.body.status, 'recorded');
    assert.equal(answer.body.id, SUBJECT);
    assert.equal(answer.body.revision, 1);

    const back = await s.read(key);
    assert.equal(back.status, 200);
    const { recordedAt, ...provenance } = back.body.record.document.provenance;
    assert.deepEqual({ ...back.body.record.document, provenance }, { ...sent.document, id: SUBJECT }, 'the canonical record is the submitted document');
    assert.ok(recordedAt, 'the registry recorded when it accepted it');
    const [observation] = back.body.observations;
    assert.equal(observation.publisherId, key.slice(4, 16), 'the authenticated publisher, not the claimed asserter');
    assert.equal(observation.assertedBy, 'job:stack-intel');
    assert.equal(observation.observedAt, sent.document.provenance.observedAt);
    assert.equal(observation.collectedAt, sent.evidence.collectedAt);
    assert.equal(observation.commit, COMMIT_A);
    assert.equal(observation.run, sent.evidence.run);
    assert.equal(observation.outcome, 'recorded');
    assert.ok(s.logged.some((e) => e.event === 'registry.submission' && e.status === 'recorded' && e.id === SUBJECT), 'the submission is audited');
  } finally {
    await s.close();
  }
});

test('resending a submission answers its original outcome and adds nothing; a later scan of unchanged facts confirms without revising', async () => {
  const s = await serve();
  try {
    const key = await s.issue();
    assert.equal((await s.submit(submission(), key)).body.status, 'recorded');
    const resend = await s.submit(submission(), key);
    assert.equal(resend.status, 200);
    assert.equal(resend.body.status, 'recorded');
    assert.equal(resend.body.duplicate, true);
    assert.equal(await s.count(), 1, 'a resend is not a second observation');

    const nextDay = await s.submit(submission({ observedAt: '2026-12-29T08:27:50Z', collectedAt: '2026-12-29T08:27:49Z', commit: COMMIT_B }), key);
    assert.equal(nextDay.body.status, 'unchanged');
    assert.equal(nextDay.body.revision, 1);
    const back = await s.read(key);
    assert.equal(back.body.record.revision, 1, 'no meaningless revision');
    assert.equal(back.body.history.length, 1);
    assert.deepEqual(back.body.observations.map((o) => [o.observedAt, o.commit, o.outcome]), [['2026-12-29T08:27:50Z', COMMIT_B, 'unchanged'], ['2026-12-28T08:27:50Z', COMMIT_A, 'recorded']], 'both observations kept, newest first');
    assert.equal(back.body.record.document.provenance.observedAt, '2026-12-28T08:27:50Z', 'the record says when this content was first observed');
  } finally {
    await s.close();
  }
});

test('changed evidence is a traceable revision; the earlier version is kept; older evidence cannot overwrite newer', async () => {
  const s = await serve();
  try {
    const key = await s.issue();
    const first = await s.submit(submission(), key);
    const changed = await s.submit(submission({ observedAt: '2026-12-29T08:00:00Z', collectedAt: '2026-12-29T07:59:00Z', commit: COMMIT_B, defaultBranch: 'trunk' }), key);
    assert.equal(changed.status, 200);
    assert.equal(changed.body.status, 'revised');
    assert.equal(changed.body.revision, 2);

    const back = await s.read(key);
    assert.equal(back.body.record.document.defaultBranch, 'trunk');
    assert.deepEqual(back.body.history.map((h) => [h.revision, h.document.defaultBranch]), [[1, 'main'], [2, 'trunk']]);
    assert.equal(back.body.history[0].digest, first.body.digest, 'the superseded version is intact');

    const late = await s.submit(submission({ observedAt: '2026-12-28T12:00:00Z', collectedAt: '2026-12-28T12:00:00Z', defaultBranch: 'main' }), key);
    assert.equal(late.status, 409);
    assert.equal(late.body.status, 'stale');
    assert.equal(late.body.retryable, false);
    assert.equal((await s.store.get(SUBJECT)).document.defaultBranch, 'trunk', 'nothing was overwritten');
  } finally {
    await s.close();
  }
});

test('ingestion never reclassifies evidence, and registry:assert cannot claim a verified registration', async () => {
  const s = await serve();
  try {
    const key = await s.issue();
    await s.submit(submission(), key);
    const reclassified = submission({ observedAt: '2026-12-29T08:00:00Z', visibility: 'private' });
    reclassified.document.provenance = { kind: 'observation', source: { system: 'integration' }, assertedBy: { type: 'job', id: 'stack-intel' }, observedAt: '2026-12-29T08:00:00Z' };
    const refused = await s.submit(reclassified, key);
    assert.equal(refused.status, 422);
    assert.deepEqual(refused.body.issues.map((i) => i.code), ['registry.provenance.reclassified']);
    assert.equal(refused.body.current, undefined, 'the current record is not echoed over HTTP');

    await s.store.assert({ schema: 'boundry.registry/1', kind: 'integration', integrationId: 'stack-intel', name: 'stack-intel collector', integrationKind: 'service', boundary: { mode: 'read', scopes: ['repository:read'] }, provenance: { kind: 'observation', source: { system: 'operator' }, assertedBy: { type: 'operator', id: 'test' }, observedAt: '2026-12-28T08:00:00Z' } });
    const registration = (status) => ({ document: { schema: 'boundry.registry/1', kind: 'relationship', type: 'registered-with', from: SUBJECT, to: 'integration:stack-intel', attributes: { status, method: 'publisher-key' }, provenance: { kind: 'observation', source: { system: 'integration' }, assertedBy: { type: 'job', id: 'stack-intel' }, observedAt: '2026-12-28T09:00:00Z' } }, evidence: { collectedAt: '2026-12-28T09:00:00Z' } });
    const verified = await s.submit(registration('verified'), key);
    assert.equal(verified.status, 403);
    assert.deepEqual(verified.body.issues.map((i) => i.code), ['publisher.scope']);
    assert.equal((await s.submit(registration('pending'), key)).body.status, 'recorded', 'a declared (pending) registration is what this scope may state');
  } finally {
    await s.close();
  }
});

test('an invalid or partial submission is refused with issues and writes nothing', async () => {
  const s = await serve();
  try {
    const key = await s.issue();
    const cases = [
      ['{not json', 400],
      [{ document: submission().document }, 422],
      [{ ...submission(), evidence: { collectedAt: 'yesterday' } }, 422],
      [{ ...submission(), evidence: { ...submission().evidence, commit: 'HEAD' } }, 422],
      [{ ...submission(), extra: true }, 422],
      [submission({ visibility: 'internal' }), 422],
      [submission({ observedAt: '2099-01-01T00:00:00Z' }), 422],
      [{ ...submission(), document: { ...submission().document, provenance: undefined } }, 422],
      [submission({ defaultBranch: 'ghp_' + 'a'.repeat(36) }), 422],
    ];
    for (const [body, status] of cases) {
      const answer = await s.submit(body, key);
      assert.equal(answer.status, status, JSON.stringify(answer.body));
      assert.ok(!JSON.stringify(answer.body).includes('ghp_'), 'a refused value is never echoed');
    }
    assert.equal(await s.store.get(SUBJECT), null);
    assert.equal(await s.count(), 0);
  } finally {
    await s.close();
  }
});

test('a storage failure is a retryable 503 with nothing acknowledged; the resend succeeds once', async () => {
  let failures = 1;
  const s = await serve({
    registryOverride: (h) => {
      const real = new RegistryIngestor(h.db, h.store, { now: NOW });
      return { observations: (id) => real.observations(id), submit: async (p, b) => { if (failures-- > 0) throw Object.assign(new Error('authority unreachable'), { code: 'ECONNREFUSED' }); return real.submit(p, b); } };
    },
  });
  try {
    const key = await s.issue();
    const down = await s.submit(submission(), key);
    assert.equal(down.status, 503);
    assert.equal(down.body.retryable, true);
    assert.equal(await s.store.get(SUBJECT), null);
    const retried = await s.submit(submission(), key);
    assert.equal(retried.body.status, 'recorded');
    assert.equal((await s.submit(submission(), key)).body.duplicate, true);
    assert.equal(await s.count(), 1);
  } finally {
    await s.close();
  }
});

test('a submission interrupted after the record was written is completed by its resend', async () => {
  const s = await serve();
  try {
    const key = await s.issue();
    assert.equal((await s.store.assert(submission().document)).status, 'recorded', 'the record write committed, the observation did not');
    const resend = await s.submit(submission(), key);
    assert.equal(resend.body.status, 'unchanged');
    assert.equal((await s.read(key)).body.observations.length, 1);
  } finally {
    await s.close();
  }
});

test('records, history and observations survive a restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'registry-restart-'));
  try {
    const before = await serve({ path: dir });
    const key = await before.issue();
    await before.submit(submission(), key);
    await before.submit(submission({ observedAt: '2026-12-29T08:00:00Z', defaultBranch: 'trunk', commit: COMMIT_B }), key);
    const was = (await before.read(key)).body;
    await before.close({ keep: true });

    const after = await serve({ path: dir });
    const is = (await after.read(key)).body;
    assert.deepEqual(is, was, 'the same record, history and observations, read through a new process-level store');
    assert.equal(is.record.revision, 2);
    await after.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the read surface returns observations with the record', async () => {
  const s = await serve();
  try {
    const key = await s.issue();
    await s.submit(submission(), key);
    const inspector = new IntelInspector({ db: s.db, events: s.events, publishers: s.publishers, registry: s.store, observations: s.registry, readiness: async () => ({ ready: true }), service: {} });
    const got = await inspector.getRegistry({ id: SUBJECT });
    assert.equal(got.record.id, SUBJECT);
    assert.equal(got.observations.length, 1);
    assert.equal(got.observations[0].commit, COMMIT_A);
  } finally {
    await s.close();
  }
});

test('a version 4 store evolves to the current version with its records untouched', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'registry-v4-'));
  const v4 = Object.fromEntries(Object.entries(BOUNDRY_INTEL_CONTRACT.collections).filter(([name]) => name !== OBSERVATION_COLLECTIONS.observations && name !== 'registry_collections'));
  const db = createFeltDB({ mode: 'local', namespace: 'boundry-intel-registry', path: dir, access: 'shared' });
  try {
    await db.stateContract.evolve(defineStateContract({ name: APPLICATION_NAME, version: 4, collections: v4 }));
    const before = await new RegistryStore(db).assert(submission().document);
    assert.equal(await prepare(db), true);
    assert.equal(APPLICATION_VERSION, 6);
    assert.equal((await new RegistryStore(db).get(SUBJECT)).digest, before.digest);
  } finally {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

const about = (document, observedAt) => ({ document: { ...document, provenance: { kind: 'reference', source: { system: 'github', locator: 'https://github.com/rkendel1/boundry-intel' }, assertedBy: { type: 'job', id: 'stack-intel' }, observedAt } }, evidence: { collectedAt: observedAt } });
const workflow = (conclusion, runId) => ({ schema: 'boundry.registry/1', kind: 'workflow', repository: SUBJECT, workflowId: 42, name: 'ci', run: { runId, status: 'completed', conclusion, commit: COMMIT_A, url: `https://github.com/rkendel1/boundry-intel/actions/runs/${runId}` } });
const WORKFLOW = 'workflow:github.com/rkendel1/boundry-intel#42';

test('a repository publisher records and reads its releases and CI results; a new run is a revision', async () => {
  const s = await serve();
  try {
    const key = await s.issue();
    const release = { schema: 'boundry.registry/1', kind: 'release', repository: SUBJECT, tag: 'v1.0.0', source: 'release', commit: COMMIT_A };
    assert.equal((await s.submit(about(release, '2026-12-28T08:00:00Z'), key)).body.status, 'recorded');
    assert.equal((await s.submit(about(workflow('success', 1), '2026-12-28T08:00:00Z'), key)).body.status, 'recorded');
    assert.equal((await s.submit(about(workflow('failure', 2), '2026-12-29T08:00:00Z'), key)).body.status, 'revised');

    const got = await s.read(key, WORKFLOW);
    assert.equal(got.status, 200);
    assert.deepEqual(got.body.history.map((h) => h.document.run.conclusion), ['success', 'failure']);
    const all = await s.call('GET', '/v1/registry', { token: key });
    assert.deepEqual(all.body.records.map((r) => r.id), ['release:github.com/rkendel1/boundry-intel@v1.0.0', WORKFLOW]);

    const other = await s.issue(['registry:assert'], 'repository:github.com/rkendel1/stack-intel');
    assert.equal((await s.submit(about(workflow('success', 3), '2026-12-30T08:00:00Z'), other)).status, 403);
    assert.equal((await s.read(other, WORKFLOW)).status, 403);
    assert.deepEqual((await s.call('GET', '/v1/registry', { token: other })).body.records, []);
    assert.equal((await s.call('GET', '/v1/registry')).status, 401);
  } finally {
    await s.close();
  }
});

test('a rename keeps one identity; a reused name cannot take over the history', async () => {
  const s = await serve();
  try {
    const key = await s.issue();
    assert.equal((await s.submit(submission({ hostId: 100 }), key)).body.status, 'recorded');
    assert.equal((await s.submit(submission({ hostId: 100, currentName: 'rkendel1/intel', observedAt: '2026-12-29T08:00:00Z' }), key)).body.status, 'revised');
    const reused = await s.submit(submission({ hostId: 200, observedAt: '2026-12-30T08:00:00Z' }), key);
    assert.equal(reused.status, 422);
    assert.deepEqual(reused.body.issues.map((i) => i.code), ['registry.identity.changed']);
    assert.equal((await s.read(key)).body.record.document.currentName, 'rkendel1/intel');
  } finally {
    await s.close();
  }
});

const ledger = (document, observedAt) => ({ document: { ...document, provenance: { kind: 'reference', source: { system: 'boundry-ci', locator: 'boundry-ci:deployments.jsonl' }, assertedBy: { type: 'job', id: 'stack-intel' }, observedAt } }, evidence: { collectedAt: observedAt } });
const DEPLOYMENT = 'deployment:boundry-ci/dep_1';
const attempt = (o = {}) => ({ schema: 'boundry.registry/1', kind: 'deployment', repository: SUBJECT, ledger: 'boundry-ci', deploymentId: 'dep_1', releaseId: 'r1', target: { host: 'host-1', service: 'svc' }, outcome: 'incomplete', startedAt: '2026-12-22T20:41:00Z', entries: { firstSeq: 1, lastSeq: 1, lastHash: 'b'.repeat(64) }, ...o });

test('a deployment is revised as its ledger grows, and no other subject can take its id', async () => {
  const s = await serve();
  try {
    const key = await s.issue();
    assert.equal((await s.submit(ledger(attempt(), '2026-12-28T08:00:00Z'), key)).body.status, 'recorded');
    const done = attempt({ outcome: 'committed', finishedAt: '2026-12-22T20:42:00Z', entries: { firstSeq: 1, lastSeq: 4, lastHash: 'c'.repeat(64) } });
    assert.equal((await s.submit(ledger(done, '2026-12-29T08:00:00Z'), key)).body.status, 'revised');

    const OTHER = 'repository:github.com/rkendel1/stack-intel';
    const other = await s.issue(['registry:assert'], OTHER);
    const taken = await s.submit(ledger(attempt({ repository: OTHER, outcome: 'failed' }), '2026-12-30T08:00:00Z'), other);
    assert.equal(taken.status, 403);
    assert.deepEqual(taken.body.issues.map((i) => i.code), ['publisher.subject']);
    assert.equal((await s.read(other, DEPLOYMENT)).status, 403);
    const got = await s.read(key, DEPLOYMENT);
    assert.deepEqual(got.body.history.map((h) => h.document.outcome), ['incomplete', 'committed']);
  } finally {
    await s.close();
  }
});

const seen = (document, observedAt) => ({ document: { ...document, provenance: { kind: 'observation', source: { system: 'host' }, assertedBy: { type: 'job', id: 'stack-intel' }, observedAt } }, evidence: { collectedAt: observedAt } });
const runtime = (name, o = {}) => ({ schema: 'boundry.registry/1', kind: 'runtime', host: 'host:host-1', type: 'container', name, state: 'running', ...o });

test('a host publisher speaks only for its host; something no longer seen is kept and dated, not deleted', async () => {
  const s = await serve();
  try {
    const key = await s.issue(['registry:assert'], 'host:host-1');
    assert.equal((await s.submit(seen(runtime('web'), '2026-12-28T08:00:00Z'), key)).body.status, 'recorded');
    assert.equal((await s.submit(seen(runtime('old'), '2026-12-28T08:00:00Z'), key)).body.status, 'recorded');
    assert.equal((await s.submit(seen(runtime('web'), '2026-12-29T08:00:00Z'), key)).body.status, 'unchanged');
    assert.equal((await s.submit(seen(runtime('web', { host: 'host:host-2' }), '2026-12-29T08:00:00Z'), key)).status, 403);
    const { records } = (await s.call('GET', '/v1/registry', { token: key })).body;
    assert.deepEqual(records.map((r) => [r.id, r.lastObservedAt]), [['runtime:host-1/container/old', '2026-12-28T08:00:00Z'], ['runtime:host-1/container/web', '2026-12-29T08:00:00Z']]);
  } finally {
    await s.close();
  }
});

test('rotating a publisher key keeps the records, their history and their subject', async () => {
  const s = await serve();
  try {
    const old = await s.issue();
    await s.submit(submission(), old);
    const next = await s.issue();
    assert.equal((await s.publishers.revoke(old.slice(4, 16), { revokedBy: 'operator:test' })), true);
    assert.equal((await s.submit(submission({ observedAt: '2026-12-29T08:00:00Z' }), old)).status, 401);
    assert.equal((await s.read(old)).status, 401);
    assert.equal((await s.submit(submission({ observedAt: '2026-12-29T08:00:00Z' }), next)).body.status, 'unchanged');
    const back = (await s.read(next)).body;
    assert.equal(back.record.revision, 1);
    assert.deepEqual(back.observations.map((o) => o.publisherId), [next.slice(4, 16), old.slice(4, 16)], 'what each key submitted stays attributed to it');
  } finally {
    await s.close();
  }
});
