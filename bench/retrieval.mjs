#!/usr/bin/env node
/**
 * Retrieval-only evaluation: no model, deterministic. Measures what retrieval hands a model, separately from what a
 * model does with it.
 *
 *   node bench/retrieval.mjs --source <checkout> --dataset <retrieval set or eval set JSON> [--artifacts …] [--out file]
 *
 * Accepts `boundry.retrieval-set/1` (tasks with `question`, `paraphrases`, `evidence: [{ path, includes }]`) and
 * `boundry.eval-set/1` (tasks with `question`, `verify`; absence checks are skipped: nothing can be retrieved for them).
 *
 * Per task and phrasing:
 * - `rank`: rank of the first evidence path among the findings (limit 8, no budget pressure), or null;
 * - `completeness`: evidence paths found / required;
 * - `supported`: the evidence string occurs in what was returned for that path (summary, signature, facts, excerpt):
 *   the right file is not enough, the returned text must carry the support;
 * - `budget`: whether the first evidence path survives the 12 000-character budget with excerpts, as a model gets it.
 * Stability: the whole evaluation runs twice on two independently built stores; rankings must be identical.
 * Summary: hit@1/3/8, MRR (over all phrasings), completeness, supported rate, budget survival, paraphrase agreement.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { createFeltDB } from '@feltdb/core';
import { digestOf } from '@appport/protocol';

import { prepare } from '../src/application.mjs';
import { KnowledgeReader, KnowledgeStore, RANKING, ingestArtifact, ingestRepository } from '../src/knowledge/index.mjs';

/** Normalises a dataset of either schema to `{ id, phrasings, evidence }` tasks. */
export function retrievalTasks(dataset) {
  return dataset.tasks
    .map((t) => ({
      id: t.id,
      phrasings: [t.question, ...(t.paraphrases ?? [])],
      evidence: (t.evidence ?? (t.verify ?? []).filter((v) => !v.absent)).map(({ path, includes }) => ({ path, includes })),
    }))
    .filter((t) => t.evidence.length > 0);
}

/** Whether the text returned for a finding carries `includes`. */
function carries(finding, includes) {
  const parts = [finding.summary, finding.signature, finding.excerpt?.text, finding.evidence?.facts ? JSON.stringify(finding.evidence.facts) : null, finding.evidence?.runs ? JSON.stringify(finding.evidence.runs) : null, finding.evidence?.runBy ? JSON.stringify(finding.evidence.runBy) : null, finding.evidence?.fileSummary];
  const norm = (s) => String(s).replace(/\s+/g, ' ');
  return parts.some((p) => p && norm(p).includes(norm(includes)));
}

export function scoreTask(task, contexts) {
  // contexts: [{ phrasing, roomy, budgeted }]
  return contexts.map(({ phrasing, roomy, budgeted }) => {
    const paths = roomy.findings.map((f) => f.location.path);
    const first = task.evidence[0];
    const rankIdx = paths.indexOf(first.path);
    const found = task.evidence.filter((e) => paths.includes(e.path));
    const supported = task.evidence.filter((e) => roomy.findings.some((f) => f.location.path === e.path && carries(f, e.includes)));
    return {
      phrasing,
      rank: rankIdx >= 0 ? rankIdx + 1 : null,
      completeness: found.length / task.evidence.length,
      supported: supported.length / task.evidence.length,
      budget: budgeted.findings.some((f) => f.location.path === first.path),
      budgetSupported: budgeted.findings.some((f) => f.location.path === first.path && carries(f, first.includes)),
      findings: paths,
    };
  });
}

export function summarise(scored) {
  const rows = scored.flatMap((t) => t.phrasings);
  const n = rows.length;
  const hit = (k) => rows.filter((r) => r.rank !== null && r.rank <= k).length / n;
  const agree = scored.filter((t) => new Set(t.phrasings.map((p) => p.rank !== null && p.rank <= 8)).size === 1).length / scored.length;
  return {
    tasks: scored.length,
    phrasings: n,
    hitAt1: hit(1),
    hitAt3: hit(3),
    hitAt8: hit(8),
    mrr: rows.reduce((s, r) => s + (r.rank ? 1 / r.rank : 0), 0) / n,
    completeness: rows.reduce((s, r) => s + r.completeness, 0) / n,
    supported: rows.reduce((s, r) => s + r.supported, 0) / n,
    budgetSurvival: rows.filter((r) => r.budget).length / n,
    budgetSupported: rows.filter((r) => r.budgetSupported).length / n,
    paraphraseAgreement: agree,
  };
}

async function evaluate({ source, dataset, artifacts }) {
  const dir = await mkdtemp(join(tmpdir(), 'boundry-retrieval-'));
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { cleanup(); process.exit(130); });
  const db = createFeltDB({ mode: 'local', namespace: 'boundry-intel', path: dir, access: 'shared' });
  try {
    await prepare(db);
    const store = new KnowledgeStore(db);
    await ingestRepository(store, { dir: source, repository: dataset.repository, rev: dataset.commit, ref: 'eval' });
    for (const a of artifacts) await ingestArtifact(store, { ...a, repository: dataset.repository });
    const reader = new KnowledgeReader(store, { sourceDir: () => source });
    const repository = `${dataset.repository.owner}/${dataset.repository.name}`;
    const scored = [];
    for (const task of retrievalTasks(dataset)) {
      const contexts = [];
      for (const phrasing of task.phrasings) {
        const roomy = await reader.context({ question: phrasing, repository, commit: dataset.commit, limit: 8, budgetChars: 60_000, maxExcerptLines: 30 });
        const budgeted = await reader.context({ question: phrasing, repository, commit: dataset.commit, limit: 8, budgetChars: 12_000, maxExcerptLines: 30 });
        contexts.push({ phrasing, roomy, budgeted });
      }
      scored.push({ id: task.id, phrasings: scoreTask(task, contexts) });
    }
    reader.close();
    return scored;
  } finally {
    await db.close();
    cleanup();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { values } = parseArgs({ options: { source: { type: 'string' }, dataset: { type: 'string' }, artifacts: { type: 'string', default: '' }, out: { type: 'string' } } });
  if (!values.source || !values.dataset) throw new Error('--source and --dataset are required');
  const dataset = JSON.parse(readFileSync(values.dataset, 'utf8'));
  const artifacts = values.artifacts.split(',').filter(Boolean).map((spec) => {
    const [pv, packageDir = ''] = spec.split(':');
    const at = pv.lastIndexOf('@');
    return { packageName: pv.slice(0, at), version: pv.slice(at + 1), packageDir };
  });
  const first = await evaluate({ source: resolve(values.source), dataset, artifacts });
  const second = await evaluate({ source: resolve(values.source), dataset, artifacts });
  const stable = JSON.stringify(first) === JSON.stringify(second);
  const record = { schema: 'boundry.retrieval-run/1', ranAt: new Date().toISOString(), ranking: RANKING, dataset: { id: dataset.id, digest: digestOf(dataset) }, artifacts: values.artifacts, summary: { ...summarise(first), stableAcrossRebuilds: stable }, tasks: first };
  if (values.out) await writeFile(values.out, `${JSON.stringify(record, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(record.summary, null, 2)}\n`);
  for (const t of first) process.stdout.write(`${t.id} ${t.phrasings.map((p) => `${p.rank ?? '-'}${p.supported === 1 ? 's' : ''}${p.budget ? '' : '!'}`).join(' / ')}\n`);
}
