#!/usr/bin/env node
/**
 * Runs the Boundry Intelligence benchmark.
 *
 * Evaluation sets, run records and training data derived from private repositories live in the private
 * rkendel1/boundry-knowledge repository, never here: pass their paths with --dataset and --out.
 *
 *   node bench/run.mjs --source <git checkout> --dataset <eval set JSON> [--subject <name used in the prompt>]
 *                      [--models openai:gpt-5.4-mini,nebius:Qwen/Qwen3-30B-A3B-Instruct-2507]
 *                      [--conditions base,knowledge] [--retrieval-only] [--out bench/runs/<name>.json]
 *
 * 1. Verifies the dataset's evidence against git at its pinned commit; refuses to run if any of it does not hold.
 * 2. Ingests that commit into a fresh local Boundry knowledge store (the same code the service runs).
 * 3. Scores retrieval for every task with no model at all (hit@k, MRR against each task's verify paths).
 * 4. For each model and condition, asks each question once and grades the answer deterministically:
 *    - base:      the model alone (what it knows from its weights);
 *    - knowledge: the same model with the rendered boundry.context/1 answer for that question.
 * 5. Writes one `boundry.bench-run/1` record: dataset digest, snapshot, every prompt's context digest, every answer,
 *    every grade, usage and latency. Scores can be recomputed from the record; nothing is summarised away.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { createFeltDB } from '@feltdb/core';
import { digestOf } from '@appport/protocol';

import { prepare } from '../src/application.mjs';
import { KnowledgeReader, KnowledgeStore, RANKING, ingestArtifact, ingestRepository, listTree, renderContext } from '../src/knowledge/index.mjs';
import { gradeAnswer } from './grade.mjs';
import { complete, systemPrompts, grade, loadDataset, parseModel, retrievalScore, verifyArtifacts, verifyDataset } from './lib.mjs';

const { values } = parseArgs({
  options: {
    source: { type: 'string' },
    dataset: { type: 'string' },
    subject: { type: 'string' },
    artifacts: { type: 'string', default: '' },
    samples: { type: 'string', default: '1' },
    models: { type: 'string', default: 'openai:gpt-5.4-mini,nebius:Qwen/Qwen3-30B-A3B-Instruct-2507' },
    conditions: { type: 'string', default: 'base,knowledge' },
    limit: { type: 'string', default: '8' },
    'budget-chars': { type: 'string', default: '12000' },
    'retrieval-only': { type: 'boolean', default: false },
    out: { type: 'string' },
  },
});
if (!values.source || !values.dataset) throw new Error('--source <git checkout of the dataset repository> and --dataset <eval set JSON> are required');

/** grade/2 dimensions over rows, each reported on its own denominator. */
function summariseV2(rows) {
  const graded = rows.filter((r) => r.v2);
  const absentTasks = graded.filter((r) => r.v2.abstained !== null || dataset.tasks.find((t) => t.id === r.taskId)?.absent);
  const factTasks = graded.filter((r) => !dataset.tasks.find((t) => t.id === r.taskId)?.absent);
  const conflictTasks = graded.filter((r) => r.v2.conflictDisclosed !== null);
  const cites = graded.filter((r) => r.v2.attribution.cited.length > 0);
  return {
    passed: graded.filter((r) => r.v2.pass).length,
    graded: graded.length,
    correct: `${factTasks.filter((r) => r.v2.correct).length}/${factTasks.length}`,
    answersWithUnsupportedClaims: `${graded.filter((r) => r.v2.unsupported.length).length}/${graded.length}`,
    correctOnAbsentTasks: `${absentTasks.filter((r) => r.v2.pass).length}/${absentTasks.length}`,
    conflictDisclosed: `${conflictTasks.filter((r) => r.v2.conflictDisclosed).length}/${conflictTasks.length}`,
    citingAnswers: `${cites.length}/${graded.length}`,
    citingAnswersWithInvalidPaths: `${cites.filter((r) => r.v2.attribution.invalid.length).length}/${cites.length}`,
    citingAnswersCitingEvidence: `${cites.filter((r) => r.v2.attribution.supporting).length}/${cites.length}`,
  };
}

const phases = {};
let mark = Date.now();
const phase = (name) => { const now = Date.now(); phases[name] = now - mark; mark = now; process.stderr.write(`phase ${name}: ${phases[name]} ms\n`); };
const { dataset, digest: datasetDigest } = loadDataset(values.dataset);
const problems = [...verifyDataset(dataset, values.source), ...(dataset.tasks.some((t) => t.verifyArtifact) ? await verifyArtifacts(dataset) : [])];
if (problems.length) {
  process.stderr.write(`dataset evidence does not hold; not running:\n${problems.map((p) => `  - ${p}`).join('\n')}\n`);
  process.exit(1);
}

