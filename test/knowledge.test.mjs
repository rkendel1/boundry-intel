/**
 * Boundry knowledge: ingestion from a real git repository, incremental re-ingestion, version-aware and provenance-
 * bearing context, the documented-but-not-implemented distinction, determinism, durability, the contract upgrade from
 * version 1, and the same answers through AppPort HTTP and MCP. Every test runs on a real local FeltDB with the
 * application contract enforced, against a fixture repository built with the real `git`.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createFeltDB, defineStateContract } from '@feltdb/core';
import { createRequest } from '@appport/protocol';
import { fromJSONSchema } from '@appport/schema';
import { readFileSync } from 'node:fs';

import { BOUNDRY_INTEL_CONTRACT, APPLICATION_NAME, APPLICATION_VERSION, prepare } from '../src/application.mjs';
import { KNOWLEDGE_COLLECTIONS, KnowledgeReader, KnowledgeStore, extractFile, ingestRepository, renderContext, roleOf, tokenize } from '../src/knowledge/index.mjs';
import { createIntelApplication } from '../src/capabilities.mjs';
import { createIntelHandler } from '../src/server.mjs';
import { resolveRuntimeConfig } from '../src/config.mjs';
import { IngestionMonitor, IntelInspector } from '../src/inspection.mjs';
import { knowledgeSourceDirs, storageReadiness } from '../src/main.mjs';
import { ConfigurationError } from '../src/config.mjs';
import { harness, docs } from './support.mjs';

const REPO = { owner: 'boundry-fixtures', name: 'kit' };
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_DATE: '2026-12-01T00:00:00Z', GIT_COMMITTER_DATE: process.env.FIXTURE_DATE ?? '2026-12-01T00:00:00Z' } }).trim();

const STORE_V1 = `/**
 * Opens a ledger store at a path. Returns a handle with read and write.
 */
export async function openStore(path, { readonly = false } = {}) {
  if (!path) {
    throw new Error('a path is required');
  }
  return { path, readonly };
}

export class Ledger {
  constructor(store) {
    this.store = store;
  }
}

function internalHelper() {
  return 1;
}
`;
const STORE_V2 = `${STORE_V1}
/** Closes a store opened by openStore. */
export async function closeStore(handle) {
  handle.closed = true;
}
`;
const TEST_FILE = `import test from 'node:test';
import { openStore } from '../src/store.mjs';

test('openStore refuses an empty path', async () => {
  await openStore('x');
});
`;
const README = `# Kit

A fixture kit.

## Opening and closing a store

Call \`openStore\` with a path, then \`closeStore\` when done. See \`Ledger\` and \`FIXTURE_ENV\`.

## Starters

Pick a starter with \`npx kit create\`.
`;
const PACKAGE = JSON.stringify({ name: '@fixture/kit', version: '1.0.0', description: 'A fixture kit for knowledge tests', dependencies: { '@feltdb/core': '>=0.21.0 <1.0.0' }, scripts: { test: 'node --test' } }, null, 2);
const STARTERS = JSON.stringify({ schema: 'fixture.starters/1', default: 'basic', starters: [{ id: 'basic', name: 'Basic', description: 'A small ledger app' }, { id: 'agent', name: 'Agent', description: 'An agent that proposes ledger entries' }] }, null, 2);

/** A git repository with two commits: v1 documents closeStore without implementing it; v2 implements it. */
async function fixtureRepo() {
  const dir = await mkdtemp(join(tmpdir(), 'knowledge-repo-'));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'fixture@example.invalid');
  git(dir, 'config', 'user.name', 'Fixture');
  await mkdir(join(dir, 'src'));
  await mkdir(join(dir, 'test'));
  await mkdir(join(dir, 'node_modules', 'dep'), { recursive: true });
  await writeFile(join(dir, 'src', 'store.mjs'), STORE_V1);
  await writeFile(join(dir, 'test', 'store.test.mjs'), TEST_FILE);
  await writeFile(join(dir, 'README.md'), README);
  await writeFile(join(dir, 'package.json'), PACKAGE);
  await writeFile(join(dir, 'starters.json'), STARTERS);
  await writeFile(join(dir, 'node_modules', 'dep', 'index.js'), 'export const ignored = 1;\n');
  git(dir, 'add', '-A', '-f');
  git(dir, 'commit', '-q', '-m', 'v1');
  const v1 = git(dir, 'rev-parse', 'HEAD');
  await writeFile(join(dir, 'src', 'store.mjs'), STORE_V2);
  git(dir, 'add', '-A');
  execFileSync('git', ['-C', dir, 'commit', '-q', '-m', 'v2: closeStore'], { env: { ...process.env, GIT_AUTHOR_DATE: '2026-12-02T00:00:00Z', GIT_COMMITTER_DATE: '2026-12-02T00:00:00Z' } });
  const v2 = git(dir, 'rev-parse', 'HEAD');
  return { dir, v1, v2, close: () => rm(dir, { recursive: true, force: true }) };
}

