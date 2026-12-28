/**
 * Reading Boundry knowledge: snapshots, ranked context, and bounded source reads. Model-independent: what comes out is a
 * `boundry.context/1` document (schema/boundry-context-1.schema.json), plain data any model, agent or person can read.
 *
 * **The index is a projection.** BM25 postings are built in process from a snapshot's stored units and cached by
 * snapshot id. They are never stored and never authoritative: delete the cache and the same units give the same index
 * and the same ranking. Ranking is lexical (BM25 over identifiers split into words, paths, signatures, bounded summaries
 * and manifest facts). There is no embedding and no model in this path; where lexical retrieval cannot see something,
 * the answer's `limitations` say so.
 *
 * **Evidence is reported in separate dimensions, never one score.** Each finding says what kind of source it rests on
 * (`basis`), whether its snapshot is the newest ingested for its repository (`snapshot.status`), which test files name
 * it (`evidence.testedBy`), which documentation sections mention it (`evidence.documentedIn`), and for a documentation
 * section, which identifiers it mentions that this snapshot implements and which it does not (`evidence.mentions`).
 * `score` is retrieval relevance only, not confidence in truth.
 */
import { BlobReader } from './git.mjs';
import { coverageReport } from './coverage.mjs';

export const CONTEXT_SCHEMA = 'boundry.context/1';
export const RANKING = 'bm25(k1=1.2,b=0.75)/boundry.tokenize/1/boundry.authority/1/boundry.process/1';

const K1 = 1.2;
const B = 0.75;
const SYMBOL_KINDS = new Set(['function', 'class', 'constant', 'type', 'export']);
const STOP = new Set('the a an and or of to in on for is are be with by as at it its this that from how what which do does should i we you can use using into not no when where why who whom will would there their then than'.split(' '));

/** Words of a text: identifiers split at camelCase, digits and punctuation; lowercased; light plural folding. */
export function tokenize(text) {
  if (!text) return [];
  const out = [];
  const spaced = String(text)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '');
  for (const m of spaced.matchAll(/[a-z0-9]+/g)) {
    const w = m[0];
    if (w.length < 2 || STOP.has(w)) continue;
    out.push(stem(w));
  }
  return out;
}

/** A deliberately small suffix stripper (boundry.tokenize/1): enough that depend/depends/dependency/dependencies meet. */
const SUFFIXES = [['encies', ''], ['ency', ''], ['ences', ''], ['ence', ''], ['ings', ''], ['ing', ''], ['ies', 'y'], ['ied', 'y'], ['ed', ''], ['es', ''], ['s', '']];
export function stem(w) {
  if (w.length <= 4 || /\d/.test(w)) return w;
  for (const [suffix, repl] of SUFFIXES) {
    if (w.endsWith(suffix) && w.length - suffix.length >= 4 && !(suffix === 's' && w.endsWith('ss'))) return w.slice(0, -suffix.length) + repl;
  }
  return w;
}

const BASIS = { implementation: 'implementation', test: 'test', documentation: 'documentation', manifest: 'manifest', example: 'example', configuration: 'configuration' };

/** The weighted bag of words a unit is found by. Names count three times: they are what callers usually ask about. */
function termsOf(u, runs = []) {
  const facts = u.attributes?.facts ? Object.entries(u.attributes.facts).map(([k, v]) => `${k} ${Array.isArray(v) ? v.join(' ') : typeof v === 'object' && v ? Object.keys(v).join(' ') : v ?? ''}`).join(' ') : '';
  const mentions = u.attributes?.mentions?.join(' ') ?? '';
  const name = u.kind === 'file' ? '' : u.name;
  // Facts and mentions count once per distinct word: a manifest's long dependency list must not drown its name.
  // A package script that runs a file is found by what that file says it does (boundry.process/1).
  const ran = runs.map((r) => `${r.path} ${r.summary}`).join(' ');
  return [...tokenize(name), ...tokenize(name), ...tokenize(name), ...tokenize(u.path), ...tokenize(u.signature), ...tokenize(u.summary), ...new Set(tokenize(facts)), ...new Set(tokenize(mentions)), ...new Set(tokenize(ran))];
}

/** Multipliers that keep a whole-file unit or a test from outranking the declaration it is about. Fixed and published. */
const KIND_WEIGHT = { file: 0.55, test: 0.8, script: 0.9 };

/**
 * Process links (boundry.process/1): a package script whose command runs `node <file>` (also `tsx`, `bun`, `deno run`)
 * is linked to that file's unit, resolved against the manifest's directory. Deterministic, from the snapshot alone.
 */
const RUNS = /(?:^|[\s;&|(])(?:node|tsx|bun|deno\s+run)(?:\s+--?[\w-]+(?:=\S+)?)*\s+(\.{0,2}\/?[\w@./-]+\.(?:mjs|cjs|js|ts|mts|cts))\b/g;
function normalise(path) {
  const out = [];
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') out.pop(); else out.push(part);
  }
  return out.join('/');
}
export function scriptTargets(u, fileUnits) {
  if (u.kind !== 'script') return [];
  const command = u.signature.slice(u.signature.indexOf(': ') + 2);
  const base = u.path.includes('/') ? u.path.slice(0, u.path.lastIndexOf('/')) : '';
  const targets = [];
  for (const m of command.matchAll(RUNS)) {
    const path = normalise(base ? `${base}/${m[1]}` : m[1]);
    const file = fileUnits.get(path);
    if (file && !targets.some((t) => t.path === path)) targets.push({ path, summary: file.summary || '' });
  }
  return targets;
}