phase('verify-dataset');
const { base: SYSTEM_BASE, knowledge: SYSTEM_KNOWLEDGE } = systemPrompts(dataset.repository, values.subject);
const dir = await mkdtemp(join(tmpdir(), 'boundry-bench-'));
// An interrupted run (Ctrl-C, a kill) must not leave its temporary store behind.
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { rmSync(dir, { recursive: true, force: true }); process.exit(130); });
const db = createFeltDB({ mode: 'local', namespace: 'boundry-intel', path: dir, access: 'shared' });
try {
  await prepare(db);
  const store = new KnowledgeStore(db);
  const ingested = await ingestRepository(store, { dir: resolve(values.source), repository: dataset.repository, rev: dataset.commit, ref: 'eval' });
  // Release artifacts as evidence: `--artifacts name@version:packageDir,…` (recorded in the run's settings).
  const artifacts = values.artifacts.split(',').filter(Boolean).map((spec) => {
    const [pv, packageDir = ''] = spec.split(':');
    const at = pv.lastIndexOf('@');
    return { packageName: pv.slice(0, at), version: pv.slice(at + 1), packageDir };
  });
  for (const a of artifacts) await ingestArtifact(store, { ...a, repository: dataset.repository });
  phase('ingest');
  // What exists, for attribution: every path in the commit's tree and every file of an ingested artifact.
  const knownPaths = new Set((await listTree(resolve(values.source), dataset.commit)).map((f) => f.path));
  const artifactPaths = new Set();
  for (const a of await store.listArtifacts()) for (const f of await store.artifactFiles(a.artifactId)) artifactPaths.add(f.path);
  const reader = new KnowledgeReader(store, { sourceDir: () => resolve(values.source) });
  const repository = `${dataset.repository.owner}/${dataset.repository.name}`;

  // Retrieval, per task, once: the context every model in the knowledge condition receives.
  const contexts = new Map();
  const retrieval = [];
  for (const task of dataset.tasks) {
    const context = await reader.context({ question: task.question, repository, commit: dataset.commit, limit: Number(values.limit), budgetChars: Number(values['budget-chars']) });
    const rendered = renderContext(context);
    contexts.set(task.id, { context, rendered, digest: digestOf(rendered) });
    retrieval.push({ taskId: task.id, ...retrievalScore(task, context), findings: context.findings.map((f) => `${f.location.path}:${f.location.lineStart}`), contextChars: rendered.length });
  }
  phase('retrieval');
  const hits = retrieval.filter((r) => r.hit).length;
  const summary = { retrieval: { tasks: retrieval.length, hitAt8: hits / retrieval.length, mrr: retrieval.reduce((s, r) => s + r.reciprocalRank, 0) / retrieval.length } };
  process.stderr.write(`retrieval: hit@${values.limit} ${hits}/${retrieval.length}, MRR ${summary.retrieval.mrr.toFixed(3)}\n`);

  const results = [];
  if (!values['retrieval-only']) {
    const models = values.models.split(',').filter(Boolean).map(parseModel);
    const conditions = values.conditions.split(',');
    for (const model of models) {
      for (const condition of conditions) {
        for (const task of dataset.tasks) {
          const ctx = contexts.get(task.id);
          const messages = condition === 'knowledge'
            ? [{ role: 'system', content: SYSTEM_KNOWLEDGE }, { role: 'user', content: `${ctx.rendered}\n\n---\nQuestion: ${task.question}` }]
            : [{ role: 'system', content: SYSTEM_BASE }, { role: 'user', content: task.question }];
          for (let sample = 1; sample <= Number(values.samples); sample += 1) {
            let out;
            try {
              out = await complete(model, messages);
            } catch (error) {
              out = { text: null, error: error.message, usage: null, latencyMs: null };
            }
            const g = out.text === null ? { pass: false, groups: task.expect.map(() => 0), forbidden: [], coverage: 0 } : grade(task, out.text);
            // Both graders, side by side: /1 keeps earlier results comparable; /2 is the evidence-based grade.
            const v2 = out.text === null ? null : gradeAnswer(task, out.text, { knownPaths, artifactPaths });
            results.push({ model: model.spec, servedModel: out.servedModel ?? null, condition, taskId: task.id, sample, category: task.category, contextDigest: condition === 'knowledge' ? ctx.digest : null, answer: out.text, error: out.error ?? null, ...g, v2, usage: out.usage, latencyMs: out.latencyMs });
            process.stderr.write(`${model.spec} ${condition} ${task.id}#${sample} ${g.pass ? 'PASS' : 'fail'}${out.error ? ` (${out.error.slice(0, 80)})` : ''}\n`);
          }
        }
        const rows = results.filter((r) => r.model === model.spec && r.condition === condition);
        // Per sample, so the spread across samples is visible, not averaged away.
        const perSample = [...new Set(rows.map((r) => r.sample))].map((n) => rows.filter((r) => r.sample === n && r.pass).length);
        summary[`${model.spec} | ${condition}`] = {
          passed: rows.filter((r) => r.pass).length,
          tasks: rows.length,
          passedPerSample: perSample,
          meanCoverage: rows.reduce((s, r) => s + r.coverage, 0) / rows.length,
          v2: summariseV2(rows),
          errors: rows.filter((r) => r.error).length,
          promptTokens: rows.reduce((s, r) => s + (r.usage?.prompt_tokens ?? 0), 0),
          completionTokens: rows.reduce((s, r) => s + (r.usage?.completion_tokens ?? 0), 0),
          meanLatencyMs: Math.round(rows.reduce((s, r) => s + (r.latencyMs ?? 0), 0) / rows.length),
        };
      }
    }
  }

  const record = {
    schema: 'boundry.bench-run/1',
    ranAt: new Date().toISOString(),
    dataset: { id: dataset.id, digest: datasetDigest, path: values.dataset },
    snapshot: { snapshotId: ingested.snapshot.snapshotId, commit: ingested.snapshot.commit, extractorVersion: ingested.snapshot.extractorVersion, files: ingested.stats.files, units: ingested.stats.units },
    phases,
    settings: { limit: Number(values.limit), budgetChars: Number(values['budget-chars']), samples: Number(values.samples), artifacts: artifacts.map((a) => `${a.packageName}@${a.version}:${a.packageDir}`), ranking: RANKING, systemBase: SYSTEM_BASE, systemKnowledge: SYSTEM_KNOWLEDGE },
    summary,
    retrieval,
    results,
  };
  const out = values.out ?? `bench/runs/${record.ranAt.replace(/[:.]/g, '-')}.json`; // git-ignored by default
  await writeFile(out, `${JSON.stringify(record, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\nwritten: ${out}\n`);
} finally {
  await db.close();
  await rm(dir, { recursive: true, force: true });
}