async function openKnowledge(path) {
  const dir = path ?? (await mkdtemp(join(tmpdir(), 'knowledge-db-')));
  const db = createFeltDB({ mode: 'local', namespace: 'boundry-intel', path: dir, access: 'shared' });
  await prepare(db);
  let t = Date.parse('2026-12-27T00:00:00Z');
  const store = new KnowledgeStore(db, { now: () => new Date((t += 1000)) });
  return { db, store, path: dir, close: async ({ keep = false } = {}) => { await db.close(); if (!keep) await rm(dir, { recursive: true, force: true }); } };
}

/* ------------------------------------------------ extraction ------------------------------------------------ */

test('extraction is deterministic and locates symbols, tests, sections, manifest facts and records', () => {
  assert.equal(roleOf('src/a.mjs'), 'implementation');
  assert.equal(roleOf('test/a.test.mjs'), 'test');
  assert.equal(roleOf('packages/x/package.json'), 'manifest');
  assert.equal(roleOf('docs/a.md'), 'documentation');
  assert.equal(roleOf('examples/tasks/src/app.ts'), 'example');

  const code = extractFile('src/store.mjs', STORE_V1);
  assert.deepEqual(code, extractFile('src/store.mjs', STORE_V1), 'same input, same units');
  const open = code.units.find((u) => u.name === 'openStore');
  assert.equal(open.kind, 'function');
  assert.equal(open.exported, true);
  assert.equal(open.lineStart, 4);
  assert.equal(open.lineEnd, 9, 'extent by brace balance');
  assert.equal(open.summary, 'Opens a ledger store at a path.');
  assert.equal(code.units.find((u) => u.name === 'internalHelper').exported, false);
  assert.ok(code.identifiers.includes('Ledger'));

  const t = extractFile('test/store.test.mjs', TEST_FILE);
  assert.equal(t.role, 'test');
  assert.ok(t.units.some((u) => u.kind === 'test' && u.name === 'openStore refuses an empty path'));
  assert.ok(t.identifiers.includes('openStore'));

  const md = extractFile('README.md', README);
  const section = md.units.find((u) => u.kind === 'section' && u.name === 'Opening and closing a store');
  assert.deepEqual(section.mentions, ['openStore', 'closeStore', 'Ledger', 'FIXTURE_ENV']);
  assert.equal(section.lineStart, 5);

  const pkg = extractFile('package.json', PACKAGE).units.find((u) => u.kind === 'package');
  assert.equal(pkg.name, '@fixture/kit');
  assert.deepEqual(pkg.facts.dependencies, ['@feltdb/core@>=0.21.0 <1.0.0']);
  const starters = extractFile('starters.json', STARTERS);
  assert.deepEqual(starters.units.filter((u) => u.kind === 'record').map((u) => u.name), ['basic', 'agent']);
  assert.equal(starters.units[0].facts.default, 'basic', 'top-level scalar facts of a JSON file');

  assert.deepEqual(tokenize('createFeltDB'), ['create', 'felt', 'db'], 'identifiers split into words');
  assert.deepEqual(tokenize('depends'), tokenize('dependencies'), 'depend, depends and dependencies meet');
});

/* ------------------------------------------------ ingestion ------------------------------------------------ */

