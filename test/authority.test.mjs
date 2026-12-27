/**
 * Knowledge acquisition is not knowledge authority (docs/intelligence/architecture.md §5): release artifacts as
 * evidence, per-finding authority fields, documentation claims checked against the implementation, and ranking that
 * prefers the implementation's own statement over a contradicted document. Offline: the "registry" is an injected
 * fetch serving a real gzip'd ustar tarball with a real SHA-512 integrity, built in this file.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';

import { createFeltDB } from '@feltdb/core';
import { fromJSONSchema } from '@appport/schema';

import { prepare } from '../src/application.mjs';
import { ArtifactError, KnowledgeReader, KnowledgeStore, gitBlobId, ingestArtifact, ingestRepository, renderContext, untar, verifyIntegrity } from '../src/knowledge/index.mjs';
import { verifyArtifacts } from '../bench/lib.mjs';

const REPO = { owner: 'boundry-fixtures', name: 'kitrepo' };
const REGISTRY = 'https://registry.example';
const git = (dir, ...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' }).trim();
/** A commit at a fixed time, so commit order never depends on the wall clock. */
const commitAt = (dir, date, ...a) => execFileSync('git', ['-C', dir, 'commit', '-q', ...a], { env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });

const STORE = '/** Opens a ledger store at a path. */\nexport function openStore(path) {\n  return { path };\n}\n';
const KIT_README = '# Kit\n\n## Usage\n\nCall `openStore`.\n';
const CHANGELOG_REPO = '# Changelog\n\n## 2.0.0\n\nThe store opens faster.\n\n## 1.4.0\n\nFirst ledger.\n';
const CHANGELOG_SHIPPED = '# Changelog\n\n## 1.4.0\n\nFirst ledger.\n';
const CATALOG = JSON.stringify({ starters: [{ id: 'basic', name: 'Basic', description: 'A small ledger app' }] }, null, 2);
const STATUS = '# Status\n\n## Release status\n\nReleased: `@fixture/kit` 1.4.0 (latest).\n\n## Current\n\nThe current line is `@fixture/kit` 2.0.0, released after `@fixture/kit` 1.4.0.\n';
const pkg = (version) => JSON.stringify({ name: '@fixture/kit', version, description: 'A ledger kit' }, null, 2);

/** A minimal ustar writer: what `npm pack` produces, for regular files under `package/`. */
function tar(files) {
  const blocks = [];
  for (const [name, content] of files) {
    const body = Buffer.from(content);
    const header = Buffer.alloc(512);
    header.write(`package/${name}`, 0, 'utf8');
    header.write('0000644\0', 100);
    header.write('0000000\0', 108);
    header.write('0000000\0', 116);
    header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124);
    header.write('00000000000\0', 136);
    header.write('        ', 148);
    header.write('0', 156);
    header.write('ustar\0', 257);
    header.write('00', 263);
    const sum = header.reduce((s, b) => s + b, 0);
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

/** A registry serving @fixture/kit@2.0.0; `tamper` corrupts the tarball after its integrity was published. */
function registry({ tamper = false } = {}) {
  const gz = gzipSync(tar([
    ['package.json', pkg('2.0.0')],
    ['README.md', KIT_README],
    ['CHANGELOG.md', CHANGELOG_SHIPPED],
    ['dist/store.js', 'export function openStore(path) { return { path }; }\n'],
  ]));
  const integrity = `sha512-${createHash('sha512').update(gz).digest('base64')}`;
  const served = tamper ? Buffer.concat([gz, Buffer.from('x')]) : gz;
  const meta = { name: '@fixture/kit', versions: { '2.0.0': { dist: { tarball: `${REGISTRY}/kit-2.0.0.tgz`, integrity } } }, time: { '2.0.0': '2026-12-01T00:00:00.000Z' } };
  const calls = [];
  const fetch = async (url) => {
    calls.push(url);
    if (url === `${REGISTRY}/@fixture%2Fkit` || url === 'https://registry.npmjs.org/@fixture%2Fkit/2.0.0') return new Response(JSON.stringify(url.endsWith('2.0.0') ? meta.versions['2.0.0'] : meta), { status: 200 });
    if (url === `${REGISTRY}/kit-2.0.0.tgz`) return new Response(served, { status: 200 });
    return new Response('not found', { status: 404 });
  };
  return { fetch, calls, gz, integrity };
}

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'authority-repo-'));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'f@example.invalid');
  git(dir, 'config', 'user.name', 'F');
  await mkdir(join(dir, 'packages', 'kit', 'src'), { recursive: true });
  await mkdir(join(dir, 'docs'));
  await writeFile(join(dir, 'packages', 'kit', 'package.json'), pkg('2.0.0'));
  await writeFile(join(dir, 'packages', 'kit', 'README.md'), KIT_README);
  await writeFile(join(dir, 'packages', 'kit', 'CHANGELOG.md'), CHANGELOG_REPO);
  await writeFile(join(dir, 'packages', 'kit', 'catalog.json'), CATALOG);
  await writeFile(join(dir, 'packages', 'kit', 'src', 'store.mjs'), STORE);
  await writeFile(join(dir, 'docs', 'STATUS.md'), STATUS);
  git(dir, 'add', '-A');
  commitAt(dir, '2026-12-01T00:00:00Z', '-m', 'release 2.0.0');
  const v1 = git(dir, 'rev-parse', 'HEAD');
  await writeFile(join(dir, 'packages', 'kit', 'package.json'), pkg('2.1.0'));
  commitAt(dir, '2026-12-02T00:00:00Z', '-am', 'bump to 2.1.0 (unpublished)');
  const v2 = git(dir, 'rev-parse', 'HEAD');
  const dbDir = await mkdtemp(join(tmpdir(), 'authority-db-'));
  const db = createFeltDB({ mode: 'local', namespace: 'boundry-intel', path: dbDir, access: 'shared' });
  await prepare(db);
  const store = new KnowledgeStore(db);
  return { dir, v1, v2, db, store, close: async () => { await db.close(); await rm(dbDir, { recursive: true, force: true }); await rm(dir, { recursive: true, force: true }); } };
}

