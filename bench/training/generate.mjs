#!/usr/bin/env node
/**
 * Generates `boundry.training-example/1` examples (docs/intelligence/training-dataset-spec.md) from an ingested
 * repository snapshot, deterministically, and validates every one against the source before keeping it.
 *
 *   node bench/training/generate.mjs --source <checkout> --owner <owner> --name <repo> --commit <sha>
 *        [--holdout <frozen eval set JSON>]... [--visibility private] [--out <file.jsonl>]
 *
 * Output derived from a private repository belongs in the private rkendel1/boundry-knowledge repository (--out there).
 *
 * Generators (each a fixed template over extracted facts; no model writes a question or an answer):
 * - starter.record     a structured record (e.g. a starter in a starters manifest): what it is, what it requires
 * - package.facts      a package manifest: version, runtime dependencies, binaries
 * - package.script     how to run a package script
 * - symbol.purpose     an exported, documented symbol: what it does and where it is declared
 * - doc.unimplemented  a documented API-shaped name that no code file in the snapshot names at all: not declared, not
 *                      imported, not called (a NEGATIVE example, tier derived-negative; excluded from the default mix)
 *
 * Validation: the answer's load-bearing strings must occur in the git blob at the cited lines' file. An example that
 * fails validation is dropped and counted, never kept.
 *
 * Contamination: every path a frozen evaluation set uses as evidence is held out entirely: no example cites it.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { createFeltDB } from '@feltdb/core';
import { digestOf } from '@appport/protocol';

import { prepare } from '../../src/application.mjs';
import { KnowledgeStore, ingestRepository, readBlobs } from '../../src/knowledge/index.mjs';

export const GENERATOR_VERSION = 'boundry.generate/1';
const SYSTEM = 'You are an engineer who knows the Boundry software ecosystem. Answer precisely and cite the file.';

const cite = (u) => `${u.path}:${u.lineStart}${u.lineEnd !== u.lineStart ? `-${u.lineEnd}` : ''}`;

/** Fixed templates over one unit. Each returns { generator, question, answer, mustContain[] } or null. */
function templatesFor(u, { packageName }) {
  const out = [];
  const facts = u.attributes?.facts ?? {};
  if (u.kind === 'record' && u.summary) {
    out.push({ generator: 'starter.record', question: `In ${packageName ?? 'this repository'}, what is "${u.name}" as defined in ${u.path}?`, answer: `"${u.name}" (${cite(u)}): ${u.summary}`, mustContain: [u.name, u.summary.replace(/…$/, '').slice(0, 60)] });
    if (Array.isArray(facts.requires)) {
      out.push({ generator: 'starter.record', question: `What does "${u.name}" (${u.path}) require to run fully?`, answer: facts.requires.length ? `${facts.requires.join('; ')} (${cite(u)})` : `Nothing beyond the defaults: its requires list is empty (${cite(u)}).`, mustContain: facts.requires.length ? [facts.requires[0].slice(0, 40)] : [u.name] });
    }
  }
  if (u.kind === 'package' && facts.version) {
    out.push({ generator: 'package.facts', question: `What version is the ${u.name} package declared at in ${u.path}?`, answer: `${u.name} is at version ${facts.version} (${cite(u)}).`, mustContain: [`"version": "${facts.version}"`] });
    if (facts.dependencies?.length) {
      const deps = facts.dependencies.slice(0, 12);
      out.push({ generator: 'package.facts', question: `What are the runtime dependencies of ${u.name}?`, answer: `${deps.join(', ')}${facts.dependencies.length > deps.length ? ', …' : ''} (${cite(u)}).`, mustContain: deps.slice(0, 3).map((d) => d.slice(0, d.lastIndexOf('@') > 0 ? d.lastIndexOf('@') : d.length)) });
    }
    if (facts.bin && Object.keys(facts.bin).length) {
      const bins = Object.keys(facts.bin);
      out.push({ generator: 'package.facts', question: `Which command-line programs does ${u.name} install?`, answer: `${bins.join(', ')} (${cite(u)}).`, mustContain: bins.slice(0, 3) });
    }
  }
  if (u.kind === 'script') {
    const [pkg, script] = [u.name.slice(0, u.name.lastIndexOf(' ')), u.name.slice(u.name.lastIndexOf(' ') + 1)];
    const command = u.signature.slice(u.signature.indexOf(': ') + 2);
    if (command && !command.endsWith('…')) out.push({ generator: 'package.script', question: `In ${pkg}, what does \`npm run ${script}\` run?`, answer: `\`${command}\` (${cite(u)}).`, mustContain: [command.slice(0, 60)] });
  }
  if (['function', 'class'].includes(u.kind) && u.exported && u.summary && u.summary.length >= 25 && u.role === 'implementation') {
    out.push({ generator: 'symbol.purpose', question: `What does ${u.name} in ${u.path} do?`, answer: `${u.summary} It is declared at ${cite(u)}.`, mustContain: [u.name, u.summary.replace(/…$/, '').split(' ').slice(0, 6).join(' ')] });
  }
  return out;
}