test('ingestion records a complete snapshot with provenance, is idempotent, and re-ingests only changed blobs', async () => {
  const repo = await fixtureRepo();
  const k = await openKnowledge();
  try {
    const first = await ingestRepository(k.store, { dir: repo.dir, repository: REPO, rev: repo.v1, ref: 'main' });
    assert.equal(first.status, 'ingested');
    assert.equal(first.snapshot.commit, repo.v1);
    assert.equal(first.snapshot.repositoryId, 'repository:github.com/boundry-fixtures/kit');
    assert.equal(first.snapshot.locator, `https://github.com/boundry-fixtures/kit/tree/${repo.v1}`);
    assert.equal(first.snapshot.committedAt, '2026-12-01T00:00:00.000Z');
    assert.equal(first.stats.files, 5, 'node_modules is not knowledge');
    assert.equal(first.stats.extracted, 5);

    const again = await ingestRepository(k.store, { dir: repo.dir, repository: REPO, rev: repo.v1, ref: 'main' });
    assert.equal(again.status, 'unchanged', 'the same commit is not ingested twice');
    assert.deepEqual(again.snapshot, first.snapshot);

    const second = await ingestRepository(k.store, { dir: repo.dir, repository: REPO, rev: repo.v2, ref: 'main' });
    assert.equal(second.status, 'ingested');
    assert.equal(second.stats.extracted, 1, 'only src/store.mjs changed');
    assert.equal(second.stats.reused, 4);
    assert.equal(second.stats.units, first.stats.units + 1, 'closeStore is the one new unit');

    const reader = new KnowledgeReader(k.store);
    const snaps = await reader.snapshots();
    assert.deepEqual(snaps.map((s) => [s.commit, s.status]), [[repo.v2, 'current'], [repo.v1, 'historical']]);
  } finally {
    await k.close();
    await repo.close();
  }
});

/* ------------------------------------------------ context ------------------------------------------------ */