function buildIndex(units, files) {
  const fileUnits = new Map(units.filter((u) => u.kind === 'file').map((u) => [u.path, u]));
  const runsOf = new Map();
  const runBy = new Map();
  for (const u of units) {
    const targets = scriptTargets(u, fileUnits);
    if (!targets.length) continue;
    runsOf.set(u, targets);
    for (const t of targets) (runBy.get(t.path) ?? runBy.set(t.path, []).get(t.path)).push(u.name);
  }
  // A file with no finer unit is its own best unit: the whole-file discount applies only where declarations exist.
  const declared = new Set(units.filter((u) => u.kind !== 'file').map((u) => u.path));
  const docs = units.map((u) => {
    const terms = termsOf(u, runsOf.get(u));
    const tf = new Map();
    for (const t of terms) tf.set(t, (tf.get(t) ?? 0) + 1);
    return { u, tf, len: terms.length, factsText: u.attributes?.facts ? JSON.stringify(u.attributes.facts) : '', soleUnit: u.kind === 'file' && !declared.has(u.path) };
  });
  const df = new Map();
  for (const d of docs) for (const t of d.tf.keys()) df.set(t, (df.get(t) ?? 0) + 1);
  const avgdl = docs.reduce((s, d) => s + d.len, 0) / Math.max(1, docs.length);
  // Evidence lookups: which tests name an identifier, which doc sections mention it, which symbols exist.
  const testsNaming = new Map();
  const filesNaming = new Map();
  const docsMentioning = new Map();
  const symbols = new Set();
  for (const u of units) {
    if (u.kind === 'file') {
      for (const id of u.attributes?.identifiers ?? []) {
        (filesNaming.get(id) ?? filesNaming.set(id, new Set()).get(id)).add(u.path);
        if (u.role === 'test') (testsNaming.get(id) ?? testsNaming.set(id, new Set()).get(id)).add(u.path);
      }
    }
    if (u.kind === 'section') for (const m of u.attributes?.mentions ?? []) (docsMentioning.get(m) ?? docsMentioning.set(m, []).get(m)).push(`${u.path}#L${u.lineStart} ${u.name}`);
    if ((SYMBOL_KINDS.has(u.kind) && u.role !== 'test') || u.kind === 'package') symbols.add(u.name);
  }
  // Deterministic regardless of storage order: by path, then line.
  const byLocation = (x, y) => { const [px, lx] = x.split('#L'); const [py, ly] = y.split('#L'); return px < py ? -1 : px > py ? 1 : parseInt(lx, 10) - parseInt(ly, 10); };
  for (const list of docsMentioning.values()) list.sort(byLocation);
  const codeFiles = units.filter((u) => u.kind === 'file' && u.attributes?.identifiers).length;
  // The implementation's own statement of each package's version: its manifest at this commit.
  const manifestVersions = new Map(units.filter((u) => u.kind === 'package' && u.attributes?.facts?.version).map((u) => [u.name, { version: u.attributes.facts.version, path: u.path }]));
  const conflicts = new Map();
  for (const d of docs) {
    const verdicts = versionVerdicts(d.u, manifestVersions);
    if (verdicts.length) conflicts.set(d.u, verdicts);
    d.contradicted = verdicts.length > 0 && verdicts.every((v) => v.verdict === 'contradicts');
  }
  return { docs, df, avgdl, n: docs.length, testsNaming, filesNaming, docsMentioning, symbols, files, codeFiles, manifestVersions, conflicts, runsOf, runBy, fileUnits };
}

/**
 * A documentation section's version claims checked against the manifests of the same snapshot. Claims are grouped by
 * (package, line): a line contradicts the manifest only if none of the versions on it is the manifest's version, so a
 * line that names two packages with different versions cannot produce a false conflict. Packages with no manifest in
 * the snapshot are not judged.
 */
function versionVerdicts(u, manifestVersions) {
  if (u.kind !== 'section' || !u.attributes?.versionClaims?.length) return [];
  const groups = new Map();
  for (const c of u.attributes.versionClaims) {
    if (!manifestVersions.has(c.package)) continue;
    const k = `${c.package}\u0000${c.line}`;
    (groups.get(k) ?? groups.set(k, { package: c.package, line: c.line, claimed: [] }).get(k)).claimed.push(c.version);
  }
  return [...groups.values()].map((g) => {
    const manifest = manifestVersions.get(g.package);
    return { package: g.package, line: g.line, claimed: [...new Set(g.claimed)], manifestVersion: manifest.version, manifestPath: manifest.path, verdict: g.claimed.includes(manifest.version) ? 'agrees' : 'contradicts' };
  });
}

