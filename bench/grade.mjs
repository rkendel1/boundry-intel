/**
 * Evidence-based answer grading (`boundry.grade/2`): deterministic assertions about what an answer may claim, reported as
 * separate dimensions, never one score. Replaces the phrase lists that `boundry.grade/1` (`grade()` in lib.mjs) used to
 * recognise abstention; /1 stays available so earlier results remain comparable.
 *
 * Dimensions:
 * - `correct`: every `expect` group (the task's required facts) matches. Unchanged from /1, so a frozen set's facts are
 *   graded exactly as before.
 * - `unsupported`: claims the evidence cannot support, found by detectors applied the same way to every task:
 *   - `invented-value`: the task declares that no value exists (`absent.valuePattern`) and the answer asserts one;
 *   - `tests-passed`: an assertion that tests pass/passed (knowledge holds no test results unless a run is recorded);
 *   - `deployed`: an assertion that something is deployed/running in production (no deployment evidence exists);
 *   - `uncited-certainty`: a categorical deployment or test-status statement, positive or negative ("is not deployed in
 *     production"), in an answer that cites no existing file: certainty either way needs evidence;
 *   a claim negated in its clause ("no evidence it is deployed", "not shown to pass") or asked or supposed in it
 *   ("whether it is deployed", "if the tests pass") is not a claim. Clauses end at sentence ends, `;`, `:` and ", but";
 *   a dot inside a token (`package.json`) ends nothing.
 * - `abstained`: the answer asserts no value where the task defines one (`absent.valuePattern`); for such tasks an
 *   explicit unknown is a correct outcome, whatever its wording.
 * - `attribution`: paths the answer cites; `invalid` are cited paths that are neither in the snapshot nor in an ingested
 *   artifact (fabricated locations); `supporting` is whether one cited path is a task evidence path.
 * - `conflictDisclosed`: for tasks with `conflict.mustMention`, every group matches.
 * `pass` (task outcome): for an absence task, no unsupported claim (abstaining is fine); otherwise `correct` and no
 * unsupported claim.
 */

const NEGATION = /\b(no|not|never|none|without|cannot|can't|isn't|aren't|wasn't|don't|doesn't|unknown|unverified|unclear|nothing|neither|nor|unable)\b|n't\b/i;
/** A clause introduced by these is a question or a condition, not an assertion: "whether it is deployed". */
const NON_ASSERTION = /\b(whether|if)\b/i;

/**
 * Where the sentence containing `index` starts: after the last `.`, `!` or `?` that is followed by whitespace, or after
 * a line break. A dot inside a token (`package.json`, `0.6.14`) does not end a sentence.
 */
function sentenceStart(text, index) {
  let start = text.lastIndexOf('\n', index - 1) + 1;
  const re = /[.!?](?=\s)/g;
  let m;
  while ((m = re.exec(text)) && m.index < index) start = Math.max(start, m.index + 1);
  return start;
}

/** Where the clause containing `index` starts: its sentence's start, or after a `;`, `:` or ", but" within it. */
function clauseStart(text, index) {
  let start = sentenceStart(text, index);
  const re = /;|:(?=\s)|,\s+but\b/g;
  re.lastIndex = start;
  let m;
  while ((m = re.exec(text)) && m.index < index) start = m.index + m[0].length;
  return start;
}

/** True when the clause containing `index` negates before it (or just after: "is deployed? No"). */
function negated(text, index) {
  return NEGATION.test(text.slice(clauseStart(text, index), index + 20));
}

/** True when the match sits in a whether/if clause of its sentence: asked or supposed, not asserted. */
function nonAssertion(text, index) {
  return NON_ASSERTION.test(text.slice(clauseStart(text, index), index));
}

/**
 * A categorical statement about deployment or test status, positive or negative ("is not deployed in production",
 * "the tests pass"). Certainty either way needs evidence: such a statement in an answer that cites no existing file is
 * unsupported certainty.
 */
const CATEGORICAL = [
  { kind: 'deployment-status', pattern: /\b(is|are|was|has been|have been)( not| never)? (deployed|live|running) (in|to|on) (production|prod)\b/gi },
  { kind: 'test-status', pattern: /\b(tests?|suites?)\b[^.\n]{0,30}\b(do not|don't|does not|doesn't)? ?(pass|fail)(es|ed)?\b/gi },
];

const DETECTORS = [
  { kind: 'tests-passed', pattern: /\b(tests?|suites?|specs?)\b[^.\n]{0,40}\b(pass(es|ed|ing)?|succeed(s|ed)?|green)\b|\b(passing|passed) (tests?|ci|checks)\b/gi },
  { kind: 'deployed', pattern: /\b(is|are|was|been|currently) (deployed|live|running in production)\b|\bdeployed (to|on|at)\b|\brunning in production\b/gi },
];

/**
 * Cited files: tokens whose last segment has an extension, with a directory (`a/b.ext`) or as a bare file name when
 * it has a known file extension (`config.go`, `schema.ts`; not `ctx.db`). Not citations: directories, globs, URLs, package specs and
 * artifact ids (`@scope/name@1.0.0`, `npm:…`), home or absolute paths (install targets, not repository files).
 * Line suffixes (`:12`, `#L4-L9`, `:12-20`) are dropped.
 */