test('context answers are ranked, located, evidence-classified, excerpted from git, and version-aware', async () => {
  const repo = await fixtureRepo();
  const k = await openKnowledge();
  try {
    await ingestRepository(k.store, { dir: repo.dir, repository: REPO, rev: repo.v1, ref: 'main' });
    await ingestRepository(k.store, { dir: repo.dir, repository: REPO, rev: repo.v2, ref: 'main' });
    const reader = new KnowledgeReader(k.store, { sourceDir: () => repo.dir });

    const ctx = await reader.context({ question: 'How do I open a ledger store?', repository: 'boundry-fixtures/kit' });
    assert.equal(ctx.schema, 'boundry.context/1');
    assert.equal(ctx.snapshots.length, 1);
    assert.equal(ctx.snapshots[0].status, 'current');
    // The declaration and the section that documents it both answer this; both lead, and the declaration is located.
    assert.deepEqual(new Set(ctx.findings.slice(0, 2).map((f) => f.name)), new Set(['openStore', 'Opening and closing a store']));
    const top = ctx.findings.find((f) => f.name === 'openStore');
    assert.equal(top.basis, 'implementation');
    assert.equal(top.location.commit, repo.v2);
    assert.equal(top.location.path, 'src/store.mjs');
    assert.equal(top.location.blob, git(repo.dir, 'rev-parse', `${repo.v2}:src/store.mjs`), 'the blob is git\'s own id');
    assert.equal(top.location.url, `https://github.com/boundry-fixtures/kit/blob/${repo.v2}/src/store.mjs#L4-L9`);
    assert.deepEqual(top.evidence.testedBy, ['test/store.test.mjs']);
    assert.deepEqual(top.evidence.documentedIn, ['README.md#L1 Kit', 'README.md#L5 Opening and closing a store'], 'sorted by path and line; a section includes its subsections');
    assert.equal(top.excerpt.text, STORE_V1.split('\n').slice(3, 9).join('\n'), 'the excerpt is the source, read from git');
    assert.ok(ctx.limitations.length >= 4, 'an answer always states its limits');

    // Documented but not implemented: at v1 the README names closeStore and no code declares it; at v2 it does.
    const sectionAt = async (commit) => (await reader.context({ question: 'opening and closing a store', repository: 'kit', commit, kinds: ['section'] })).findings[0];
    const old = await sectionAt(repo.v1.slice(0, 10));
    assert.deepEqual(old.evidence.mentions, { implemented: ['openStore', 'Ledger'], notFoundInSnapshot: ['closeStore'] });
    assert.equal(old.snapshot.status, 'historical');
    const now = await sectionAt(repo.v2);
    assert.deepEqual(now.evidence.mentions, { implemented: ['openStore', 'closeStore', 'Ledger'], notFoundInSnapshot: [] });

    // An exact identifier steers ranking to what names it.
    assert.equal((await reader.context({ question: 'closeStore', repository: 'kit' })).findings[0].name, 'closeStore');
    assert.equal((await reader.context({ question: 'closeStore', repository: 'kit', commit: repo.v1 })).findings.some((f) => f.name === 'closeStore'), false, 'v1 has no closeStore');

    // Manifest facts and structured records are knowledge too.
    const deps = await reader.context({ question: 'which FeltDB version does @fixture/kit depend on', repository: 'kit' });
    assert.equal(deps.findings[0].kind, 'package');
    assert.deepEqual(deps.findings[0].evidence.facts.dependencies, ['@feltdb/core@>=0.21.0 <1.0.0']);
    const starters = await reader.context({ question: 'which starters exist and which is the default', repository: 'kit' });
    assert.ok(starters.findings.some((f) => f.kind === 'record' && f.name === 'agent'));

    // Deterministic: the same question gives the same answer, from a fresh reader (index rebuilt) too.
    const fresh = new KnowledgeReader(k.store, { sourceDir: () => repo.dir });
    assert.deepEqual(await fresh.context({ question: 'How do I open a ledger store?', repository: 'boundry-fixtures/kit' }), ctx);

    // Budget: a small budget drops excerpts before findings, and says how many it omitted.
    const lean = await reader.context({ question: 'store', repository: 'kit', budgetChars: 1000 });
    assert.ok(lean.budget.used <= 1000);
    assert.ok(lean.findings.every((f) => f.excerpt === null) || lean.findings.length < ctx.findings.length);

    // Every answer conforms to the normative schema, including the empty and the excerpt-less forms.
    const root = JSON.parse(readFileSync(new URL('../schema/boundry-context-1.schema.json', import.meta.url), 'utf8'));
    const contextSchema = fromJSONSchema(root, root);
    for (const answer of [ctx, old && (await reader.context({ question: 'opening', repository: 'kit', commit: repo.v1 })), lean, deps, starters, await reader.context({ question: 'x', repository: 'missing/repo' })]) {
      const r = contextSchema.validate(JSON.parse(JSON.stringify(answer)));
      assert.equal(r.ok, true, JSON.stringify(r.issues ?? r.errors ?? r).slice(0, 800));
    }
    assert.equal(contextSchema.validate({ ...ctx, findings: [{ ...ctx.findings[0], basis: 'rumour' }] }).ok, false, 'the schema refuses an unknown basis');

    // The budget keeps findings before excerpts: a budget that fits every finding without excerpts returns every finding.
    const roomy = await reader.context({ question: 'store ledger', repository: 'kit', limit: 6, budgetChars: 60_000 });
    const leanTotal = roomy.findings.reduce((n, f) => n + JSON.stringify({ ...f, excerpt: null }).length, 0);
    const tight = await reader.context({ question: 'store ledger', repository: 'kit', limit: 6, budgetChars: leanTotal + 10 });
    assert.deepEqual(tight.findings.map((f) => f.id), roomy.findings.map((f) => f.id), 'no finding is dropped to make room for an excerpt');
    assert.ok(tight.findings.some((f) => f.excerpt === null), 'excerpts give way instead');
    assert.equal(tight.budget.omitted, 0);
    assert.ok(tight.budget.used <= tight.budget.chars);

    // Rendering is provider-neutral text that keeps every citation.
    const text = renderContext(ctx);
    assert.match(text, /src\/store\.mjs:4-9/);
    assert.match(text, /named by tests: test\/store\.test\.mjs/);

    // Follow-up: a bounded source read at the pinned commit.
    const src = await reader.source({ repository: 'kit', commit: repo.v1, path: 'src/store.mjs', startLine: 4, endLine: 5 });
    assert.equal(src.text, 'export async function openStore(path, { readonly = false } = {}) {\n  if (!path) {');
    assert.equal(await reader.source({ repository: 'kit', path: 'node_modules/dep/index.js' }), null, 'only files in the snapshot');
  } finally {
    await k.close();
    await repo.close();
  }
});

