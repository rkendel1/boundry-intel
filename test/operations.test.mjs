import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hashPassword } from '../src/password.mjs';
/**
 * The operations view: what the read model derives, and who may read it. Evidence goes in through the real ingestion
 * path and comes out through the real HTTP boundary, over a real local FeltDB.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';

import { createIntelHandler } from '../src/server.mjs';
import { resolveRuntimeConfig } from '../src/config.mjs';
import { createIntelApplication } from '../src/capabilities.mjs';
import { IngestionMonitor, IntelInspector } from '../src/inspection.mjs';
import { RegistryIngestor } from '../src/ingestion.mjs';
import { OperationsView } from '../src/operations.mjs';
import { CollectionRuns } from '../src/collections.mjs';
import { storageReadiness } from '../src/main.mjs';
import { docs, harness, observation, provenance } from './support.mjs';

const REPO = 'repository:github.com/rkendel1/boundry-ci';
const HOST = 'host:host-1';
const COMMIT = '017807aa0a633dc229a8b1f1d808c09bb4444bdb';
const OPERATOR = 'o'.repeat(40);
const READER = 'r'.repeat(40);
const T0 = '2026-12-28T06:00:00Z';

async function serve({ at = '2026-12-28T07:00:00Z', env = {} } = {}) {
  const clock = { at: new Date(at) };
  const now = () => clock.at;
  const h = await harness({ now });
  const registry = new RegistryIngestor(h.db, h.store, { now });
  const config = resolveRuntimeConfig({ NODE_ENV: 'test', PORT: '0', BOUNDRY_INTEL_OPERATOR_TOKEN: OPERATOR, BOUNDRY_INTEL_READER_TOKEN: READER, ...env });
  const inspector = new IntelInspector({ db: h.db, events: h.events, publishers: h.publishers, registry: h.store, observations: registry, monitor: new IngestionMonitor(), readiness: storageReadiness(h.events), service: { name: 'boundry-intel', version: '0.0.0', startedAt: T0, storage: 'embedded' } });
  const application = createIntelApplication(inspector, { version: '0.0.0' });
  const operations = new OperationsView({ db: h.db, publishers: h.publishers, now, ttlMs: 0 });
  const server = createServer(createIntelHandler({ config, publishers: h.publishers, events: h.events, registry, store: h.store, readiness: storageReadiness(h.events), application, operations, runs: new CollectionRuns(h.db, { now }), log: () => {}, now }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (path, { token = READER, name = 'test', method = 'GET' } = {}) => {
    const response = await fetch(`${base}${path}`, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(name ? { 'boundry-operator': name } : {}) } });
    const text = await response.text();
    return { status: response.status, headers: response.headers, text, body: (response.headers.get('content-type') ?? '').includes('json') ? JSON.parse(text) : null };
  };
  const publisher = async (subject, name) => {
    const { key, publisher: issued } = await h.publishers.issue({ subject, name, scopes: ['registry:assert'], createdBy: 'operator:test' });
    return {
      id: issued.publisherId,
      key,
      async send(document, collectedAt, commit) {
        const answer = await registry.submit(await h.publishers.authenticate(key), { document, evidence: { collectedAt, ...(commit ? { commit } : {}) } });
        assert.ok(['recorded', 'revised', 'unchanged'].includes(answer.status), JSON.stringify(answer));
        return answer;
      },
    };
  };
  const report = async (key, body) => {
    const response = await fetch(`${base}/v1/collections`, { method: 'POST', headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  return { ...h, base, clock, get, publisher, report, close: async () => { await new Promise((r) => server.close(r)); await h.close(); } };
}

const seen = (at) => observation({ source: { system: 'host' }, observedAt: at });
const declared = (system, at) => provenance({ source: { system, locator: `${system}:x` }, observedAt: at });

/** A small system: a repository, a build and its deployment, the containers on a host, and a route to one of them. */
async function populate(s) {
  const github = await s.publisher(REPO, 'github collector');
  const host = await s.publisher(HOST, 'host collector');
  const repository = docs.repository({ name: 'boundry-ci', provenance: declared('github', T0) });
  await github.send(repository, T0, COMMIT);
  await github.send(docs.build({ provenance: declared('boundry-ci', T0) }), T0);
  await github.send(docs.deployment({ provenance: declared('boundry-ci', T0) }), T0);
  await host.send(docs.host({ provenance: seen(T0) }), T0);
  // Runs the build's image and states its commit.
  await host.send(docs.runtime({ name: 'control', commit: COMMIT, ports: [21000], provenance: seen(T0) }), T0);
  // Same name shape, different image, no commit, publishes another port.
  await host.send(docs.runtime({ name: 'other', imageId: `sha256:${'c'.repeat(64)}`, health: 'unhealthy', ports: [21001], provenance: seen(T0) }), T0);
  await host.send(docs.route({ name: 'web', upstreams: [{ url: 'http://127.0.0.1:21001', check: 'tcp', healthy: true }], provenance: seen(T0) }), T0);
  return { github, host };
}

