/**
 * The Boundry Intelligence benchmark: deterministic parts (dataset verification, grading, retrieval scoring) and the
 * one non-deterministic part (asking a model), kept apart so that every score can be recomputed from the stored answers.
 *
 * Provider adapters live here, in the benchmark, and nowhere in `src/`: Boundry knowledge never knows which model
 * reads it. Every adapter is the OpenAI-compatible chat completions HTTP shape, which OpenAI, Nebius (open-weight
 * models) and the Vercel AI Gateway all serve, plus the Anthropic Messages API (BENCH_API_KEY); no provider SDK is used.
 */
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

import { digestOf } from '@appport/protocol';
import { gunzipSync } from 'node:zlib';

import { untar, verifyIntegrity } from '../src/knowledge/artifact.mjs';

export function loadDataset(path) {
  const dataset = JSON.parse(readFileSync(path, 'utf8'));
  return { dataset, digest: digestOf(dataset) };
}

/**
 * Checks every task's `verify` evidence against git at the dataset's commit. A dataset whose evidence does not hold is
 * not run: an evaluation set is only as good as the truth of its answers.
 */
export function verifyDataset(dataset, dir) {
  const problems = [];
  const head = execFileSync('git', ['-C', dir, 'rev-parse', `${dataset.commit}^{commit}`], { encoding: 'utf8' }).trim();
  if (head !== dataset.commit) problems.push(`commit ${dataset.commit} not found`);
  for (const task of dataset.tasks) {
    for (const v of task.verify) {
      if (v.absent) {
        // Absence: the string occurs nowhere in the commit's tree (git grep finds nothing).
        let found = true;
        try { execFileSync('git', ['-C', dir, 'grep', '-q', '-F', '-e', v.includes, dataset.commit], { stdio: 'ignore' }); } catch { found = false; }
        if (found) problems.push(`${task.id}: ${JSON.stringify(v.includes)} occurs in ${dataset.commit}, so it is not absent`);
        continue;
      }
      let text = null;
      try {
        text = execFileSync('git', ['-C', dir, 'show', `${dataset.commit}:${v.path}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      } catch {
        problems.push(`${task.id}: ${v.path} is not in ${dataset.commit}`);
        continue;
      }
      if (!text.includes(v.includes)) problems.push(`${task.id}: ${v.path} does not contain ${JSON.stringify(v.includes)}`);
    }
  }
  return problems;
}

/**
 * Checks tasks' `verifyArtifact` evidence against published artifacts: `{ package, version, path, present }` holds when
 * the integrity-verified tarball of package@version contains (or, with present: false, does not contain) `path` or any
 * file under `path/`. Network: the npm registry.
 */
export async function verifyArtifacts(dataset, { fetch: get = globalThis.fetch } = {}) {
  const problems = [];
  const cache = new Map();
  const filesOf = async (pkg, version) => {
    const key = `${pkg}@${version}`;
    if (!cache.has(key)) {
      const encoded = pkg.startsWith('@') ? `@${encodeURIComponent(pkg.slice(1))}` : encodeURIComponent(pkg);
      const meta = await (await get(`https://registry.npmjs.org/${encoded}/${version}`)).json();
      const gz = Buffer.from(await (await get(meta.dist.tarball)).arrayBuffer());
      if (!verifyIntegrity(gz, meta.dist.integrity)) throw new Error(`${key}: integrity mismatch`);
      cache.set(key, untar(gunzipSync(gz)).map((f) => f.path));
    }
    return cache.get(key);
  };
  for (const task of dataset.tasks) {
    for (const v of task.verifyArtifact ?? []) {
      const files = await filesOf(v.package, v.version);
      const present = files.some((p) => p === v.path || p.startsWith(`${v.path}/`));
      if (present !== v.present) problems.push(`${task.id}: ${v.package}@${v.version} ${v.present ? 'does not ship' : 'ships'} ${v.path}`);
    }
  }
  return problems;
}

/** Deterministic grading: every expect group needs one matching pattern; no forbid pattern may match. */
export function grade(task, answer) {
  const text = String(answer ?? '');
  const groups = task.expect.map((alts) => alts.some((p) => new RegExp(p, 'i').test(text)));
  const forbidden = (task.forbid ?? []).filter((p) => new RegExp(p, 'i').test(text));
  return { pass: groups.every(Boolean) && forbidden.length === 0, groups: groups.map((g) => (g ? 1 : 0)), forbidden, coverage: groups.filter(Boolean).length / groups.length };
}

/**
 * Retrieval relevance without any model: whether the findings of a context answer include a verify path (the file the
 * answer's truth lives in), and at which rank. Hit@k and reciprocal rank.
 */
export function retrievalScore(task, context) {
  const wanted = new Set(task.verify.map((v) => v.path));
  const rank = context.findings.findIndex((f) => wanted.has(f.location.path));
  return { hit: rank >= 0, rank: rank >= 0 ? rank + 1 : null, reciprocalRank: rank >= 0 ? 1 / (rank + 1) : 0 };
}

/* ------------------------------------------------ providers ------------------------------------------------ */

export const PROVIDERS = {
  openai: { baseUrl: 'https://api.openai.com/v1', keyEnv: 'OPENAI_API_KEY' },
  nebius: { baseUrl: 'https://api.studio.nebius.com/v1', keyEnv: 'NEBIUS_API_KEY' },
  gateway: { baseUrl: 'https://ai-gateway.vercel.sh/v1', keyEnv: 'AI_GATEWAY_API_KEY' },
  anthropic: { baseUrl: 'https://api.anthropic.com/v1', keyEnv: 'BENCH_API_KEY', protocol: 'anthropic-messages' },
};

/** One request in the provider's own shape. Returns { url, headers, body, read(json) → { text, usage, servedModel } }. */
function requestFor(p, key, model, messages, maxTokens) {
  if (p.protocol === 'anthropic-messages') {
    const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    return {
      url: `${p.baseUrl}/messages`,
      headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      // Current Claude models refuse `temperature` ("deprecated for this model"), so none is sent: default sampling.
      body: { model, max_tokens: maxTokens, ...(system ? { system } : {}), messages: messages.filter((m) => m.role !== 'system') },
      read: (json) => ({ text: (json.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join(''), usage: json.usage ? { prompt_tokens: json.usage.input_tokens, completion_tokens: json.usage.output_tokens } : null, servedModel: json.model ?? model }),
    };
  }
  const body = { model, messages, max_completion_tokens: maxTokens };
  // Reasoning-tuned OpenAI models accept only the default temperature; everything else runs at 0 for repeatability.
  if (!(p === PROVIDERS.openai && /^(gpt-5|o\d)/.test(model))) body.temperature = 0;
  return {
    url: `${p.baseUrl}/chat/completions`,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body,
    read: (json) => ({ text: json.choices?.[0]?.message?.content ?? '', usage: json.usage ?? null, servedModel: json.model ?? model }),
  };
}

/** `provider:model`, e.g. `nebius:Qwen/Qwen3-30B-A3B-Instruct-2507`. */
export function parseModel(spec) {
  const at = spec.indexOf(':');
  const provider = spec.slice(0, at);
  if (!PROVIDERS[provider]) throw new Error(`unknown provider in ${spec}; known: ${Object.keys(PROVIDERS).join(', ')}`);
  return { provider, model: spec.slice(at + 1), spec };
}

export async function complete({ provider, model }, messages, { maxTokens = 1500, attempts = 4 } = {}) {
  const p = PROVIDERS[provider];
  const key = process.env[p.keyEnv];
  if (!key) throw new Error(`${p.keyEnv} is not set`);
  const req = requestFor(p, key, model, messages, maxTokens);
  let last;
  for (let i = 0; i < attempts; i += 1) {
    const started = Date.now();
    const response = await fetch(req.url, { method: 'POST', headers: req.headers, body: JSON.stringify(req.body) });
    const latencyMs = Date.now() - started;
    if (response.ok) return { ...req.read(await response.json()), latencyMs };
    last = `${response.status} ${(await response.text()).slice(0, 300)}`;
    // Out of credit is not transient: retrying only delays the failure. Rate limits and 5xx are retried.
    if (/insufficient_quota|credit_balance_exhausted|billing/i.test(last)) break;
    if (![408, 409, 429, 500, 502, 503, 504, 529].includes(response.status)) break;
    await new Promise((r) => setTimeout(r, 1500 * 2 ** i));
  }
  throw new Error(`${provider}:${model} failed: ${last}`);
}

/**
 * The two system prompts, for the dataset's repository. `subject` is how the repository is named in the prompt (the
 * 2026-12-27 baseline used `FeltKit` for rkendel1/feltkit, which reproduces its prompts byte for byte).
 */
export function systemPrompts({ host = 'github.com', owner, name }, subject = name) {
  const base = `You answer questions about the ${subject} repository (${host}/${owner}/${name}). Answer concisely and specifically: name exact files, identifiers, commands and versions. If you do not know, say so rather than guessing.`;
  const knowledge = `${base} Boundry knowledge below was retrieved from the repository at a pinned commit; each finding cites its source. Prefer it over memory, and say when it does not answer the question.`;
  return { base, knowledge };
}
