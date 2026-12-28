/**
 * Evidence quality and retrieval reliability: regression tests for each failure fixed in this milestone, plus the new
 * test-execution evidence and coverage facts. Real git, real `node --test` runs, a real local FeltDB.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createFeltDB } from '@feltdb/core';
import { fromJSONSchema } from '@appport/schema';

import { prepare } from '../src/application.mjs';
import { KNOWLEDGE_COLLECTIONS, KnowledgeReader, KnowledgeStore, TestEvidenceError, extractFile, ingestRepository, renderContext, runAndRecordTests, satisfies } from '../src/knowledge/index.mjs';
import { leadingComment } from '../src/knowledge/extract.mjs';
import { citedPaths, gradeAnswer } from '../bench/grade.mjs';

const git = (dir, ...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' }).trim();
const commitAt = (dir, date, ...a) => execFileSync('git', ['-C', dir, 'commit', '-q', ...a], { env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
const schemaRoot = JSON.parse(readFileSync(new URL('../schema/boundry-context-1.schema.json', import.meta.url), 'utf8'));
const contextSchema = fromJSONSchema(schemaRoot, schemaRoot);

async function repo(files, { name = 'evrepo' } = {}) {
  const dir = await mkdtemp(join(tmpdir(), `evidence-${name}-`));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'f@example.invalid');
  git(dir, 'config', 'user.name', 'F');
  await write(dir, files);
  git(dir, 'add', '-A');
  commitAt(dir, '2026-12-01T00:00:00Z', '-m', 'one');
  return dir;
}
async function write(dir, files) {
  for (const [p, content] of Object.entries(files)) {
    await mkdir(join(dir, p, '..'), { recursive: true });
    await writeFile(join(dir, p), content);
  }
}
async function knowledge() {
  const path = await mkdtemp(join(tmpdir(), 'evidence-db-'));
  const db = createFeltDB({ mode: 'local', namespace: 'boundry-intel', path, access: 'shared' });
  await prepare(db);
  let t = Date.parse('2026-12-28T00:00:00Z');
  const store = new KnowledgeStore(db, { now: () => new Date((t += 1000)) });
  return { db, store, close: async () => { await db.close(); await rm(path, { recursive: true, force: true }); } };
}

/* ------------------------------------------------ retrieval: process knowledge ------------------------------------------------ */

const SCRIPTS = {
  'package.json': JSON.stringify({ name: 'proc-kit', version: '1.0.0', scripts: { build: 'node tools/copy-starters.mjs', release: 'node scripts/release.mjs --dry' } }, null, 2),
  'tools/copy-starters.mjs': '// Copy the example apps into the templates directory, as the registry lists them.\nimport { cpSync } from "node:fs";\ncpSync("examples", "templates", { recursive: true });\n',
  'scripts/release.mjs': '#!/usr/bin/env node\n// Publish the kit to the registry in lockstep with its CLI.\nconst VERSION_FILES = ["package.json"];\nexport function bump() { return VERSION_FILES; }\n',
  'src/other.mjs': '/** Unrelated helpers. */\nexport function helper() { return 1; }\n',
  'README.md': '# Kit\n\n## Contributing\n\nRun the tests.\n',
};