/** Tokens of a question that look like code identifiers (camelCase, snake_case, `$`, digits inside): matched exactly. */
export function identifiersInQuestion(question) {
  const q = String(question);
  const packages = [...q.matchAll(/@[a-z0-9][\w.-]*\/[a-z0-9][\w.-]*[a-z0-9]/gi)].map((m) => m[0]);
  const words = [...q.replace(/@[\w.-]+\/[\w.-]+/g, ' ').matchAll(/[A-Za-z_$][\w$]*/g)].map((m) => m[0]).filter((w) => w.length >= 4 && (/[a-z][A-Z]/.test(w) || /[_$]/.test(w) || /[A-Za-z]\d/.test(w)));
  return [...new Set([...packages, ...words])];
}

/**
 * Exact identifiers. For each code identifier a question names that this snapshot knows, a unit unrelated to it is
 * multiplied by UNRELATED_WEIGHT (once per such identifier). Related means: named it, in a file that names it, a
 * section that mentions it, a signature that contains it, or manifest facts that name it (a dependency). A unit named exactly that gains EXACT_NAME_BONUS.
 */
const EXACT_NAME_BONUS = 8;
const UNRELATED_WEIGHT = 0.4;
const SPECIFIC_FRACTION = 0.05;

/**
 * Authority-aware weights (boundry.authority/1). Published and fixed:
 * - a documentation section every one of whose version claims contradicts the manifest of the same snapshot is
 *   multiplied by CONTRADICTED_WEIGHT: the implementation's own statement outranks a stale claim about it;
 * - a question about versions or releases multiplies package manifests by VERSION_QUESTION_MANIFEST_WEIGHT, because the
 *   manifest is the authority for the version a commit declares.
 */
const CONTRADICTED_WEIGHT = 0.35;
const VERSION_QUESTION_MANIFEST_WEIGHT = 1.6;
const VERSION_QUESTION = /\b(version|versions|release|released|releases|publish|published|latest|current|npm|ship|ships|shipped)\b/i;

function bm25(index, query) {
  const q = [...new Set(tokenize(query))];
  const versionQuestion = VERSION_QUESTION.test(query);
  const known = identifiersInQuestion(query).filter((id) => index.filesNaming.has(id) || index.symbols.has(id) || index.docsMentioning.has(id));
  // Only specific identifiers steer: one that 5% or more of the code files name (a product name, a ubiquitous type)
  // says little about where to look, so it ranks by words like any other term.
  const exact = known.filter((id) => (index.filesNaming.get(id)?.size ?? 0) <= Math.max(3, SPECIFIC_FRACTION * index.codeFiles));
  const scored = [];
  for (const d of index.docs) {
    let s = 0;
    let weight = 1;
    let bonus = 0;
    for (const id of known) if (d.u.kind !== 'file' && d.u.name === id) bonus += EXACT_NAME_BONUS;
    for (const id of exact) {
      const related = d.u.name === id || index.filesNaming.get(id)?.has(d.u.path) || d.u.attributes?.mentions?.includes(id) || d.u.signature.includes(id) || d.factsText.includes(id) || d.u.summary.includes(id);
      if (!related) weight *= UNRELATED_WEIGHT;
    }
    for (const t of q) {
      const f = d.tf.get(t);
      if (!f) continue;
      const n = index.df.get(t);
      const idf = Math.log(1 + (index.n - n + 0.5) / (n + 0.5));
      s += idf * ((f * (K1 + 1)) / (f + K1 * (1 - B + (B * d.len) / index.avgdl)));
    }
    if (d.contradicted) weight *= CONTRADICTED_WEIGHT;
    if (versionQuestion && d.u.kind === 'package') weight *= VERSION_QUESTION_MANIFEST_WEIGHT;
    const kindWeight = d.soleUnit ? 1 : (KIND_WEIGHT[d.u.kind] ?? 1);
    // `lexical` is the score without the exact-name bonus: the relevance cutoff is measured against it, so a symbol named
    // exactly in the question does not push its own tests and documentation below the cut (boundry.process/1).
    if (s + bonus > 0) scored.push({ u: d.u, score: (s + bonus) * kindWeight * weight, lexical: s * kindWeight * weight });
  }
  return { terms: q, hits: scored.sort((a, b) => b.score - a.score || (a.u.path < b.u.path ? -1 : a.u.path > b.u.path ? 1 : a.u.lineStart - b.u.lineStart)) };
}

const STATIC_LIMITATIONS = [
  'Ranking is lexical (BM25); a question phrased in words the source never uses may miss relevant code.',
  'Declarations are found by line patterns and extents by brace balance, not a parser: nested, computed or re-exported-by-wildcard symbols can be missed.',
  'testedBy and referencedBy mean a file names the identifier (bounded to its first 800 distinct identifiers), not that it calls it, exercises it or passes.',
  'snapshot.status "current" means the newest commit ingested for that repository and ref, not necessarily the repository\'s latest commit.',
  'authority.released compares against ingested release artifacts only: "unknown" means no ingested artifact covers the path, not that it is unreleased. authority.deployed is always "unknown": no deployment evidence is recorded.',
  'authority.tested is "passed" or "failed" only from a recorded test run at the snapshot\'s own commit; results from other commits make it "stale". For a test, it is that test\'s own result; for anything else, the results of the test files that name it: naming is not proof that a test exercises it.',
];

export class KnowledgeReader {
  #store;
  #sourceDir;
  #cache = new Map();
  #blobs = new Map();
  #readers = new Map();
  #artifactFiles = new Map();
  #expected;
  #testResults = new Map();

