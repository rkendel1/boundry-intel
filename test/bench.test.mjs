/**
 * The deterministic parts of the benchmark and the training generator: grading, retrieval scoring, dataset evidence
 * verification against git, and generation that keeps only source-validated examples and honours held-out paths.
 * No model is called here.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createFeltDB } from '@feltdb/core';

import { prepare } from '../src/application.mjs';
import { KnowledgeStore, ingestRepository } from '../src/knowledge/index.mjs';
import { grade, retrievalScore, verifyDataset, parseModel } from '../bench/lib.mjs';
import { generate } from '../bench/training/generate.mjs';

const git = (dir, ...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' }).trim();

async function repo() {
  const dir = await mkdtemp(join(tmpdir(), 'bench-repo-'));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'f@example.invalid');
  git(dir, 'config', 'user.name', 'F');
  await mkdir(join(dir, 'src'));
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: '@fixture/kit', version: '2.1.0', dependencies: { '@feltdb/core': '0.21.0' }, bin: { kit: 'bin/kit.js' }, scripts: { test: 'node --test' } }, null, 2));
  await writeFile(join(dir, 'src', 'ledger.mjs'), '/** Opens a durable ledger at the given path and returns its handle. */\nexport function openLedger(path) {\n  return { path };\n}\n');
  await writeFile(join(dir, 'README.md'), '# Kit\n\n## API\n\nCall `openLedger`, then `sealLedger` when done.\n');
  await writeFile(join(dir, 'held.json'), JSON.stringify({ starters: [{ id: 'basic', name: 'Basic', description: 'A small ledger app' }] }));
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'one');
  return { dir, commit: git(dir, 'rev-parse', 'HEAD') };
}

test('grading is deterministic: every expect group must match, no forbid may', () => {
  const task = { expect: [['\\bbasic\\b'], ['npm run build', 'pnpm build']], forbid: ['\\bagent is the default'] };
  assert.deepEqual(grade(task, 'The default is basic; verify with npm run build.'), { pass: true, groups: [1, 1], forbidden: [], coverage: 1 });
  assert.equal(grade(task, 'basic').pass, false);
  assert.equal(grade(task, 'basic, pnpm build, but agent is the default').pass, false);
  assert.equal(grade(task, null).coverage, 0);
  const ctx = { findings: [{ location: { path: 'a.md' } }, { location: { path: 'templates/catalog.json' } }] };
  assert.deepEqual(retrievalScore({ verify: [{ path: 'templates/catalog.json' }] }, ctx), { hit: true, rank: 2, reciprocalRank: 0.5 });
  assert.equal(retrievalScore({ verify: [{ path: 'x' }] }, ctx).hit, false);
  assert.deepEqual(parseModel('nebius:Qwen/Qwen3-30B-A3B-Instruct-2507'), { provider: 'nebius', model: 'Qwen/Qwen3-30B-A3B-Instruct-2507', spec: 'nebius:Qwen/Qwen3-30B-A3B-Instruct-2507' });
  assert.throws(() => parseModel('nowhere:model'), /unknown provider/);
});

test('a dataset whose evidence does not hold in git is refused', async () => {
  const r = await repo();
  try {
    const ok = { commit: r.commit, tasks: [{ id: 't1', verify: [{ path: 'package.json', includes: '"version": "2.1.0"' }] }] };
    assert.deepEqual(verifyDataset(ok, r.dir), []);
    const bad = { commit: r.commit, tasks: [{ id: 't1', verify: [{ path: 'package.json', includes: '"version": "9.9.9"' }, { path: 'missing.md', includes: 'x' }] }] };
    const problems = verifyDataset(bad, r.dir);
    assert.equal(problems.length, 2);
    assert.match(problems[0], /does not contain/);
    assert.match(problems[1], /is not in/);
  } finally {
    await rm(r.dir, { recursive: true, force: true });
  }
});

test('training generation keeps only source-validated examples, carries provenance and permission, and honours held-out paths', async () => {
  const r = await repo();
  const dbDir = await mkdtemp(join(tmpdir(), 'bench-db-'));
  const db = createFeltDB({ mode: 'local', namespace: 'boundry-intel', path: dbDir, access: 'shared' });
  try {
    await prepare(db);
    const store = new KnowledgeStore(db);
    const { snapshot } = await ingestRepository(store, { dir: r.dir, repository: { owner: 'fixtures', name: 'kit' } });
    const all = await generate({ store, snapshot, dir: r.dir });
    const gens = all.examples.map((e) => e.task.generator).sort();
    assert.ok(gens.includes('package.facts') && gens.includes('package.script') && gens.includes('symbol.purpose') && gens.includes('starter.record'), gens.join(','));
    const negative = all.examples.find((e) => e.task.generator === 'doc.unimplemented');
    assert.match(negative.messages[1].content, /sealLedger/, 'documented, named by no code');
    assert.equal(negative.quality.tier, 'derived-negative');
    assert.equal(all.examples.some((e) => /openLedger, mentioned/.test(e.messages[1].content)), false, 'an implemented name is never a negative');
    for (const e of all.examples) {
      assert.equal(e.provenance.commit, r.commit);
      assert.match(e.provenance.blob, /^[0-9a-f]{40}$/);
      assert.equal(e.permission.use, 'internal-training-only', 'private by default');
      assert.match(e.id, /^bte_[0-9a-f]{24}$/);
    }
    const again = await generate({ store, snapshot, dir: r.dir });
    assert.deepEqual(again.examples.map((e) => e.id), all.examples.map((e) => e.id), 'deterministic');

    const held = await generate({ store, snapshot, dir: r.dir, holdoutPaths: new Set(['held.json']) });
    assert.equal(held.examples.some((e) => e.provenance.path === 'held.json'), false, 'held-out paths are never cited');
  } finally {
    await db.close();
    await rm(dbDir, { recursive: true, force: true });
    await rm(r.dir, { recursive: true, force: true });
  }
});