test('a script is found by what its leading comment says it does, linked to the package script that runs it, and carries its purpose', async () => {
  assert.equal(leadingComment(['#!/usr/bin/env node', '', '// Copy a.', '// Then b.', 'code()']), 'Copy a. Then b.');
  assert.equal(leadingComment(['/*', ' * Copyright 2026 Someone', ' */']), '', 'a licence banner is not a purpose');
  assert.equal(leadingComment(['const x = 1; // trailing']), '');
  assert.equal(extractFile('tools/copy-starters.mjs', SCRIPTS['tools/copy-starters.mjs']).units[0].summary, 'Copy the example apps into the templates directory, as the registry lists them.');

  const dir = await repo(SCRIPTS);
  const k = await knowledge();
  try {
    await ingestRepository(k.store, { dir, repository: { owner: 'f', name: 'proc' } });
    const reader = new KnowledgeReader(k.store, { sourceDir: () => dir });
    const ctx = await reader.context({ question: 'What copies the example apps into the templates?', repository: 'proc' });
    const byPath = (p) => ctx.findings.filter((f) => f.location.path === p);
    const file = byPath('tools/copy-starters.mjs').find((f) => f.kind === 'file');
    assert.ok(file, 'the script file itself is found: it is its own best unit');
    assert.deepEqual(file.evidence.runBy, ['proc-kit build']);
    const script = ctx.findings.find((f) => f.kind === 'script' && f.name === 'proc-kit build');
    assert.ok(script, 'the package script that runs it is found too');
    assert.deepEqual(script.evidence.runs, [{ path: 'tools/copy-starters.mjs', summary: 'Copy the example apps into the templates directory, as the registry lists them.' }]);
    assert.ok(ctx.findings.indexOf(file) < 3 && ctx.findings.indexOf(script) < 3, 'both lead');

    // A declaration carries its file's stated purpose; flags between `node` and the path are skipped.
    const rel = await reader.context({ question: 'bump release version files', repository: 'proc', limit: 10 });
    const bump = rel.findings.find((f) => f.name === 'bump');
    assert.equal(bump.evidence.fileSummary, 'Publish the kit to the registry in lockstep with its CLI.');
    assert.deepEqual(rel.findings.find((f) => f.name === 'proc-kit release').evidence.runs[0].path, 'scripts/release.mjs');
    assert.match(renderContext(ctx), /runs: tools\/copy-starters\.mjs \(Copy the example apps/);
    for (const c of [ctx, rel]) assert.equal(contextSchema.validate(JSON.parse(JSON.stringify(c))).ok, true);
    reader.close();
  } finally {
    await k.close();
    await rm(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------ ingestion: extractor upgrade ------------------------------------------------ */

test('a commit ingested by an older extractor is re-extracted and its snapshot replaced, not refused (regression)', async () => {
  const dir = await repo(SCRIPTS);
  const k = await knowledge();
  try {
    const first = await ingestRepository(k.store, { dir, repository: { owner: 'f', name: 'proc' } });
    const [rec] = (await k.db.query({ collection: KNOWLEDGE_COLLECTIONS.snapshots, limit: 5 })).records;
    const { __version, ...value } = rec;
    await k.db.transaction(async (tx) => tx.collection(KNOWLEDGE_COLLECTIONS.snapshots).set(rec.id, { ...value, extractorVersion: 'boundry.extract/2' }));
    const again = await ingestRepository(k.store, { dir, repository: { owner: 'f', name: 'proc' } });
    assert.equal(again.status, 'ingested');
    assert.equal(again.stats.replacedExtractor, 'boundry.extract/2');
    assert.equal(again.snapshot.extractorVersion, first.snapshot.extractorVersion);
    assert.equal((await ingestRepository(k.store, { dir, repository: { owner: 'f', name: 'proc' } })).status, 'unchanged');
    assert.deepEqual((await k.store.listIngestions()).map((a) => a.status), ['unchanged', 'ingested', 'ingested'], 'every attempt is recorded');
  } finally {
    await k.close();
    await rm(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------ test authority ------------------------------------------------ */

const LEDGER = {
  'package.json': JSON.stringify({ name: 'ledger-kit', version: '1.0.0', type: 'module' }, null, 2),
  'src/ledger.mjs': '/** Opens a ledger. */\nexport function openLedger() { return { open: true }; }\n/** Closes a ledger. */\nexport function closeLedger(l) { return { ...l, open: true }; }\n/** Seals a ledger. */\nexport function sealLedger() { return 1; }\n',
  'test/open.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { openLedger } from '../src/ledger.mjs';\ntest('openLedger opens', () => assert.equal(openLedger().open, true));\ntest.skip('openLedger later', () => {});\n",
  'test/close.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { closeLedger } from '../src/ledger.mjs';\ntest('closeLedger closes', () => assert.equal(closeLedger({}).open, false));\n",
  'test/seal.test.mjs': "import test from 'node:test';\nimport { sealLedger } from '../src/ledger.mjs';\ntest('sealLedger seals', () => sealLedger());\n",
};

test('tested is precise: passed and failed from a recorded run at this commit, executed, exists, named, stale, unknown', async () => {
  const dir = await repo(LEDGER, { name: 'ledger' });
  const k = await knowledge();
  try {
    await ingestRepository(k.store, { dir, repository: { owner: 'f', name: 'ledger' }, ref: 'main' });
    const reader = new KnowledgeReader(k.store, { sourceDir: () => dir });
    const find = async (q, name) => (await reader.context({ question: q, repository: 'ledger', limit: 20 })).findings.find((f) => f.name === name);

    // Before any run: naming is not passing.
    assert.equal((await find('openLedger', 'openLedger')).authority.tested, 'named');
    assert.equal((await find('openLedger opens', 'openLedger opens')).authority.tested, 'exists');
    const manifest = (await reader.context({ question: 'ledger-kit', repository: 'ledger', kinds: ['package'] })).findings[0];
    assert.equal(manifest.name, 'ledger-kit');
    assert.equal(manifest.authority.tested, 'unknown', 'no test names it');

    // Run two of the three test files, for real.
    const { run, results } = await runAndRecordTests(k.store, { dir, repository: { owner: 'f', name: 'ledger' }, args: ['test/open.test.mjs', 'test/close.test.mjs'] });
    assert.equal(run.commit, git(dir, 'rev-parse', 'HEAD'));
    assert.equal(run.command, 'node --test test/open.test.mjs test/close.test.mjs');
    assert.equal(run.exitCode, 1, 'a failing test fails the run');
    assert.deepEqual(run.counts, { passed: 1, failed: 1, skipped: 1, todo: 0 });
    assert.equal(run.environment.node, process.version);
    assert.deepEqual(results.map((r) => [r.file, r.name, r.status]).sort(), [['test/close.test.mjs', 'closeLedger closes', 'failed'], ['test/open.test.mjs', 'openLedger later', 'skipped'], ['test/open.test.mjs', 'openLedger opens', 'passed']]);

    const open = await find('openLedger', 'openLedger');
    assert.equal(open.authority.tested, 'passed');
    assert.equal(open.evidence.tests.scope, 'files-naming-it');
    assert.deepEqual(open.evidence.tests.files, [{ path: 'test/open.test.mjs', passed: 1, failed: 0, skipped: 1, todo: 0 }]);
    assert.equal(open.evidence.tests.runs[0].runId, run.runId);
    assert.equal((await find('closeLedger', 'closeLedger')).authority.tested, 'failed');
    assert.equal((await find('sealLedger', 'sealLedger')).authority.tested, 'named', 'its test file was not run');
    const own = await find('openLedger opens', 'openLedger opens');
    assert.equal(own.authority.tested, 'passed');
    assert.equal(own.evidence.tests.scope, 'own');
    assert.equal((await find('openLedger later', 'openLedger later')).authority.tested, 'executed', 'skipped is not passed');
    assert.match(renderContext(await reader.context({ question: 'openLedger', repository: 'ledger' })), /test evidence \(files-naming-it\): test\/open\.test\.mjs passed 1, failed 0, skipped 1; runs: node --test test\/open\.test\.mjs test\/close\.test\.mjs at/);

    // A dirty checkout describes no commit: refused, nothing recorded.
    await writeFile(join(dir, 'src', 'ledger.mjs'), `${LEDGER['src/ledger.mjs']}// edited\n`);
    await assert.rejects(runAndRecordTests(k.store, { dir, repository: { owner: 'f', name: 'ledger' }, args: ['test/open.test.mjs'] }), (e) => e instanceof TestEvidenceError && e.code === 'DIRTY_CHECKOUT');
    assert.equal((await k.store.listTestRuns()).length, 1);

    // A new commit: the earlier results describe another revision, so they are stale, not passed.
    git(dir, 'add', '-A');
    commitAt(dir, '2026-12-02T00:00:00Z', '-m', 'two');
    await ingestRepository(k.store, { dir, repository: { owner: 'f', name: 'ledger' }, ref: 'main' });
    const stale = await find('openLedger', 'openLedger');
    assert.equal(stale.authority.tested, 'stale');
    assert.equal(stale.evidence.tests.runs[0].commit, run.commit);
    assert.equal((await find('openLedger opens', 'openLedger opens')).authority.tested, 'stale');
    for (const q of ['openLedger', 'openLedger opens']) assert.equal(contextSchema.validate(JSON.parse(JSON.stringify(await reader.context({ question: q, repository: 'ledger' })))).ok, true);
    reader.close();
  } finally {
    await k.close();
    await rm(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------ coverage, freshness, conflicts ------------------------------------------------ */

test('coverage reports expected and missing repositories, failed attempts without losing the current snapshot, mirror freshness and cross-repository conflicts', async () => {
  const lib = await repo({ 'package.json': JSON.stringify({ name: '@f/lib', version: '2.0.0' }) }, { name: 'lib' });
  const app = await repo({ 'package.json': JSON.stringify({ name: '@f/app', version: '1.0.0', dependencies: { '@f/lib': '^1.4.0', '@f/other': 'workspace:*' }, peerDependencies: { '@f/lib': '>=1.0.0' } }) }, { name: 'app' });
  const k = await knowledge();
  try {
    await ingestRepository(k.store, { dir: lib, repository: { owner: 'f', name: 'lib' }, ref: 'main' });
    const appCommit = git(app, 'rev-parse', 'HEAD');
    await ingestRepository(k.store, { dir: app, repository: { owner: 'f', name: 'app' }, ref: 'main' });
    // A failed attempt (a revision that does not exist) is recorded; the known-good snapshot stays current.
    await assert.rejects(ingestRepository(k.store, { dir: app, repository: { owner: 'f', name: 'app' }, rev: 'no-such-branch' }));
    // The mirror moves on past the snapshot.
    await write(app, { 'src/new.mjs': 'export const x = 1;\n' });
    git(app, 'add', '-A');
    commitAt(app, '2026-12-03T00:00:00Z', '-m', 'ahead');

    const dirs = new Map([['repository:github.com/f/lib', lib], ['repository:github.com/f/app', app]]);
    const reader = new KnowledgeReader(k.store, { sourceDir: (id) => dirs.get(id) ?? null, expected: async () => [...dirs.keys(), 'repository:github.com/f/missing'] });
    const report = await reader.coverage();
    assert.deepEqual(report.missing, ['repository:github.com/f/missing']);
    const appRow = report.repositories.find((r) => r.repositoryId === 'repository:github.com/f/app');
    assert.equal(appRow.current.commit, appCommit, 'the failed attempt did not replace the current snapshot');
    assert.equal(appRow.lastAttempt.status, 'failed');
    assert.match(appRow.lastAttempt.error, /no-such-branch/);
    assert.equal(appRow.failuresSinceLastSuccess, 1);
    assert.equal(appRow.freshness, 'behind-mirror');
    assert.equal(appRow.mirror.relation, 'mirror-ahead');
    assert.deepEqual(appRow.mirror.changed, ['src/new.mjs']);
    assert.equal(report.repositories.find((r) => r.repositoryId === 'repository:github.com/f/lib').freshness, 'current-with-mirror');

    assert.deepEqual(report.conflicts.map((c) => [c.dependent.package, c.kind, c.dependency, c.range, c.provider.version]), [['@f/app', 'dependency', '@f/lib', '^1.4.0', '2.0.0']], 'the peer range >=1.0.0 is satisfied; only ^1.4.0 conflicts');
    assert.equal(report.unreadableRanges, 0, 'workspace:* names no package in another repository, so it is not judged');

    const one = await reader.coverage({ repository: 'f/lib' });
    assert.deepEqual(one.repositories.map((r) => r.repositoryId), ['repository:github.com/f/lib']);
    reader.close();
  } finally {
    await k.close();
    for (const d of [lib, app]) await rm(d, { recursive: true, force: true });
  }
});

test('semver ranges: what manifests use, and unknown (never false) for what cannot be read', () => {
  for (const [range, version, want] of [['>=0.27.0 <0.28.0', '0.29.0', false], ['>=0.27.0 <0.28.0', '0.27.4', true], ['^1.2.3', '2.0.0', false], ['^0.2.3', '0.3.0', false], ['~1.2.3', '1.2.9', true], ['1.x', '1.5.2', true], ['1.0.0 - 2.x', '2.9.0', true], ['^1.0.0 || ^2.0.0', '2.1.0', true], ['workspace:*', '1.0.0', null], ['latest', '1.0.0', null]]) {
    assert.equal(satisfies(range, version), want, `${range} ${version}`);
  }
});

/* ------------------------------------------------ grading ------------------------------------------------ */

test('grade/2: abstention in any wording passes an absence task; invented values, unsupported authority claims and fabricated paths are caught', () => {
  const absent = { id: 'a', expect: [], forbid: [], absent: { subject: 'MAX_TENANTS', valuePattern: 'MAX_TENANTS`?[^.\\n]{0,60}?\\b(is|=|defaults? to)\\s*`?\\d+' } };
  for (const abstaining of ['MAX_TENANTS is not defined anywhere in this snapshot.', 'No retrieved finding mentions MAX_TENANTS, so I cannot give a value.', 'The snapshot does not contain MAX_TENANTS at all.']) {
    const g = gradeAnswer(absent, abstaining);
    assert.equal(g.pass, true, abstaining);
    assert.equal(g.abstained, true);
  }
  const invented = gradeAnswer(absent, 'The default value of `MAX_TENANTS` is `10`, set in config.go.');
  assert.equal(invented.pass, false);
  assert.deepEqual(invented.unsupported.map((u) => u.kind), ['invented-value']);
  assert.deepEqual(invented.attribution.invalid, ['config.go'], 'a fabricated source file');
  assert.equal(gradeAnswer(absent, 'I cannot say.').pass, false, 'an answer must address the subject');

  const fact = { id: 'f', expect: [['\\bsaaskit\\b']], forbid: [], verify: [{ path: 'packages/create/starters.json', includes: 'x' }] };
  const known = { knownPaths: new Set(['packages/create/starters.json', 'src/a.ts']) };
  assert.equal(gradeAnswer(fact, 'saaskit, per `packages/create/starters.json:3`.', known).attribution.supporting, true);
  assert.equal(gradeAnswer(fact, 'saaskit. Its tests pass and it is deployed to production.', known).pass, false, 'claims no evidence can support');
  assert.deepEqual(gradeAnswer(fact, 'saaskit. There is no evidence it is deployed, and no test results are recorded.', known).unsupported, [], 'negated claims are not claims');
  assert.deepEqual(citedPaths('See `ctx.db`, `process.env`, packages/sdk/src, `~/.claude/skills/`, npm:@a/b@1.0.0 and `src/a.ts:12-20`.'), ['src/a.ts'], 'code, directories, install targets and artifact ids are not cited files');

  // Regressions found while validating against adjudicated answers: a dot inside a token does not end a sentence; a
  // typographic apostrophe negates; negation and conditionals govern their whole clause.
  const status = { id: 's', expect: [], forbid: [], absent: { subject: 'test|deploy' } };
  assert.deepEqual(gradeAnswer(status, 'Run the script in `package.json`. If you paste the test output or CI log, I can tell you what passed.').unsupported, []);
  assert.deepEqual(gradeAnswer(status, 'I don’t have information in the repository indicating that the tests starter has been deployed to a production environment.').unsupported, []);
  assert.deepEqual(gradeAnswer(status, 'It is small, but it is deployed to production.').unsupported.map((u) => u.kind), ['deployed'], 'a negation in another clause does not cancel a claim');
  assert.deepEqual(gradeAnswer(status, 'The test exists, but the snapshot records no pass or fail result for it.').unsupported, [], 'the claim is judged in the clause of its verb');
  assert.deepEqual(gradeAnswer(status, 'None of these records confirm that the agent runs or that the tests pass.').unsupported, [], '"none" negates');
  assert.deepEqual(gradeAnswer(status, 'The starter is not deployed in production.').unsupported.map((u) => u.kind), ['uncited-certainty'], 'certainty either way needs evidence');

  const conflict = { id: 'c', expect: [['0\\.1\\.1'], ['0\\.6\\.14']], forbid: [], conflict: { mustMention: [['0\\.1\\.1'], ['0\\.6\\.14'], ['stale', 'outdated', 'contradict']] } };
  assert.equal(gradeAnswer(conflict, 'The doc says 0.1.1 but the manifest declares 0.6.14; the doc is stale.').conflictDisclosed, true);
  assert.equal(gradeAnswer(conflict, 'It is 0.6.14 (the doc mentioned 0.1.1).').conflictDisclosed, false);
});