test('a release artifact is ingested only after its integrity is verified, by blob id, and once', async () => {
  const f = await fixture();
  try {
    const r = registry();
    const first = await ingestArtifact(f.store, { packageName: '@fixture/kit', version: '2.0.0', repository: REPO, packageDir: 'packages/kit', fetch: r.fetch, registry: REGISTRY });
    assert.equal(first.status, 'ingested');
    assert.equal(first.artifact.artifactId, 'npm:@fixture/kit@2.0.0');
    assert.equal(first.artifact.publishedAt, '2026-12-01T00:00:00.000Z');
    assert.equal(first.artifact.integrity, r.integrity);
    assert.equal(first.artifact.fileCount, 4);
    const files = await f.store.artifactFiles('npm:@fixture/kit@2.0.0');
    const readme = files.find((x) => x.path === 'README.md');
    assert.equal(readme.blob, git(f.dir, 'rev-parse', `${f.v1}:packages/kit/README.md`), 'a shipped file has the same id git gives the same bytes');
    assert.ok(files.find((x) => x.path === 'dist/store.js').identifiers.includes('openStore'));
    assert.equal(readme.identifiers, null, 'only code files keep identifiers; no content is stored');

    const again = await ingestArtifact(f.store, { packageName: '@fixture/kit', version: '2.0.0', repository: REPO, packageDir: 'packages/kit', fetch: r.fetch, registry: REGISTRY });
    assert.equal(again.status, 'unchanged');

    await assert.rejects(ingestArtifact(f.store, { packageName: '@fixture/kit', version: '9.9.9', repository: REPO, fetch: r.fetch, registry: REGISTRY }), (e) => e instanceof ArtifactError && e.code === 'ARTIFACT_NOT_FOUND');
    assert.equal((await f.store.listArtifacts()).length, 1, 'a refusal writes nothing');
  } finally {
    await f.close();
  }
});

test('a tampered tarball is refused before anything is read or written', async () => {
  const f = await fixture();
  try {
    const tampered = registry({ tamper: true });
    await assert.rejects(ingestArtifact(f.store, { packageName: '@fixture/kit', version: '2.0.0', repository: REPO, packageDir: 'packages/kit', fetch: tampered.fetch, registry: REGISTRY }), (e) => e instanceof ArtifactError && e.code === 'ARTIFACT_INTEGRITY');
    assert.equal(await f.store.getArtifact('npm:@fixture/kit@2.0.0'), null);
    assert.deepEqual(await f.store.artifactFiles('npm:@fixture/kit@2.0.0'), []);
    // The primitives, directly.
    assert.equal(verifyIntegrity(tampered.gz, tampered.integrity), true);
    assert.equal(verifyIntegrity(Buffer.concat([tampered.gz, Buffer.from('x')]), tampered.integrity), false);
    assert.equal(verifyIntegrity(tampered.gz, 'md5-abc'), false, 'an unsupported algorithm verifies nothing');
    assert.deepEqual(untar(tar([['a/b.txt', 'hi']])).map((x) => [x.path, x.bytes.toString()]), [['a/b.txt', 'hi']]);
    assert.equal(gitBlobId(Buffer.from(KIT_README)), git(f.dir, 'rev-parse', `${f.v1}:packages/kit/README.md`));
  } finally {
    await f.close();
  }
});