  /**
   * @param {import('./store.mjs').KnowledgeStore} store
   * @param {{ sourceDir?: (repositoryId: string) => string | null }} [options] where a git checkout of each repository is,
   *   for excerpts and source reads. Without one, answers carry locations but no excerpts, and say so.
   */
  constructor(store, { sourceDir = () => null, expected = async () => [] } = {}) {
    this.#store = store;
    this.#sourceDir = sourceDir;
    this.#expected = expected;
  }

  /** Coverage, freshness and cross-repository conflicts (`boundry.coverage/1`, coverage.mjs). */
  async coverage({ repository } = {}) {
    return coverageReport(this, this.#store, { expected: await this.#expected(), sourceDir: this.#sourceDir, repository });
  }

  /** Every snapshot with its status: `current` for the newest commit of each (repository, ref), else `historical`. */
  async snapshots({ repository } = {}) {
    const all = await this.#store.listSnapshots();
    const newest = new Map();
    for (const s of all) {
      const k = `${s.repositoryId}\u0000${s.ref ?? ''}`;
      if (!newest.has(k)) newest.set(k, s.snapshotId);
    }
    return all
      .map((s) => ({ ...s, status: newest.get(`${s.repositoryId}\u0000${s.ref ?? ''}`) === s.snapshotId ? 'current' : 'historical' }))
      .filter((s) => !repository || matchesRepository(s.repositoryId, repository));
  }

  /** Ingested release artifacts, optionally of one repository, newest publication first. */
  async artifacts({ repository } = {}) {
    const all = await this.#store.listArtifacts();
    return all.filter((a) => !repository || matchesRepository(a.repositoryId, repository)).map(({ artifactId, registry, packageName, version, publishedAt, integrity, repositoryId, packageDir, fileCount, fetchedAt }) => ({ artifactId, registry, packageName, version, publishedAt, integrity, repositoryId, packageDir, fileCount, fetchedAt }));
  }

  /** The snapshot a request names: a repository (full id, owner/name or name) and optionally a commit or its prefix. */
  async resolve({ repository, commit } = {}) {
    const list = await this.snapshots({ repository });
    const candidates = commit ? list.filter((s) => s.commit.startsWith(commit)) : list.filter((s) => s.status === 'current');
    return candidates;
  }

  async #index(snapshot) {
    const hit = this.#cache.get(snapshot.snapshotId);
    if (hit) return hit;
    const { units, files } = await this.#store.unitsOf(snapshot);
    const index = buildIndex(units, files);
    this.#cache.set(snapshot.snapshotId, index);
    if (this.#cache.size > 16) this.#cache.delete(this.#cache.keys().next().value);
    return index;
  }

  /**
   * Blob texts by id through one long-lived `git cat-file --batch` per repository (`BlobReader`), with a small bounded
   * cache. A blob id names its content, so a cached text can never be stale.
   */
  async #texts(dir, blobs) {
    const missing = [...new Set(blobs)].filter((b) => !this.#blobs.has(`${dir}\u0000${b}`));
    if (missing.length) {
      const reader = this.#readers.get(dir) ?? this.#readers.set(dir, new BlobReader(dir)).get(dir);
      const read = await Promise.all(missing.map((b) => reader.read(b).catch(() => null)));
      for (const [i, b] of missing.entries()) {
        this.#blobs.set(`${dir}\u0000${b}`, read[i]);
        if (this.#blobs.size > 256) this.#blobs.delete(this.#blobs.keys().next().value);
      }
    }
    return new Map(blobs.map((b) => [b, this.#blobs.get(`${dir}\u0000${b}`) ?? null]));
  }

  async #excerpt(snapshot, unit, maxLines) {
    const dir = this.#sourceDir(snapshot.repositoryId);
    if (!dir || maxLines <= 0) return null;
    const text = (await this.#texts(dir, [unit.blob])).get(unit.blob);
    if (text === null) return null;
    const lines = text.split(/\r?\n/);
    const end = Math.min(unit.lineEnd, unit.lineStart + maxLines - 1, lines.length);
    return { lineStart: unit.lineStart, lineEnd: end, truncated: end < unit.lineEnd, text: lines.slice(unit.lineStart - 1, end).join('\n') };
  }

  /**
   * Ranked, located, evidence-classified context for a question.
   *
   * @param {{ question: string, repository?: string, commit?: string, limit?: number, kinds?: string[], maxExcerptLines?: number, budgetChars?: number }} request
   */
  async context({ question, repository, commit, limit = 8, kinds, maxExcerptLines = 30, budgetChars = 12_000 }) {
    const snapshots = await this.resolve({ repository, commit });
    const limitations = [...STATIC_LIMITATIONS];
    if (snapshots.length === 0) {
      limitations.unshift(repository ? `No ingested snapshot matches repository "${repository}"${commit ? ` at commit ${commit}` : ''}.` : 'No repository has been ingested.');
      return { schema: CONTEXT_SCHEMA, query: { question, repository: repository ?? null, commit: commit ?? null }, ranking: RANKING, snapshots: [], findings: [], limitations, budget: { chars: budgetChars, used: 0, omitted: 0 } };
    }

    const pooled = [];
    for (const snapshot of snapshots) {
      const index = await this.#index(snapshot);
      index.releases = await this.#releases(snapshot.repositoryId);
      index.testRuns = await this.#testEvidence(snapshot);
      const { hits } = bm25(index, question);
      for (const h of hits) if (!kinds || kinds.includes(h.u.kind)) pooled.push({ ...h, snapshot, index });
    }
    pooled.sort((a, b) => b.score - a.score);

    // Read the blobs of every finding that can be returned in one batch per repository, before composing.
    const byDir = new Map();
    for (const h of pooled.slice(0, limit * 4)) {
      const d = this.#sourceDir(h.snapshot.repositoryId);
      if (d && maxExcerptLines > 0) (byDir.get(d) ?? byDir.set(d, []).get(d)).push(h.u.blob);
    }
    for (const [d, blobs] of byDir) await this.#texts(d, blobs);

    // The budget keeps findings before excerpts. Pass 1 chooses findings in rank order without excerpts (location,
    // evidence, authority) while they fit; pass 2 adds excerpts in rank order while they fit. A finding is omitted only
    // when even its excerpt-free form no longer fits; `omitted` counts those, within `limit`.
    const chosen = [];
    const perFile = new Map();
    let used = 0;
    let omitted = 0;
    const top = pooled.reduce((m, h) => Math.max(m, h.lexical), 0);
    for (const h of pooled) {
      if (chosen.length + omitted >= limit) break;
      if (h.lexical < top * 0.15 && h.score < top * 0.15) continue;
      const fk = `${h.snapshot.snapshotId}\u0000${h.u.path}`;
      if ((perFile.get(fk) ?? 0) >= 3) continue;
      const finding = await this.#finding(h, maxExcerptLines);
      const lean = { ...finding, excerpt: null };
      const leanSize = JSON.stringify(lean).length;
      if (used + leanSize > budgetChars) { omitted += 1; continue; }
      chosen.push({ lean, full: finding, extra: JSON.stringify(finding).length - leanSize });
      used += leanSize;
      perFile.set(fk, (perFile.get(fk) ?? 0) + 1);
    }
    const findings = chosen.map((c) => {
      if (c.full.excerpt && used + c.extra <= budgetChars) { used += c.extra; return c.full; }
      return c.lean;
    });
    if (findings.length === 0) limitations.unshift('No unit in the selected snapshots matches the question\'s terms.');
    // Conflicts are reported, never resolved silently: every documentation claim in the snapshot that contradicts a
    // manifest among the findings, or that is itself a finding, whether or not demotion kept the document in the list.
    const reported = new Set();
    const report = (path, v) => {
      const line = `Documentation ${path}:${v.line} claims ${v.package} ${v.claimed.join(' / ')}; the manifest ${v.manifestPath} at this commit declares ${v.manifestVersion}. Prefer the manifest.`;
      if (!reported.has(line)) { reported.add(line); limitations.unshift(line); }
    };
    const packagesFound = new Set(findings.filter((f) => f.kind === 'package').map((f) => f.name));
    for (const snapshot of snapshots) {
      const index = await this.#index(snapshot);
      for (const [u, verdicts] of index.conflicts) for (const v of verdicts) if (v.verdict === 'contradicts' && packagesFound.has(v.package)) report(u.path, v);
    }
    for (const f of findings) for (const v of f.evidence.versionClaims ?? []) if (v.verdict === 'contradicts') report(f.location.path, v);
    if (findings.some((f) => f.excerpt === null) && snapshots.some((s) => !this.#sourceDir(s.repositoryId))) {
      limitations.unshift('No source checkout is configured for at least one repository, so findings carry locations without excerpts.');
    }
    if (snapshots.some((s) => s.status === 'historical')) limitations.unshift('At least one snapshot used is historical: it is not the newest ingested commit of its repository.');

    return {
      schema: CONTEXT_SCHEMA,
      query: { question, repository: repository ?? null, commit: commit ?? null },
      ranking: RANKING,
      snapshots: snapshots.map(snapshotView),
      findings,
      limitations,
      budget: { chars: budgetChars, used, omitted },
    };
  }

  async #finding({ u, score, snapshot, index }, maxExcerptLines) {
    const evidence = {};
    if (SYMBOL_KINDS.has(u.kind) && u.name.length >= 4) {
      evidence.testedBy = [...(index.testsNaming.get(u.name) ?? [])].sort().slice(0, 5);
      evidence.referencedBy = [...(index.filesNaming.get(u.name) ?? [])].filter((p) => p !== u.path && !(index.testsNaming.get(u.name)?.has(p))).sort().slice(0, 8);
      evidence.documentedIn = (index.docsMentioning.get(u.name) ?? []).slice(0, 5);
    }
    if (u.kind === 'section' && u.attributes?.mentions?.length) {
      // Only API-shaped names (mixed case: camelCase or PascalCase) are checked; words, paths and CONSTANTS are not.
      const idents = u.attributes.mentions.filter((m) => /^[A-Za-z_$][\w$]*$/.test(m) && m.length >= 4 && /[a-z]/.test(m) && /[A-Z]/.test(m));
      evidence.mentions = { implemented: idents.filter((m) => index.symbols.has(m)), notFoundInSnapshot: idents.filter((m) => !index.symbols.has(m)) };
    }
    if (u.attributes?.facts) evidence.facts = u.attributes.facts;
    if (index.runsOf.get(u)?.length) evidence.runs = index.runsOf.get(u);
    if (u.kind === 'file' && index.runBy.get(u.path)?.length) evidence.runBy = [...index.runBy.get(u.path)].sort();
    // A declaration carries its file's stated purpose, so the support travels with whichever unit of the file is returned.
    const fileUnit = u.kind !== 'file' ? index.fileUnits.get(u.path) : null;
    if (fileUnit?.summary && fileUnit.summary !== u.summary) evidence.fileSummary = fileUnit.summary;
    const verdicts = index.conflicts.get(u) ?? [];
    if (verdicts.length) evidence.versionClaims = verdicts;
    const release = releaseOf(u, index.releases ?? []);
    if (release.package) evidence.release = release.package;
    const contradictions = verdicts.filter((v) => v.verdict === 'contradicts');
    const tested = testedOf(u, evidence.testedBy ?? [], index.testRuns);
    if (tested.evidence) evidence.tests = tested.evidence;
    const authority = {
      documented: u.role === 'documentation' ? 'claims' : (index.docsMentioning.get(u.name)?.length ? 'mentioned' : 'no'),
      implemented: u.role === 'documentation' || u.role === 'test' ? 'no' : 'yes',
      tested: tested.status,
      released: release.status,
      deployed: 'unknown',
      ...(contradictions.length ? { contradictedBy: contradictions.map((v) => `${v.manifestPath} (${v.package} ${v.manifestVersion})`) } : {}),
    };
    return {
      id: `${snapshot.snapshotId}:${u.path}#L${u.lineStart}-L${u.lineEnd}`,
      kind: u.kind,
      name: u.name,
      basis: BASIS[u.role] ?? 'configuration',
      exported: u.exported,
      score: Math.round(score * 1000) / 1000,
      location: {
        repositoryId: snapshot.repositoryId,
        commit: snapshot.commit,
        path: u.path,
        blob: u.blob,
        lineStart: u.lineStart,
        lineEnd: u.lineEnd,
        url: snapshot.locator.startsWith('https://github.com/') ? `${snapshot.locator.replace('/tree/', '/blob/')}/${u.path}#L${u.lineStart}-L${u.lineEnd}` : null,
      },
      snapshot: { status: snapshot.status, extractorVersion: snapshot.extractorVersion },
      authority,
      signature: u.signature || null,
      summary: u.summary || null,
      evidence,
      excerpt: await this.#excerpt(snapshot, u, maxExcerptLines),
    };
  }

  /**
   * Release artifacts of a repository with their file maps, newest publication first. Re-listed on every call (a cheap
   * query) so a newly ingested artifact is seen at once; each artifact's files are cached (an artifact never changes).
   */
  async #releases(repositoryId) {
    const artifacts = await this.#store.listArtifacts({ repositoryId });
    const out = [];
    for (const a of artifacts) {
      if (!this.#artifactFiles.has(a.artifactId)) {
        const files = await this.#store.artifactFiles(a.artifactId);
        this.#artifactFiles.set(a.artifactId, new Map(files.map((f) => [f.path, f])));
      }
      out.push({ ...a, files: this.#artifactFiles.get(a.artifactId) });
    }
    return out;
  }

  /**
   * Recorded test results for a snapshot: at its commit (`current`) and at other commits (`other`), newest run first.
   * Each run's results are cached (a recorded run never changes).
   */
  async #testEvidence(snapshot) {
    const runs = await this.#store.listTestRuns({ repositoryId: snapshot.repositoryId });
    const view = (r) => ({ runId: r.runId, commit: r.commit, command: r.command, finishedAt: r.finishedAt, exitCode: r.exitCode, environment: r.environment });
    const current = { byIdentity: new Map(), byFileName: new Map(), byFile: new Map(), runs: [] };
    const other = { byFileName: new Map(), byFile: new Map(), runs: [] };
    for (const run of runs) {
      if (!this.#testResults.has(run.runId)) this.#testResults.set(run.runId, await this.#store.testResults(run.runId));
      const target = run.commit === snapshot.commit ? current : other;
      target.runs.push(view(run));
      for (const r of this.#testResults.get(run.runId)) {
        // Newest run first: the first result seen for an identity is the latest.
        if (target === current) { const id = `${r.file}\u0000${r.line}\u0000${r.name}`; if (!current.byIdentity.has(id)) current.byIdentity.set(id, { status: r.status, runId: run.runId }); }
        const fn = `${r.file}\u0000${r.name}`;
        if (!target.byFileName.has(fn)) target.byFileName.set(fn, { status: r.status, runId: run.runId, commit: run.commit });
        const counts = target.byFile.get(r.file) ?? target.byFile.set(r.file, { passed: 0, failed: 0, skipped: 0, todo: 0, runIds: new Set() }).get(r.file);
        counts[r.status] += 1;
        counts.runIds.add(run.runId);
      }
    }
    return { current, other };
  }

  /** Ends the git processes this reader started. */
  close() {
    for (const r of this.#readers.values()) r.close();
    this.#readers.clear();
  }

  /** A bounded read of one file at one snapshot, for follow-up questions. The path must be in the snapshot. */
  async source({ repository, commit, path, startLine = 1, endLine }) {
    const [snapshot] = await this.resolve({ repository, commit });
    if (!snapshot) return null;
    const index = await this.#index(snapshot);
    const file = index.files.find((f) => f.path === path);
    if (!file) return null;
    const dir = this.#sourceDir(snapshot.repositoryId);
    const text = dir ? (await this.#texts(dir, [file.blob])).get(file.blob) : null;
    const base = { repositoryId: snapshot.repositoryId, commit: snapshot.commit, path, blob: file.blob, snapshot: snapshotView(snapshot) };
    if (text === null) return { ...base, available: false, reason: 'no source checkout is configured for this repository', lines: null };
    const lines = text.split(/\r?\n/);
    const from = Math.max(1, startLine);
    const to = Math.min(lines.length, endLine ?? from + 199, from + 199);
    return { ...base, available: true, totalLines: lines.length, lineStart: from, lineEnd: to, text: lines.slice(from - 1, to).join('\n') };
  }
}

/**
 * `authority.tested`, from recorded runs only:
 * - a test unit: its own result at this commit (by file, line and name; then file and name): `passed`, `failed`, or
 *   `executed` (skipped or todo); results only at other commits: `stale`; never run: `exists`;
 * - any other unit: the test files that name it. At this commit, any failure: `failed`; otherwise any pass: `passed`;
 *   only skipped/todo: `executed`. Results only at other commits: `stale`. Named but never run: `named`. Not named by
 *   any test: `unknown`.
 */
function testedOf(u, namingFiles, runs) {
  const viewRuns = (ids, list) => list.filter((r) => ids.has(r.runId));
  if (u.kind === 'test') {
    const own = runs?.current.byIdentity.get(`${u.path}\u0000${u.lineStart}\u0000${u.name}`) ?? runs?.current.byFileName.get(`${u.path}\u0000${u.name}`);
    if (own) return { status: own.status === 'passed' ? 'passed' : own.status === 'failed' ? 'failed' : 'executed', evidence: { scope: 'own', result: own.status, runs: viewRuns(new Set([own.runId]), runs.current.runs) } };
    const old = runs?.other.byFileName.get(`${u.path}\u0000${u.name}`);
    if (old) return { status: 'stale', evidence: { scope: 'own', result: old.status, runs: viewRuns(new Set([old.runId]), runs.other.runs) } };
    return { status: 'exists', evidence: null };
  }
  if (namingFiles.length === 0) return { status: 'unknown', evidence: null };
  const tally = (byFile) => namingFiles.filter((f) => byFile?.has(f)).map((f) => ({ path: f, ...byFile.get(f) }));
  const now = tally(runs?.current.byFile);
  if (now.length) {
    const sum = (k) => now.reduce((n, f) => n + f[k], 0);
    const status = sum('failed') > 0 ? 'failed' : sum('passed') > 0 ? 'passed' : 'executed';
    const ids = new Set(now.flatMap((f) => [...f.runIds]));
    return { status, evidence: { scope: 'files-naming-it', files: now.map(({ runIds, ...f }) => f), runs: viewRuns(ids, runs.current.runs) } };
  }
  const before = tally(runs?.other.byFile);
  if (before.length) {
    const ids = new Set(before.flatMap((f) => [...f.runIds]));
    return { status: 'stale', evidence: { scope: 'files-naming-it', files: before.map(({ runIds, ...f }) => f), runs: viewRuns(ids, runs.other.runs) } };
  }
  return { status: 'named', evidence: null };
}

const CODE_FILE = /\.(mjs|cjs|js|jsx|ts|tsx|mts|cts)$/;
const stemOf = (path) => path.slice(path.lastIndexOf('/') + 1).replace(/\.(d\.)?[cm]?[jt]sx?$/, '');

/**
 * Whether a unit's file shipped in the newest ingested artifact whose package directory contains it:
 * - `identical`: the artifact holds the same path with the same blob id (the same bytes);
 * - `changed`: the artifact holds the path with other bytes (the repository moved on since that release);
 * - `compiled`: the source is not shipped, but a shipped code file of the same name names the symbol;
 * - `absent`: not in the artifact; `unknown`: no ingested artifact covers this path.
 * For a package manifest: whether the version it declares is an ingested published version of that package.
 */
function releaseOf(u, releases) {
  if (u.kind === 'package') {
    const ofPackage = releases.filter((a) => a.packageName === u.name);
    if (ofPackage.length) {
      const declared = u.attributes?.facts?.version ?? null;
      const match = ofPackage.find((a) => a.version === declared);
      const newest = ofPackage[0];
      const topLevel = [...new Set([...newest.files.keys()].map((p) => p.split('/')[0]))].sort().slice(0, 40);
      return {
        status: { artifact: (match ?? newest).artifactId, file: match ? 'version-published' : 'version-not-ingested' },
        package: { declaredVersion: declared, declaredVersionPublished: Boolean(match), newestIngested: { artifactId: newest.artifactId, version: newest.version, publishedAt: newest.publishedAt, topLevel } },
      };
    }
  }
  const covering = releases.filter((a) => a.packageDir === '' || u.path.startsWith(`${a.packageDir}/`));
  if (covering.length === 0) return { status: 'unknown', package: null };
  const a = covering[0];
  const rel = a.packageDir === '' ? u.path : u.path.slice(a.packageDir.length + 1);
  const shipped = a.files.get(rel);
  let file = 'absent';
  if (shipped) file = shipped.blob === u.blob ? 'identical' : 'changed';
  else if (SYMBOL_KINDS.has(u.kind) && u.name.length >= 4 && CODE_FILE.test(u.path)) {
    const stem = stemOf(u.path);
    for (const [p, f] of a.files) if (CODE_FILE.test(p) && stemOf(p) === stem && f.identifiers?.includes(u.name)) { file = 'compiled'; break; }
  }
  return { status: { artifact: a.artifactId, file }, package: null };
}

function matchesRepository(repositoryId, wanted) {
  const w = wanted.replace(/^repository:/, '').replace(/^https:\/\//, '').replace(/\.git$/, '');
  const id = repositoryId.slice('repository:'.length);
  return id === w || id.endsWith(`/${w}`);
}

function snapshotView(s) {
  return { snapshotId: s.snapshotId, repositoryId: s.repositoryId, ref: s.ref, commit: s.commit, committedAt: s.committedAt, status: s.status, extractorVersion: s.extractorVersion, fileCount: s.fileCount, unitCount: s.unitCount, ingestedAt: s.ingestedAt, locator: s.locator };
}

/**
 * A `boundry.context/1` answer as plain text for any model's context window. Provider-neutral: no role markup, no
 * vendor tags. Every finding keeps its citation, so a model's answer can be checked against the source.
 */
export function renderContext(ctx) {
  const out = [];
  out.push(`# Boundry knowledge (${ctx.schema})`);
  out.push(`Question: ${ctx.query.question}`);
  for (const s of ctx.snapshots) out.push(`Snapshot: ${s.repositoryId} @ ${s.commit.slice(0, 12)} (${s.status}, committed ${s.committedAt})`);
  out.push('');
  ctx.findings.forEach((f, i) => {
    const where = `${f.location.path}:${f.location.lineStart}-${f.location.lineEnd}`;
    out.push(`## [${i + 1}] ${f.kind} ${f.name} — ${where}`);
    out.push(`basis: ${f.basis}; snapshot: ${f.snapshot.status}${f.exported ? '; exported' : ''}`);
    const a = f.authority;
    if (f.evidence.tests) out.push(`test evidence (${f.evidence.tests.scope}): ${f.evidence.tests.result ?? (f.evidence.tests.files ?? []).map((x) => `${x.path} passed ${x.passed}, failed ${x.failed}, skipped ${x.skipped}`).join('; ')}; runs: ${f.evidence.tests.runs.map((r) => `${r.command} at ${r.commit.slice(0, 12)} (${r.finishedAt})`).join('; ')}`);
    if (a) out.push(`authority: implemented ${a.implemented}; documented ${a.documented}; tested ${a.tested}; released ${typeof a.released === 'string' ? a.released : `${a.released.file} in ${a.released.artifact}`}; deployed ${a.deployed}${a.contradictedBy ? `; CONTRADICTED by ${a.contradictedBy.join(', ')}` : ''}`);
    if (f.evidence.release) out.push(`release: declares ${f.evidence.release.declaredVersion} (${f.evidence.release.declaredVersionPublished ? 'published' : 'not among ingested published versions'}); newest ingested ${f.evidence.release.newestIngested.artifactId}, published ${f.evidence.release.newestIngested.publishedAt ?? 'at an unknown time'}, ships: ${f.evidence.release.newestIngested.topLevel.join(', ')}`);
    if (f.summary) out.push(`summary: ${f.summary}`);
    if (f.evidence.facts) out.push(`facts: ${JSON.stringify(f.evidence.facts)}`);
    if (f.evidence.testedBy?.length) out.push(`named by tests: ${f.evidence.testedBy.join(', ')}`);
    if (f.evidence.referencedBy?.length) out.push(`referenced by: ${f.evidence.referencedBy.join(', ')}`);
    if (f.evidence.runs?.length) out.push(`runs: ${f.evidence.runs.map((r) => `${r.path}${r.summary ? ` (${r.summary})` : ''}`).join('; ')}`);
    if (f.evidence.runBy?.length) out.push(`run by package scripts: ${f.evidence.runBy.join(', ')}`);
    if (f.evidence.fileSummary) out.push(`file: ${f.evidence.fileSummary}`);
    if (f.evidence.documentedIn?.length) out.push(`mentioned in docs: ${f.evidence.documentedIn.join('; ')}`);
    if (f.evidence.mentions?.notFoundInSnapshot?.length) out.push(`documented identifiers with no implementation found in this snapshot: ${f.evidence.mentions.notFoundInSnapshot.join(', ')}`);
    if (f.excerpt) out.push('```', f.excerpt.text, f.excerpt.truncated ? '… (truncated)' : '', '```');
    else if (f.signature) out.push(`signature: ${f.signature}`);
    out.push('');
  });
  out.push('Limitations:');
  for (const l of ctx.limitations) out.push(`- ${l}`);
  return out.join('\n');
}