test('nothing is readable without a token and a name, and the page holds no data', async () => {
  const s = await serve();
  try {
    await populate(s);
    for (const path of ['overview', 'records', `record?id=${HOST}`, 'changes', 'sources']) {
      assert.equal((await s.get(`/v1/ops/${path}`, { token: null })).status, 401, path);
      assert.equal((await s.get(`/v1/ops/${path}`, { token: 'x'.repeat(40) })).status, 401, path);
    }
    const { key } = await s.publisher(HOST, 'second');
    assert.equal((await s.get('/v1/ops/overview', { token: key })).status, 401, 'a publisher key is not a reader');
    assert.equal((await s.get('/v1/ops/overview', { name: null })).status, 400, 'reads are attributable');
    assert.equal((await s.get('/v1/ops/overview', { method: 'POST' })).status, 405);
    const page = await s.get('/', { token: null, name: null });
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-security-policy'), /default-src 'none'; script-src 'self'/);
    for (const asset of ['/', '/ui/app.js', '/ui/app.css']) assert.doesNotMatch((await s.get(asset, { token: null })).text, /bik_[0-9a-f]{12}|boundry-workplace/);
    assert.equal((await s.get('/ui/../package.json')).status, 404);
    assert.doesNotMatch((await s.get('/ui/app.js')).text, /innerHTML|insertAdjacentHTML|eval\(/);
    // No response carries a publisher key or its hash.
    for (const path of ['overview', 'sources', 'records?limit=500']) assert.doesNotMatch((await s.get(`/v1/ops/${path}`)).text, /bik_|keyHash|secretHash/);
  } finally {
    await s.close();
  }
});

test('links come only from stated fields and equal values, and a route that says healthy over a sick container is flagged', async () => {
  const s = await serve();
  try {
    await populate(s);
    const links = async (id) => (await s.get(`/v1/ops/record?id=${encodeURIComponent(id)}`)).body.links.map((l) => `${l.direction} ${l.relation} ${l.to} ${l.basis}`).sort();
    const control = await links('runtime:host-1/container/control');
    assert.deepEqual(control, [`out built from ${REPO} matched`, `out on host ${HOST} stated`, 'out runs build build:boundry-ci/20261222T204110Z-017807aa0a63 matched']);
    // The route's upstream port is published by `other`, not by `control`; nothing else ties `other` to anything.
    assert.deepEqual(await links('runtime:host-1/container/other'), [`in routes to route:host-1/edge/web matched`, `out on host ${HOST} stated`]);
    const route = (await s.get('/v1/ops/records?kind=route')).body.records[0];
    assert.deepEqual(route.attention.map((a) => a.code).sort(), ['port-check-only', 'target-unhealthy']);
    const deployment = (await s.get('/v1/ops/records?kind=deployment')).body.records[0];
    assert.equal(deployment.facts.commit, COMMIT);
    assert.equal(deployment.facts.latestForTarget, true);
    assert.deepEqual(deployment.facts.runningIn, ['runtime:host-1/container/control']);
    const overview = (await s.get('/v1/ops/overview')).body;
    assert.deepEqual(overview.byEvidence, { observed: 4, declared: 3, verified: 0 });
    assert.deepEqual(overview.missingSystems.map((m) => m.system), ['edge', 'resolver', 'appboundry', 'feltdb'], 'absent sources are named');
  } finally {
    await s.close();
  }
});

test('a build is matched by image reference only when one build carries it, and the rule is stated', async () => {
  const s = await serve();
  try {
    const { github, host } = await populate(s);
    const image = 'web:shared';
    for (const releaseId of ['r1', 'r2']) await github.send(docs.build({ releaseId, artifacts: [{ name: 'a', image, digest: `sha256:${'d'.repeat(64)}` }, ...(releaseId === 'r1' ? [{ name: 'b', image: 'web:only-r1', digest: `sha256:${'e'.repeat(64)}` }] : [])], provenance: declared('boundry-ci', T0) }), T0);
    for (const [name, ref] of [['ambiguous', image], ['single', 'web:only-r1']]) await host.send(docs.runtime({ name, image: ref, imageId: `sha256:${'f'.repeat(64)}`, ports: [], provenance: seen(T0) }), T0);
    const get = async (name) => (await s.get(`/v1/ops/record?id=runtime:host-1/container/${name}`)).body;
    const builds = async (name) => (await get(name)).links.filter((l) => l.to.startsWith('build:')).map((l) => [l.relation, l.to]);
    assert.deepEqual(await builds('ambiguous'), []);
    assert.deepEqual(await builds('single'), [['may run build', 'build:boundry-ci/r1']]);
    const single = await get('single');
    assert.equal(single.summary.identity.level, 'image-reference');
    assert.ok(single.summary.attention.some((x) => x.code === 'identity-by-name' && x.category === 'evidence'));
  } finally {
    await s.close();
  }
});

test('search, filters and pages are applied by the server and lose nothing', async () => {
  const s = await serve();
  try {
    await populate(s);
    const ids = [];
    for (let offset = 0; ; offset += 3) {
      const page = (await s.get(`/v1/ops/records?limit=3&offset=${offset}`)).body;
      assert.equal(page.total, 7);
      ids.push(...page.records.map((r) => r.id));
      if (offset + 3 >= page.total) break;
    }
    assert.equal(new Set(ids).size, 7);
    const names = async (query) => (await s.get(`/v1/ops/records?${query}`)).body.records.map((r) => r.id);
    assert.deepEqual(await names('q=21001'), ['route:host-1/edge/web', 'runtime:host-1/container/other'], 'values anywhere in the document are searched');
    assert.deepEqual(await names('q=017807aa+kind-not-a-word'), []);
    assert.deepEqual(await names('kind=runtime&attention=unhealthy'), ['runtime:host-1/container/other']);
    assert.deepEqual(await names('evidence=declared&kind=deployment&outcome=committed'), ['deployment:boundry-ci/dep_1']);
    assert.equal((await s.get('/v1/ops/records?host=host-1')).body.total, 5);
    assert.equal((await s.get('/v1/ops/record?id=runtime:host-1/container/none')).status, 404);
  } finally {
    await s.close();
  }
});

test('a record that stops being seen, and a source that stops collecting, are not shown as current', async () => {
  const s = await serve();
  try {
    const { host } = await populate(s);
    const state = async () => Object.fromEntries((await s.get('/v1/ops/records?kind=runtime,host')).body.records.map((r) => [r.title, r.currency]));
    assert.deepEqual(await state(), { control: 'current', other: 'current', 'host-1': 'current' });
    // The next run sees everything but `other`; the view picks it up without being rebuilt from scratch.
    s.clock.at = new Date('2026-12-28T12:30:00Z');
    const T1 = '2026-12-28T12:00:00Z';
    await host.send(docs.host({ provenance: seen(T1) }), T1);
    await host.send(docs.runtime({ name: 'control', commit: COMMIT, ports: [21000], restartCount: 2, provenance: seen(T1) }), T1);
    assert.deepEqual(await state(), { control: 'current', other: 'not-seen', 'host-1': 'current' });
    // `other` was unhealthy when last seen. Gone, that is history: the only finding is that it was not seen.
    const findings = (await s.get('/v1/ops/findings?limit=200')).body.findings;
    assert.deepEqual(findings.filter((f) => f.id === 'runtime:host-1/container/other').map((f) => f.code), ['not-seen']);
    assert.ok(!findings.some((f) => f.category === 'failure' || f.code === 'target-unhealthy'));
    const changes = (await s.get('/v1/ops/changes')).body;
    assert.deepEqual(changes.changes.map((c) => [c.record.title, c.fields]), [['control', [{ field: 'restartCount', before: 0, after: 2 }]]]);
    const control = (await s.get('/v1/ops/record?id=runtime:host-1/container/control')).body;
    assert.equal(control.history.length, 2);
    assert.equal(control.observationCount, 2);
    assert.equal(control.summary.lastObservedAt, T1);
    // Then the host collector goes quiet for longer than its interval.
    s.clock.at = new Date('2026-12-29T12:00:00Z');
    assert.deepEqual(await state(), { control: 'overdue', other: 'not-seen', 'host-1': 'overdue' });
    const source = (await s.get('/v1/ops/sources')).body.sources.find((x) => x.subject === HOST);
    assert.deepEqual([source.state, source.notSeen, source.lastCollectedAt], ['overdue', 2, T1]);
  } finally {
    await s.close();
  }
});

test('a collector reports failed and partial runs, only as itself, and reasons are stripped of credentials', async () => {
  const s = await serve();
  try {
    const { host } = await populate(s);
    const run = { collectedAt: '2026-12-28T06:30:00Z', ok: false, accepted: 3, failed: 1, incomplete: [`docker: refused Bearer abc.def and ${host.key}`], run: 'https://ci.example/1' };
    assert.equal((await s.report(null, run)).status, 401);
    assert.equal((await s.report(READER, run)).status, 401, 'a reader cannot report');
    assert.equal((await s.report(host.key, { ...run, documents: [] })).status, 422);
    assert.equal((await s.report(host.key, { ...run, run: 'javascript:alert(1)' })).status, 422);
    assert.equal((await s.report(host.key, run)).status, 201);
    assert.equal((await s.report(host.key, run)).status, 200, 'a resend is unchanged');
    const sources = (await s.get('/v1/ops/sources')).body.sources;
    const reported = sources.find((x) => x.publisherId === host.id);
    assert.deepEqual([reported.lastRun.ok, reported.lastRun.failed, reported.lastRun.incomplete], [false, 1, ['docker: refused [redacted] and [redacted]']]);
    assert.equal(sources.find((x) => x.publisherId !== host.id).lastRun, null, 'no report is not a success');
    assert.equal((await s.get(`/v1/ops/runs?source=${host.id}`)).body.runs.length, 1);
  } finally {
    await s.close();
  }
});

test('an exact config digest is an exact artifact; the same name with other content is drift from the ledger', async () => {
  const s = await serve();
  try {
    const { host } = await populate(s);
    // As a containerd image store reports it: the engine's image id is the manifest, the config digest is what was built.
    const running = (name, configDigest) => docs.runtime({ name, image: 'boundry-ci:017807a', imageId: `sha256:${'9'.repeat(64)}`, configDigest, project: 'boundry-ci-ci', ports: [], provenance: seen(T0) });
    await host.send(running('same', `sha256:${'a'.repeat(64)}`), T0);
    await host.send(running('moved', `sha256:${'b'.repeat(64)}`), T0);
    const summary = async (name) => (await s.get(`/v1/ops/record?id=runtime:host-1/container/${name}`)).body.summary;
    assert.equal((await summary('same')).identity.level, 'exact');
    assert.ok(!(await summary('same')).attention.some((x) => x.code === 'image-drift'));
    assert.notEqual((await summary('moved')).identity.level, 'exact');
    const drift = (await s.get('/v1/ops/findings?category=drift')).body.findings;
    assert.deepEqual(drift.map((f) => [f.title, f.code, f.observed, f.investigate]), [['moved', 'image-drift', 'boundry-ci:017807a with different content', true]]);
    const deployment = (await s.get('/v1/ops/records?kind=deployment')).body.records[0];
    assert.ok(deployment.facts.runningIn.includes('runtime:host-1/container/same'));
    assert.ok(!deployment.facts.runningIn.includes('runtime:host-1/container/moved'));
  } finally {
    await s.close();
  }
});

test('an open port is reachability only, an endpoint is the application, a command is neither, and nothing is functional', async () => {
  const s = await serve();
  try {
    const { host } = await populate(s);
    await host.send(docs.route({ name: 'http', upstreams: [{ url: 'http://127.0.0.1:9', check: 'GET /health', healthy: false }], health: 'down', provenance: seen(T0) }), T0);
    await host.send(docs.runtime({ name: 'endpoint', health: 'unhealthy', healthCheck: { kind: 'http', path: '/health' }, healthFailure: 'timeout', ports: [], provenance: seen(T0) }), T0);
    await host.send(docs.runtime({ name: 'command', health: 'healthy', healthCheck: { kind: 'command' }, ports: [], provenance: seen(T0) }), T0);
    const levels = async (id) => (await s.get(`/v1/ops/record?id=${id}`)).body.summary.checks.map((c) => `${c.level}:${c.result}${c.reason === 'timeout' ? ':timeout' : ''}`);
    assert.deepEqual(await levels('route:host-1/edge/web'), ['reachability:pass']);
    assert.deepEqual(await levels('route:host-1/edge/http'), ['application:fail']);
    assert.deepEqual(await levels('runtime:host-1/container/endpoint'), ['application:fail:timeout']);
    assert.deepEqual(await levels('runtime:host-1/container/command'), ['container:pass']);
    assert.equal((await s.get('/v1/ops/overview')).body.functionallyVerified, 0);
    const found = (await s.get('/v1/ops/findings?category=failure')).body.findings.map((f) => `${f.title}:${f.code}`);
    assert.deepEqual(found, ['http:route-down', 'endpoint:unhealthy', 'other:unhealthy']);
  } finally {
    await s.close();
  }
});

test('a password gives a session that reads, expires, and ends when the password changes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'intel-password-'));
  const file = join(dir, 'reader-password');
  const s = await serve({ env: { BOUNDRY_INTEL_PASSWORD_FILE: file } });
  const signIn = async (password) => {
    const response = await fetch(`${s.base}/v1/ops/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }) });
    return { status: response.status, body: await response.json() };
  };
  try {
    assert.equal((await signIn('anything at all')).body.code, 'PASSWORD_NOT_SET');
    await writeFile(file, await hashPassword('correct horse battery'));
    assert.equal((await signIn('wrong horse battery')).status, 401);
    const { status, body } = await signIn('correct horse battery');
    assert.equal(status, 200);
    const read = async (token) => (await s.get('/v1/ops/overview', { token })).status;
    assert.equal(await read(body.token), 200);
    assert.equal(await read('correct horse battery'.replace(/ /g, '-')), 401, 'the password itself is not a credential for reads');
    assert.equal(await read(READER), 200, 'programs keep the read token');
    s.clock.at = new Date(s.clock.at.getTime() + 13 * 3_600_000);
    assert.equal(await read(body.token), 401, 'expired');
    const next = (await signIn('correct horse battery')).body.token;
    await writeFile(file, await hashPassword('a different password'));
    assert.equal(await read(next), 401, 'the password changed');
  } finally {
    await s.close();
    await rm(dir, { recursive: true, force: true });
  }
});