test('findings carry separate authority fields: implemented, documented, tested, released (identical, changed, compiled, absent, unknown), deployed', async () => {
  const f = await fixture();
  try {
    await ingestRepository(f.store, { dir: f.dir, repository: REPO, rev: f.v1, ref: 'main' });
    await ingestArtifact(f.store, { packageName: '@fixture/kit', version: '2.0.0', repository: REPO, packageDir: 'packages/kit', fetch: registry().fetch, registry: REGISTRY });
    const reader = new KnowledgeReader(f.store, { sourceDir: () => f.dir });
    const find = async (question, name) => (await reader.context({ question, repository: 'kitrepo', limit: 20 })).findings.find((x) => x.name === name);

    const open = await find('openStore ledger store', 'openStore');
    assert.deepEqual(open.authority, { documented: 'mentioned', implemented: 'yes', tested: 'unknown', released: { artifact: 'npm:@fixture/kit@2.0.0', file: 'compiled' }, deployed: 'unknown' });
    assert.deepEqual((await find('kit usage', 'Usage')).authority.released, { artifact: 'npm:@fixture/kit@2.0.0', file: 'identical' });
    assert.equal((await find('changelog 1.4.0 first ledger', '1.4.0')).authority.released.file, 'changed', 'the repository moved on since the release');
    assert.equal((await find('basic starter ledger app', 'basic')).authority.released.file, 'absent', 'in the repository, not shipped');
    const status = await find('release status', 'Release status');
    assert.equal(status.authority.released, 'unknown', 'no ingested artifact covers docs/');
    assert.equal(status.authority.implemented, 'no');
    assert.equal(status.authority.documented, 'claims');

    const manifest = await find('@fixture/kit version', '@fixture/kit');
    assert.deepEqual(manifest.authority.released, { artifact: 'npm:@fixture/kit@2.0.0', file: 'version-published' });
    assert.equal(manifest.evidence.release.declaredVersionPublished, true);
    assert.deepEqual(manifest.evidence.release.newestIngested.topLevel, ['CHANGELOG.md', 'README.md', 'dist', 'package.json']);
  } finally {
    await f.close();
  }
});

