#!/usr/bin/env node
/**
 * Re-grades a stored `boundry.bench-run/1` record with the current `boundry.grade/2`, without calling any model: answers
 * are stored, so grading can improve and be re-applied, and earlier and later graders compared on the same answers.
 *
 *   node bench/regrade.mjs --run <record.json> --dataset <eval set JSON> --source <checkout> [--artifacts …] [--out file]
 *
 * Reports per model and condition, each on its own denominator: pass (grade/2), correct, answers with unsupported claims,
 * correct outcomes on absence tasks, conflicts disclosed, citing answers with invalid paths, citing answers that cite
 * evidence; and grade/1's pass count from the record, for comparison.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { gradeAnswer } from './grade.mjs';

export function summarise(rows, tasks) {
  const graded = rows.filter((r) => r.v2);
  const isAbsent = (r) => Boolean(tasks.get(r.taskId)?.absent);
  const facts = graded.filter((r) => !isAbsent(r) && (tasks.get(r.taskId)?.expect ?? []).length);
  const absent = graded.filter(isAbsent);
  const conflicts = graded.filter((r) => r.v2.conflictDisclosed !== null);
  const cites = graded.filter((r) => r.v2.attribution.cited.length);
  const frac = (a, b) => `${a}/${b}`;
  return {
    grade1Passed: frac(rows.filter((r) => r.pass).length, rows.length),
    grade2Passed: frac(graded.filter((r) => r.v2.pass).length, graded.length),
    correct: frac(facts.filter((r) => r.v2.correct).length, facts.length),
    unsupported: frac(graded.filter((r) => r.v2.unsupported.length).length, graded.length),
    absentTasksCorrect: frac(absent.filter((r) => r.v2.pass).length, absent.length),
    conflictDisclosed: frac(conflicts.filter((r) => r.v2.conflictDisclosed).length, conflicts.length),
    citingWithInvalidPaths: frac(cites.filter((r) => r.v2.attribution.invalid.length).length, cites.length),
    citingEvidence: frac(cites.filter((r) => r.v2.attribution.supporting).length, cites.length),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { values } = parseArgs({ options: { run: { type: 'string' }, dataset: { type: 'string' }, source: { type: 'string' }, 'artifact-paths': { type: 'string' }, out: { type: 'string' } } });
  const record = JSON.parse(readFileSync(values.run, 'utf8'));
  const dataset = JSON.parse(readFileSync(values.dataset, 'utf8'));
  const tasks = new Map(dataset.tasks.map((t) => [t.id, t]));
  const knownPaths = new Set(execFileSync('git', ['-C', resolve(values.source), 'ls-tree', '-r', '--name-only', dataset.commit], { encoding: 'utf8' }).trim().split('\n'));
  const artifactPaths = new Set(values['artifact-paths'] ? JSON.parse(readFileSync(values['artifact-paths'], 'utf8')) : []);
  for (const r of record.results) r.v2 = r.answer === null ? null : gradeAnswer(tasks.get(r.taskId), r.answer, { knownPaths, artifactPaths });
  const groups = new Map();
  for (const r of record.results) (groups.get(`${r.model} | ${r.condition}`) ?? groups.set(`${r.model} | ${r.condition}`, []).get(`${r.model} | ${r.condition}`)).push(r);
  const summary = Object.fromEntries([...groups].map(([k, rows]) => [k, summarise(rows, tasks)]));
  if (values.out) writeFileSync(values.out, `${JSON.stringify({ ...record, regradedWith: 'boundry.grade/2', regradeSummary: summary }, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}