export async function generate({ store, snapshot, dir, holdoutPaths = new Set(), visibility = 'private' }) {
  const { units } = await store.unitsOf(snapshot);
  const pkgOf = new Map(units.filter((u) => u.kind === 'package').map((u) => [u.path.replace(/package\.json$/, ''), u.name]));
  const packageFor = (path) => [...pkgOf.entries()].filter(([prefix]) => path.startsWith(prefix)).sort((a, b) => b[0].length - a[0].length)[0]?.[1] ?? null;
  const symbols = new Set(units.filter((u) => ['function', 'class', 'constant', 'type', 'export'].includes(u.kind) && u.role !== 'test').map((u) => u.name));
  // Every identifier any code file names (declared, imported or used). A documented name outside this set is named by
  // no code at all; one inside it may come from a dependency, which is not evidence of anything missing.
  const named = new Set(units.filter((u) => u.kind === 'file').flatMap((u) => u.attributes?.identifiers ?? []));

  const candidates = [];
  for (const u of units) {
    if (holdoutPaths.has(u.path)) continue;
    for (const t of templatesFor(u, { packageName: packageFor(u.path) })) candidates.push({ ...t, unit: u, tier: 'verified-from-source' });
    if (u.kind === 'section' && u.role === 'documentation') {
      for (const m of u.attributes?.mentions ?? []) {
        if (/^[a-z][a-zA-Z0-9]{3,}$/.test(m) && /[A-Z]/.test(m) && !symbols.has(m) && !named.has(m)) {
          candidates.push({ generator: 'doc.unimplemented', question: `Is ${m}, mentioned in ${u.path} ("${u.name}"), declared anywhere in the repository at this commit?`, answer: `No declaration of ${m} was found in this snapshot; it is only mentioned in documentation (${cite(u)}). Treat it as documented but not shown to be implemented, and check the source before relying on it.`, mustContain: [m], unit: u, tier: 'derived-negative' });
        }
      }
    }
  }

  // Validation against the source: read every cited blob once.
  const texts = await readBlobs(dir, [...new Set(candidates.map((c) => c.unit.blob))]);
  const kept = [];
  const dropped = [];
  for (const c of candidates) {
    const text = texts.get(c.unit.blob) ?? '';
    const missing = c.mustContain.filter((s) => !text.includes(s));
    if (missing.length) { dropped.push({ generator: c.generator, path: c.unit.path, missing }); continue; }
    const body = {
      schema: 'boundry.training-example/1',
      task: { type: 'qa', generator: c.generator, generatorVersion: GENERATOR_VERSION },
      messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: c.question }, { role: 'assistant', content: c.answer }],
      provenance: { repositoryId: snapshot.repositoryId, commit: snapshot.commit, path: c.unit.path, lineStart: c.unit.lineStart, lineEnd: c.unit.lineEnd, blob: c.unit.blob, extractorVersion: snapshot.extractorVersion },
      quality: { tier: c.tier, validation: { method: 'source-contains', checked: c.mustContain } },
      permission: { source: 'boundry-owned-repository', visibility, use: visibility === 'public' ? 'training' : 'internal-training-only' },
      split: 'train',
    };
    kept.push({ id: `bte_${digestOf(body).slice(7, 31)}`, ...body });
  }
  // One example per (generator, question): duplicates come from identical units in several files (e.g. copied templates).
  const seen = new Set();
  // Copies (a template synced from an example, a vendored file) give the same fact at several paths: keep the first by
  // path, so the curriculum does not over-weight whatever happens to be copied.
  const factKey = (e) => `${e.task.generator}\u0000${e.messages[1].content.replace(/ in \S+ do\?$| \([^)]*\)/g, '')}\u0000${e.messages[2].content.replace(/\S+:\d+(-\d+)?/g, '')}`;
  const examples = kept
    .sort((a, b) => (a.provenance.path < b.provenance.path ? -1 : a.provenance.path > b.provenance.path ? 1 : 0))
    .filter((e) => { const k = factKey(e); if (seen.has(k)) return false; seen.add(k); return true; })
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  return { examples, dropped, candidates: candidates.length };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { values } = parseArgs({ options: { source: { type: 'string' }, owner: { type: 'string' }, name: { type: 'string' }, commit: { type: 'string', default: 'HEAD' }, holdout: { type: 'string', multiple: true, default: [] }, visibility: { type: 'string', default: 'private' }, out: { type: 'string' } } });
  const holdoutPaths = new Set(values.holdout.flatMap((p) => JSON.parse(readFileSync(p, 'utf8')).tasks.flatMap((t) => t.verify.map((v) => v.path))));
  const tmp = await mkdtemp(join(tmpdir(), 'boundry-generate-'));
  // An interrupted run (Ctrl-C, a kill) must not leave its temporary store behind.
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { rmSync(tmp, { recursive: true, force: true }); process.exit(130); });
  const db = createFeltDB({ mode: 'local', namespace: 'boundry-intel', path: tmp, access: 'shared' });
  try {
    await prepare(db);
    const store = new KnowledgeStore(db);
    const { snapshot } = await ingestRepository(store, { dir: resolve(values.source), repository: { owner: values.owner, name: values.name }, rev: values.commit });
    const { examples, dropped, candidates } = await generate({ store, snapshot, dir: resolve(values.source), holdoutPaths, visibility: values.visibility });
    const out = values.out ?? `bench/training/${values.name}-${snapshot.commit.slice(0, 12)}.jsonl`;
    await writeFile(out, examples.map((e) => JSON.stringify(e)).join('\n') + '\n');
    const byGenerator = {};
    for (const e of examples) byGenerator[e.task.generator] = (byGenerator[e.task.generator] ?? 0) + 1;
    const manifest = { schema: 'boundry.training-dataset/1', file: out, digest: digestOf(examples.map((e) => e.id)), snapshotId: snapshot.snapshotId, generatorVersion: GENERATOR_VERSION, holdout: [...holdoutPaths].sort(), examples: examples.length, byGenerator, candidates, dropped: dropped.length, droppedSample: dropped.slice(0, 10), visibility: values.visibility };
    await writeFile(out.replace(/\.jsonl$/, '.manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
  } finally {
    await db.close();
    await rm(tmp, { recursive: true, force: true });
  }
}