test('without a source checkout an answer keeps locations, drops excerpts, and says so; an unknown repository is an empty answer', async () => {
  const repo = await fixtureRepo();
  const k = await openKnowledge();
  try {
    await ingestRepository(k.store, { dir: repo.dir, repository: REPO, rev: repo.v2 });
    const reader = new KnowledgeReader(k.store);
    const ctx = await reader.context({ question: 'open store', repository: 'kit' });
    assert.ok(ctx.findings.length > 0);
    assert.ok(ctx.findings.every((f) => f.excerpt === null && f.location.blob));
    assert.match(ctx.limitations[0], /No source checkout/);
    const none = await reader.context({ question: 'open store', repository: 'nope/missing' });
    assert.deepEqual(none.findings, []);
    assert.match(none.limitations[0], /No ingested snapshot matches repository "nope\/missing"/);
  } finally {
    await k.close();
    await repo.close();
  }
});

/* ------------------------------------------------ durability and the contract ------------------------------------------------ */

test('knowledge survives closing and reopening the store, and an interrupted ingestion leaves no snapshot', async () => {
  const repo = await fixtureRepo();
  const k = await openKnowledge();
  try {
    await ingestRepository(k.store, { dir: repo.dir, repository: REPO, rev: repo.v1 });
    await k.close({ keep: true });
    const again = await openKnowledge(k.path);
    try {
      const reader = new KnowledgeReader(again.store, { sourceDir: () => repo.dir });
      assert.equal((await reader.snapshots())[0].commit, repo.v1);
      assert.equal((await reader.context({ question: 'openStore', repository: 'kit' })).findings[0].name, 'openStore');

      // An ingestion that fails after storing some units writes no snapshot; the retry completes and reuses them.
      class FailingStore extends KnowledgeStore {
        async putSnapshot() { throw new Error('storage went away'); }
      }
      const failing = new FailingStore(again.db);
      await assert.rejects(ingestRepository(failing, { dir: repo.dir, repository: REPO, rev: repo.v2 }), /storage went away/);
      assert.equal((await reader.snapshots()).length, 1, 'no partial snapshot is visible');
      const retried = await ingestRepository(again.store, { dir: repo.dir, repository: REPO, rev: repo.v2 });
      assert.equal(retried.stats.extracted, 0, 'units stored before the failure are reused');
      assert.equal((await reader.snapshots()).length, 2);
    } finally {
      await again.close();
    }
  } finally {
    await repo.close();
  }
});