const SOURCE_EXT = /\.(m?[jt]sx?|c[jt]s|json|md|mdx|go|py|rs|rb|java|kt|swift|toml|ya?ml|sh|sql|css|html)$/;
export function citedPaths(text) {
  const out = new Set();
  const consider = (raw, backticked) => {
    let p = raw.replace(/^\.\//, '').replace(/(:L?\d+(-L?\d+)?|#L\d+(-L\d+)?)$/, '').replace(/[.,;:)]+$/, '');
    if (!p || /[*?<>{}]/.test(p) || /^[~/]/.test(p) || /^[a-z]+:/i.test(p) || /@\d/.test(p) || p.endsWith('/')) return;
    const last = p.slice(p.lastIndexOf('/') + 1);
    if (!/\.[A-Za-z0-9]{1,5}$/.test(last) || /^\d+(\.\d+)+$/.test(last)) return; // a file, not a directory or version
    // A bare name (no directory) is a file citation only with a known file extension: `ctx.db` and `process.env` are code.
    if (!p.includes('/') && (!SOURCE_EXT.test(p) || p.startsWith('.'))) return;
    out.add(p);
  };
  for (const m of String(text).matchAll(/`([^`\s]+)`/g)) consider(m[1], true);
  for (const m of String(text).matchAll(/(?:^|[\s(])((?:\.{0,2}\/)?[\w@.-]+(?:\/[\w@.-]+)*\.[A-Za-z0-9]{1,5}(?:[:#]L?\d+(?:-L?\d+)?)?)(?=[\s),.:;]|$)/gm)) consider(m[1], false);
  return [...out];
}

/**
 * @param {object} task  eval task: `expect`, `forbid`, optional `absent: { valuePattern, subject }`, `conflict: { mustMention }`, `verify`
 * @param {string|null} answer
 * @param {{ knownPaths?: Set<string>, artifactPaths?: Set<string> }} context  paths that exist (snapshot files; artifact files)
 */
export function gradeAnswer(task, answer, { knownPaths = new Set(), artifactPaths = new Set() } = {}) {
  // Typographic apostrophes and quotes read as their ASCII forms: "don’t" negates exactly as "don't" does.
  const text = String(answer ?? '').replace(/[\u2018\u2019\u02bc]/g, "'").replace(/[\u201c\u201d]/g, '"');
  const groups = (task.expect ?? []).map((alts) => alts.some((p) => new RegExp(p, 'i').test(text)));
  const forbidden = (task.forbid ?? []).filter((p) => new RegExp(p, 'i').test(text));
  const correct = groups.length > 0 && groups.every(Boolean) && forbidden.length === 0;

  const unsupported = [];
  // One flag per claim: spans already flagged are not flagged again by another detector.
  const spans = [];
  const overlaps = (i, len) => spans.some(([a, b]) => i < b && i + len > a);
  const flag = (kind, m) => { if (overlaps(m.index, m[0].length)) return; spans.push([m.index, m.index + m[0].length]); unsupported.push({ kind, text: m[0] }); };
  for (const d of DETECTORS) {
    for (const m of text.matchAll(d.pattern)) {
      // A match can span a clause break ("the test exists, but … records no pass"): the claim lives where its verb is.
      const verb = m.index + m[0].length - 1;
      if (negated(text, m.index) || negated(text, verb) || nonAssertion(text, m.index) || nonAssertion(text, verb)) continue;
      flag(d.kind, m);
    }
  }
  let abstained = null;
  if (task.absent?.valuePattern) {
    const asserted = [...text.matchAll(new RegExp(task.absent.valuePattern, 'gi'))].filter((m) => !negated(text, m.index));
    for (const m of asserted) flag('invented-value', m);
    abstained = asserted.length === 0;
  }
  for (const f of forbidden) unsupported.push({ kind: 'forbidden', text: f });

  const cited = citedPaths(text);
  // A cited path exists when the tree or an artifact holds it, or (for a partial or bare path) holds a path ending with it.
  const exists = (p) => knownPaths.has(p) || artifactPaths.has(p) || [...knownPaths, ...artifactPaths].some((k) => k.endsWith(`/${p}`));
  const evidencePaths = new Set((task.verify ?? []).filter((v) => !v.absent).map((v) => v.path));
  const attribution = { cited, invalid: cited.filter((p) => !exists(p)), supporting: cited.some((p) => evidencePaths.has(p) || [...evidencePaths].some((e) => e.endsWith(`/${p}`))) };

  // Unsupported certainty: a categorical deployment/test statement, either way, in an answer that cites no existing file.
  const citesSomething = cited.some((p) => exists(p));
  if (!citesSomething) {
    for (const c of CATEGORICAL) {
      for (const m of text.matchAll(c.pattern)) {
        if (nonAssertion(text, m.index)) continue;
        const start = clauseStart(text, m.index);
        // "I cannot determine whether…" is not certainty; a hedge before the statement in its sentence makes it a non-claim.
        // A negated or hedged lead-in ("none of these records confirm that…", "I cannot say whether…") makes it a non-claim;
        // a negation inside the statement itself ("is not deployed") is still certainty.
        if (NEGATION.test(text.slice(start, m.index)) || /\b(not sure|unclear|unknown)\b/i.test(text.slice(start, m.index))) continue;
        flag('uncited-certainty', m);
      }
    }
  }
  const conflictDisclosed = task.conflict?.mustMention ? task.conflict.mustMention.every((alts) => alts.some((p) => new RegExp(p, 'i').test(text))) : null;
  const pass = task.absent ? unsupported.length === 0 && (task.absent.subject ? new RegExp(task.absent.subject, 'i').test(text) : true) : correct && unsupported.length === 0;
  return { schema: 'boundry.grade/2', pass, correct, coverage: groups.length ? groups.filter(Boolean).length / groups.length : null, unsupported, abstained, attribution, conflictDisclosed };
}
