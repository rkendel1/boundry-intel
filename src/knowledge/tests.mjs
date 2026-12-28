/**
 * Test execution evidence: run a repository's tests at a known commit and record each test's outcome, so `tested` can
 * mean what a run showed rather than what a file name suggests.
 *
 * A run is tied to: the repository; the commit (`git rev-parse HEAD` of a clean checkout — a dirty worktree is refused,
 * because its results describe no commit); the exact command; each test's identity as the runner reports it (file
 * relative to the checkout, line, name); start and finish time; exit code; and the environment (Node version, platform,
 * architecture). Results for files that are not in the commit's tree are dropped and counted, never attributed.
 *
 * Only `node --test` is supported as a source of per-test identity (through `test-reporter.mjs`). A CI workflow's
 * conclusion is not a per-test result and is not recorded here.
 */
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, realpathSync, rmSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { listTree } from './git.mjs';
import { repositoryIdOf } from './store.mjs';

export const REPORTER = fileURLToPath(new URL('./test-reporter.mjs', import.meta.url));
const STATUSES = new Set(['passed', 'failed', 'skipped', 'todo']);

export class TestEvidenceError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'TestEvidenceError';
    this.code = code;
  }
}

/** The checkout's commit, or a refusal when it has uncommitted changes to tracked files. */
export function cleanCommit(dir) {
  const status = execFileSync('git', ['-C', dir, 'status', '--porcelain', '--untracked-files=no'], { encoding: 'utf8' }).trim();
  if (status) throw new TestEvidenceError(`${dir} has uncommitted changes to tracked files; results there describe no commit`, 'DIRTY_CHECKOUT');
  return execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
}

/** Parses reporter output (JSON Lines) into results with repository-relative files. */
export function parseTestEvents(text, dir) {
  const results = [];
  // The runner reports resolved paths; a checkout reached through a symlink (macOS's /var and /tmp) must still match.
  let real = dir;
  try { real = realpathSync(dir); } catch { /* not on this machine: compare as given */ }
  const within = (file) => { const given = relative(dir, file); return given.startsWith('..') ? relative(real, file) : given; };
  for (const line of String(text).split('\n')) {
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.schema !== 'boundry.test-event/1' || !STATUSES.has(e.status) || typeof e.name !== 'string') continue;
    let file = e.file ?? '';
    if (file.startsWith('file://')) file = fileURLToPath(file);
    if (isAbsolute(file)) file = within(file);
    results.push({ file: file.split('\\').join('/'), line: Number.isInteger(e.line) ? e.line : null, name: e.name.slice(0, 500), nesting: e.nesting ?? 0, status: e.status, durationMs: typeof e.durationMs === 'number' ? e.durationMs : null });
  }
  return results;
}

/**
 * Records a run from reporter output that was produced in `dir` at its current (clean) commit.
 * @returns {Promise<{ run: object, results: object[] }>}
 */
export async function recordTestRun(store, { dir, repository, command, eventsText, startedAt, finishedAt, exitCode = null, environment = currentEnvironment(), recordedBy = 'job:knowledge-test-run', commit: expected }) {
  const commit = cleanCommit(dir);
  if (expected && expected !== commit) throw new TestEvidenceError(`the checkout moved from ${expected} to ${commit} during the run`, 'COMMIT_MOVED');
  const tree = new Set((await listTree(dir, commit)).map((f) => f.path));
  const parsed = parseTestEvents(eventsText, dir);
  const results = parsed.filter((r) => tree.has(r.file));
  const counts = { passed: 0, failed: 0, skipped: 0, todo: 0 };
  for (const r of results) counts[r.status] += 1;
  const repositoryId = repositoryIdOf(repository);
  const run = {
    runId: `${repositoryId}@${commit}|${finishedAt}|${Math.random().toString(36).slice(2, 10)}`,
    repositoryId,
    commit,
    command,
    reporter: 'boundry.test-event/1',
    environment,
    startedAt,
    finishedAt,
    exitCode,
    counts,
    droppedResults: parsed.length - results.length,
    recordedAt: store.now().toISOString(),
    recordedBy,
  };
  if (results.length === 0) throw new TestEvidenceError('the run reported no test results for files in the commit; nothing to record', 'NO_RESULTS');
  await store.putTestRun(run, results);
  return { run, results };
}

export const currentEnvironment = () => ({ node: process.version, platform: process.platform, arch: process.arch });

/**
 * Runs `node --test <args>` in a clean checkout with the Boundry reporter and records the run. The commit is read before
 * and checked again after, so a checkout that moved during the run is refused.
 */
export async function runAndRecordTests(store, { dir, repository, args = [], env = {}, timeoutMs = 30 * 60 * 1000 }) {
  const commit = cleanCommit(dir);
  const out = await mkdtemp(join(tmpdir(), 'boundry-test-run-'));
  const destination = join(out, 'events.jsonl');
  const command = ['node', '--test', `--test-reporter=${REPORTER}`, `--test-reporter-destination=${destination}`, ...args];
  const startedAt = store.now().toISOString();
  try {
    const exitCode = await new Promise((resolve, reject) => {
      // NODE_TEST_CONTEXT would make the child think it is a subprocess of an enclosing `node --test` (when this runs
      // inside one) and report to that parent instead of to the reporter: the run must be its own.
      const { NODE_TEST_CONTEXT, ...inherited } = process.env;
      const child = spawn(command[0], command.slice(1), { cwd: dir, env: { ...inherited, ...env }, stdio: 'ignore' });
      const timer = setTimeout(() => { child.kill('SIGTERM'); reject(new TestEvidenceError(`tests did not finish within ${timeoutMs} ms`, 'TIMEOUT')); }, timeoutMs);
      child.on('error', reject);
      child.on('close', (code) => { clearTimeout(timer); resolve(code); });
    });
    const finishedAt = store.now().toISOString();
    let eventsText = '';
    try { eventsText = readFileSync(destination, 'utf8'); } catch { /* no events: refused below */ }
    // The recorded command is what a person would type: the reporter flags are this tool's, not the repository's.
    return await recordTestRun(store, { dir, repository, command: ['node', '--test', ...args].join(' '), eventsText, startedAt, finishedAt, exitCode, commit });
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}