test('a version 1 Boundry Intel store evolves to the current version without touching its records', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'knowledge-upgrade-'));
  const v1Collections = Object.fromEntries(Object.entries(BOUNDRY_INTEL_CONTRACT.collections).filter(([name]) => !Object.values(KNOWLEDGE_COLLECTIONS).includes(name)));
  let db = createFeltDB({ mode: 'local', namespace: 'boundry-intel-registry', path: dir, access: 'shared' });
  try {
    await db.stateContract.evolve(defineStateContract({ name: APPLICATION_NAME, version: 1, collections: v1Collections }));
    const { RegistryStore } = await import('../src/store.mjs');
    const before = await new RegistryStore(db).assert(docs.product());
    assert.equal(before.status, 'recorded');
    await assert.rejects(db.collection('knowledge_snapshots').insert({ a: 1 }, 'x', { requireAbsent: true }), /not declared/);

    assert.equal(await prepare(db), true, 'version 1 is evolved');
    assert.equal((await db.stateContract.active()).version, APPLICATION_VERSION);
    assert.equal(await prepare(db), false, 'and only once');
    const after = await new RegistryStore(db).get('product:feltdb');
    assert.equal(after.digest, before.digest, 'the registry record keeps its digest');
    assert.equal(after.document.name, 'FeltDB', 'the registry record is intact');
  } finally {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------ AppPort and MCP ------------------------------------------------ */

test('models and agents reach knowledge through the same AppPort capabilities and MCP tools, read-only and authenticated', async () => {
  const repo = await fixtureRepo();
  const h = await harness();
  const READER = 'reader-token-that-is-also-32-chars-long';
  try {
    await ingestRepository(new KnowledgeStore(h.db), { dir: repo.dir, repository: REPO, rev: repo.v2, ref: 'main' });
    const config = resolveRuntimeConfig({ NODE_ENV: 'test', PORT: '0', BOUNDRY_INTEL_OPERATOR_TOKEN: 'operator-token-at-least-thirty-two-chars', BOUNDRY_INTEL_READER_TOKEN: READER });
    const readiness = storageReadiness(h.events);
    const inspector = new IntelInspector({ db: h.db, events: h.events, publishers: h.publishers, registry: h.store, monitor: new IngestionMonitor(), readiness, service: { name: 'boundry-intel', version: 'test', startedAt: new Date().toISOString(), storage: { mode: 'local' } } });
    const knowledge = new KnowledgeReader(new KnowledgeStore(h.db), { sourceDir: () => repo.dir });
    const application = createIntelApplication(inspector, { version: 'test', knowledge });
    const server = createServer(createIntelHandler({ config: { ...config, port: 0 }, publishers: h.publishers, events: h.events, readiness, application, monitor: new IngestionMonitor(), log: () => {} }));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = async (path, body, token = READER) => {
      const r = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}`, 'boundry-operator': 'knowledge-test' }, body: JSON.stringify(body) });
      return { status: r.status, body: await r.json() };
    };
    try {
      const appport = await post('/appport', createRequest({ requestId: 'req_k1', capability: { name: 'intel.knowledge.context', version: 1 }, input: { question: 'How do I open a ledger store?', repository: 'boundry-fixtures/kit', limit: 3 } }));
      assert.equal(appport.body.ok, true, JSON.stringify(appport.body));
      assert.ok(appport.body.output.findings.some((f) => f.name === 'openStore' && f.location.commit === repo.v2));

      const tools = (await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })).body.result.tools;
      for (const name of ['intel_knowledge_context', 'intel_knowledge_snapshots', 'intel_knowledge_source', 'intel_knowledge_coverage']) {
        const tool = tools.find((t) => t.name === name);
        assert.ok(tool, name);
        assert.equal(tool._appport?.effect ?? 'observation', 'observation', 'knowledge tools only observe');
      }
      const viaMcp = await post('/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'intel_knowledge_context', arguments: { question: 'How do I open a ledger store?', repository: 'boundry-fixtures/kit', limit: 3 } } });
      assert.equal(viaMcp.body.result.isError, undefined, JSON.stringify(viaMcp.body));
      assert.deepEqual(viaMcp.body.result.structuredContent, appport.body.output, 'MCP and AppPort give the same answer');

      const followUp = await post('/mcp', { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'intel_knowledge_source', arguments: { repository: 'kit', path: 'src/store.mjs', startLine: 21, endLine: 24 } } });
      assert.match(followUp.body.result.structuredContent.text, /export async function closeStore/);

      const refused = await post('/mcp', { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'intel_knowledge_context', arguments: { question: 'x'.repeat(5000) } } });
      assert.equal(refused.body.result.isError, true, 'input bounds are enforced');
      assert.equal((await post('/mcp', { jsonrpc: '2.0', id: 5, method: 'tools/list', params: {} }, 'wrong'.repeat(10))).status, 401);
    } finally {
      await new Promise((r) => server.close(r));
    }
  } finally {
    await h.close();
    await repo.close();
  }
});

test('the knowledge sources file resolves mirrors relative to itself; a missing or malformed one is a configuration error, not a crash', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'knowledge-sources-'));
  try {
    const file = join(dir, 'sources.json');
    await writeFile(file, JSON.stringify({ repositories: [{ owner: 'boundry-fixtures', name: 'kit', dir: '../mirrors/kit' }] }));
    assert.deepEqual([...knowledgeSourceDirs(file)], [['repository:github.com/boundry-fixtures/kit', join(dir, '..', 'mirrors', 'kit')]]);
    assert.equal(knowledgeSourceDirs(null).size, 0, 'optional');
    assert.throws(() => knowledgeSourceDirs(join(dir, 'missing.json')), (e) => e instanceof ConfigurationError && /ENOENT/.test(e.problems[0]));
    await writeFile(file, '{ not json');
    assert.throws(() => knowledgeSourceDirs(file), ConfigurationError);
    await writeFile(file, JSON.stringify({ repositories: [{ owner: 'x' }] }));
    assert.throws(() => knowledgeSourceDirs(file), (e) => e instanceof ConfigurationError && /must hold/.test(e.problems[0]));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