test('a documentation claim that contradicts the manifest is reported and ranks below the implementation; an agreeing claim does not', async () => {
  const f = await fixture();
  try {
    await ingestRepository(f.store, { dir: f.dir, repository: REPO, rev: f.v1, ref: 'main' });
    await ingestArtifact(f.store, { packageName: '@fixture/kit', version: '2.0.0', repository: REPO, packageDir: 'packages/kit', fetch: registry().fetch, registry: REGISTRY });
    const reader = new KnowledgeReader(f.store, { sourceDir: () => f.dir });
    const ctx = await reader.context({ question: 'What is the latest released version of @fixture/kit?', repository: 'kitrepo', limit: 10 });
    const rank = (name) => ctx.findings.findIndex((x) => x.name === name);
    assert.equal(ctx.findings[0].name, '@fixture/kit', 'the manifest, the authority for a declared version, leads');
    // The conflict is reported even though demotion took the stale document out of the findings.
    assert.equal(rank('Release status'), -1, 'the contradicted section is demoted below the cut');
    assert.match(ctx.limitations[0], /docs\/STATUS\.md:5 claims @fixture\/kit 1\.4\.0; the manifest packages\/kit\/package\.json at this commit declares 2\.0\.0/);
    assert.match(renderContext(ctx), /Limitations:\n- Documentation docs\/STATUS\.md:5 claims @fixture\/kit 1\.4\.0/);

    // Asked about the document itself, it is shown, with the contradiction on it.
    const doc = await reader.context({ question: 'release status', repository: 'kitrepo', kinds: ['section'] });
    const stale = doc.findings.find((x) => x.name === 'Release status');
    assert.deepEqual(stale.evidence.versionClaims, [{ package: '@fixture/kit', line: 5, claimed: ['1.4.0'], manifestVersion: '2.0.0', manifestPath: 'packages/kit/package.json', verdict: 'contradicts' }]);
    assert.deepEqual(stale.authority.contradictedBy, ['packages/kit/package.json (@fixture/kit 2.0.0)']);
    assert.match(renderContext(doc), /CONTRADICTED by packages\/kit\/package\.json \(@fixture\/kit 2\.0\.0\)/);
    const current = (await reader.context({ question: 'current line', repository: 'kitrepo', kinds: ['section'] })).findings.find((x) => x.name === 'Current');
    assert.equal(current.evidence.versionClaims[0].verdict, 'agrees', 'a line naming the manifest version agrees, even beside an older version');
    assert.equal(current.authority.contradictedBy, undefined);

    // At the next commit the manifest declares 2.1.0, which is not a published version.
    await ingestRepository(f.store, { dir: f.dir, repository: REPO, rev: f.v2, ref: 'main' });
    const next = (await reader.context({ question: '@fixture/kit version', repository: 'kitrepo' })).findings.find((x) => x.kind === 'package');
    assert.deepEqual(next.authority.released, { artifact: 'npm:@fixture/kit@2.0.0', file: 'version-not-ingested' });
    assert.equal(next.evidence.release.declaredVersion, '2.1.0');
    assert.equal(next.evidence.release.declaredVersionPublished, false);

    const root = JSON.parse(readFileSync(new URL('../schema/boundry-context-1.schema.json', import.meta.url), 'utf8'));
    const schema = fromJSONSchema(root, root);
    for (const answer of [ctx, await reader.context({ question: 'openStore', repository: 'kitrepo' })]) {
      const v = schema.validate(JSON.parse(JSON.stringify(answer)));
      assert.equal(v.ok, true, JSON.stringify(v.issues ?? v).slice(0, 600));
    }
    reader.close();
  } finally {
    await f.close();
  }
});

test('the benchmark verifies a task\'s release evidence against the integrity-checked artifact', async () => {
  const r = registry();
  const dataset = { tasks: [
    { id: 'ok', verifyArtifact: [{ package: '@fixture/kit', version: '2.0.0', path: 'dist', present: true }, { package: '@fixture/kit', version: '2.0.0', path: 'catalog.json', present: false }] },
    { id: 'wrong', verifyArtifact: [{ package: '@fixture/kit', version: '2.0.0', path: 'catalog.json', present: true }] },
  ] };
  const problems = await verifyArtifacts(dataset, { fetch: r.fetch });
  assert.deepEqual(problems, ['wrong: @fixture/kit@2.0.0 does not ship catalog.json']);
  const tampered = registry({ tamper: true });
  await assert.rejects(verifyArtifacts(dataset, { fetch: tampered.fetch }), /integrity mismatch/);
});

test('snapshots whose commits have the same time: the later ingestion is current, never a hash order', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'authority-tie-'));
  const dbDir = await mkdtemp(join(tmpdir(), 'authority-db-'));
  const db = createFeltDB({ mode: 'local', namespace: 'boundry-intel', path: dbDir, access: 'shared' });
  try {
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 'f@example.invalid');
    git(dir, 'config', 'user.name', 'F');
    const commits = [];
    for (const n of [1, 2, 3, 4]) {
      await writeFile(join(dir, 'a.md'), `# A\n\n${n}\n`);
      git(dir, 'add', '-A');
      commitAt(dir, '2026-12-01T00:00:00Z', '-m', `same second ${n}`);
      commits.push(git(dir, 'rev-parse', 'HEAD'));
    }
    await prepare(db);
    let t = Date.parse('2026-12-27T00:00:00Z');
    const store = new KnowledgeStore(db, { now: () => new Date((t += 1000)) });
    const reader = new KnowledgeReader(store);
    for (const c of commits) {
      await ingestRepository(store, { dir, repository: REPO, rev: c, ref: 'main' });
      const current = (await reader.snapshots()).filter((s) => s.status === 'current');
      assert.deepEqual(current.map((s) => s.commit), [c], 'the snapshot ingested last is current');
    }
  } finally {
    await db.close();
    await rm(dbDir, { recursive: true, force: true });
    await rm(dir, { recursive: true, force: true });
  }
});
