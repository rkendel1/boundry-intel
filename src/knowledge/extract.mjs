/**
 * Deterministic extraction of knowledge units from one file's text. Pure: the same (path, text) always gives the same
 * units, and nothing here reads a clock, a network or a model.
 *
 * A unit is a *located statement about a file*: what kind of thing is there (an exported symbol, a test, a document
 * section, a manifest fact, a structured record), its name, the line range it occupies, and a short derived summary.
 * A unit is never a copy of the file: the summary is bounded (`MAX_SUMMARY`), the signature is one line, and excerpts
 * are read from the git object at query time (`retrieve.mjs`), so the repository stays the authority for its content.
 *
 * The extractors are heuristic and say so: JavaScript/TypeScript declarations are found by line patterns and their
 * extent by brace balance, not by a parser. What they miss is reported as a limitation in every context answer, never
 * papered over. `EXTRACTOR_VERSION` names the rules; changing any rule must bump it, because units are reused across
 * commits by (path, blob, extractor version).
 */

export const EXTRACTOR_VERSION = 'boundry.extract/3';

/** A semantic version as written in prose or manifests (no range operators). */
const SEMVER = /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/g;
/** A package name as documentation writes it in code spans: `@scope/name` or `name`. */
const PACKAGE_SPAN = /`(@[a-z0-9][\w.-]*\/[a-z0-9][\w.-]*|[a-z][a-z0-9-]{1,63})`/g;

export const MAX_SUMMARY = 280;
export const MAX_SIGNATURE = 240;
export const MAX_IDENTIFIERS = 800;
const MAX_SPAN = 160;

const CODE = /\.(mjs|cjs|js|jsx|ts|tsx|mts|cts)$/;
const DOC = /\.(md|mdx)$/;

/** Which part of a repository a path is, by path alone. Tests win over examples; examples over source. */
export function roleOf(path) {
  const p = `/${path}`;
  if (/\/(test|tests|__tests__|e2e)\//.test(p) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(p)) return 'test';
  if (/(^|\/)package\.json$/.test(path)) return 'manifest';
  if (DOC.test(path)) return 'documentation';
  if (/\/(examples?|templates?|starters?)\//.test(p) || /\/template-[^/]+\//.test(p)) return 'example';
  if (CODE.test(path)) return 'implementation';
  return 'configuration';
}

/** Whether a path is worth extracting at all. Generated bundles, dependencies and lockfiles are not knowledge. */
export function isIndexable(path, size) {
  if (size > 512 * 1024) return false;
  if (/(^|\/)(node_modules|dist|build|coverage|vendor|\.git|\.next|\.turbo|target)\//.test(path)) return false;
  if (/(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/.test(path)) return false;
  if (/\.min\.[cm]?js$/.test(path)) return false;
  if (CODE.test(path) || DOC.test(path)) return true;
  if (/\.json$/.test(path)) return size <= 64 * 1024;
  return /\.(toml|ya?ml)$/.test(path) || /(^|\/)(Dockerfile|Caddyfile)$/.test(path);
}

const clip = (s, n) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length <= n ? t : `${t.slice(0, n - 1)}…`;
};

/** Identifier-like tokens (≥ 3 chars, starting with a letter or _/$), unique, in first-seen order, bounded. */
export function identifiersOf(text, max = MAX_IDENTIFIERS) {
  const seen = new Set();
  for (const m of text.matchAll(/[A-Za-z_$][A-Za-z0-9_$]{2,}/g)) {
    seen.add(m[0]);
    if (seen.size >= max) break;
  }
  return [...seen];
}

/* ------------------------------------------------ code ------------------------------------------------ */

const DECLARATIONS = [
  // [regex, kind]; group 1 = name. Order matters: the first match on a line wins.
  [/^\s*export\s+default\s+(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)?/, 'function'],
  [/^\s*export\s+default\s+class\s+([A-Za-z_$][\w$]*)?/, 'class'],
  [/^\s*export\s+(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/, 'function'],
  [/^\s*export\s+(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, 'class'],
  [/^\s*export\s+(?:declare\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)/, 'constant'],
  [/^\s*export\s+(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)/, 'type'],
  [/^\s*export\s+(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)/, 'type'],
  [/^\s*export\s+(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/, 'type'],
  [/^(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/, 'function'],
  [/^class\s+([A-Za-z_$][\w$]*)/, 'class'],
];

/** The line index where a declaration starting at `start` ends, by brace balance (strings and comments roughly skipped). */
function extentOf(lines, start) {
  let depth = 0;
  let opened = false;
  for (let i = start; i < Math.min(lines.length, start + MAX_SPAN); i += 1) {
    const line = lines[i].replace(/\/\/.*$/, '').replace(/(['"`])(?:\\.|(?!\1).)*\1/g, '""');
    for (const ch of line) {
      if (ch === '{') { depth += 1; opened = true; }
      else if (ch === '}') depth -= 1;
    }
    if (opened && depth <= 0) return i;
    if (!opened && /;\s*$/.test(line)) return i;
  }
  return Math.min(lines.length - 1, start + (opened ? MAX_SPAN - 1 : 0));
}

/**
 * The leading comment of a file, before any code: consecutive `//` lines or one block comment, after a shebang and
 * blank lines. Scripts state their purpose there ("Publish … to npm"), not in a doc comment above a declaration.
 * Returns the comment's text, whitespace-collapsed and clipped; '' when the file starts with code.
 */
export function leadingComment(lines) {
  let i = 0;
  if (lines[0]?.startsWith('#!')) i = 1;
  while (i < lines.length && lines[i].trim() === '') i += 1;
  const out = [];
  if (/^\s*\/\//.test(lines[i] ?? '')) {
    while (i < lines.length && /^\s*\/\//.test(lines[i])) out.push(lines[i++].replace(/^\s*\/\/+\s?/, ''));
  } else if (/^\s*\/\*/.test(lines[i] ?? '')) {
    for (; i < lines.length; i += 1) {
      out.push(lines[i].replace(/^\s*\/\*\*?/, '').replace(/\*\/.*$/, '').replace(/^\s*\*\s?/, ''));
      if (/\*\//.test(lines[i])) break;
    }
  }
  // A license banner is not a purpose.
  const text = out.join(' ').replace(/\s+/g, ' ').trim();
  return /^(copyright|\(c\)|spdx-license|license)/i.test(text) ? '' : clip(text, MAX_SUMMARY);
}

/** The first line of the doc comment immediately above line `i`, if any. */
function docCommentAbove(lines, i) {
  let j = i - 1;
  while (j >= 0 && lines[j].trim() === '') j -= 1;
  if (j < 0 || !/\*\/\s*$/.test(lines[j])) return '';
  const end = j;
  while (j >= 0 && !/\/\*\*/.test(lines[j])) j -= 1;
  if (j < 0) return '';
  const body = lines
    .slice(j, end + 1)
    .map((l) => l.replace(/^\s*\/\*\*?/, '').replace(/\*\/\s*$/, '').replace(/^\s*\*\s?/, ''))
    .join(' ');
  const firstSentence = body.split(/(?<=[.!?])\s/)[0] ?? body;
  return clip(firstSentence, MAX_SUMMARY);
}

function extractCode(path, lines, role) {
  const units = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    // `export { a, b as c }` re-exports: one unit per exported name, located on the export line.
    const reexport = /^\s*export\s+(?:type\s+)?\{([^}]*)\}/.exec(line);
    if (reexport) {
      for (const part of reexport[1].split(',')) {
        const name = part.trim().split(/\s+as\s+/).pop()?.trim();
        if (name && /^[A-Za-z_$][\w$]*$/.test(name)) {
          units.push({ kind: 'export', name, lineStart: i + 1, lineEnd: i + 1, signature: clip(line, MAX_SIGNATURE), summary: '', exported: true });
        }
      }
      continue;
    }
    for (const [re, kind] of DECLARATIONS) {
      const m = re.exec(line);
      if (!m) continue;
      const exported = /^\s*export\b/.test(line);
      const name = m[1] ?? (exported ? 'default' : null);
      if (!name) break;
      const end = extentOf(lines, i);
      units.push({ kind, name, lineStart: i + 1, lineEnd: end + 1, signature: clip(line, MAX_SIGNATURE), summary: docCommentAbove(lines, i), exported });
      break;
    }
    if (role === 'test') {
      const t = /^\s*(?:test|it|describe)(?:\.(?:only|skip|todo))?\s*\(\s*(['"`])((?:\\.|(?!\1).)*)\1/.exec(line);
      if (t) {
        const end = extentOf(lines, i);
        units.push({ kind: 'test', name: clip(t[2], 200), lineStart: i + 1, lineEnd: end + 1, signature: clip(line, MAX_SIGNATURE), summary: '', exported: false });
      }
    }
  }
  return units;
}

/* ------------------------------------------------ documentation ------------------------------------------------ */

function extractMarkdown(lines) {
  const headings = [];
  let fenced = false;
  lines.forEach((line, i) => {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (fenced) return;
    const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (m) headings.push({ level: m[1].length, title: m[2], line: i });
  });
  return headings.map((h, k) => {
    const next = headings.slice(k + 1).find((o) => o.level <= h.level);
    const end = (next ? next.line : lines.length) - 1;
    const body = lines.slice(h.line + 1, end + 1).join('\n');
    const prose = body.replace(/```[\s\S]*?```/g, ' ').split('\n').filter((l) => l.trim() && !/^\s*[|#>-]/.test(l)).join(' ');
    const mentions = [...new Set([...body.matchAll(/`([A-Za-z_$@][\w$./@:-]{1,80})`/g)].map((m) => m[1]))].slice(0, 50);
    // Version claims: a package named in a code span and a version on the same line, in prose (not code blocks).
    // Recorded as claims, never as facts: whether they hold is decided against the manifest at query time.
    const versionClaims = [];
    let inFence = false;
    lines.slice(h.line, end + 1).forEach((line, k) => {
      if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
      if (inFence) return;
      const versions = [...line.matchAll(SEMVER)].map((m) => m[1]);
      if (versions.length === 0) return;
      for (const m of line.matchAll(PACKAGE_SPAN)) {
        for (const version of versions) if (versionClaims.length < 20) versionClaims.push({ package: m[1], version, line: h.line + 1 + k });
      }
    });
    return {
      kind: 'section',
      name: clip(h.title.replace(/`/g, ''), 200),
      lineStart: h.line + 1,
      lineEnd: Math.max(h.line + 1, end + 1),
      signature: clip(lines[h.line], MAX_SIGNATURE),
      summary: clip(prose, MAX_SUMMARY),
      exported: false,
      mentions,
      ...(versionClaims.length ? { versionClaims } : {}),
    };
  });
}

/* ------------------------------------------------ manifests and records ------------------------------------------------ */

/** The 1-based line of the first occurrence of `needle` in `lines`, or 1. */
const lineOf = (lines, needle) => {
  const i = lines.findIndex((l) => l.includes(needle));
  return i < 0 ? 1 : i + 1;
};

function extractPackageJson(lines, json) {
  const units = [];
  const deps = (o) => Object.entries(o ?? {}).map(([k, v]) => `${k}@${v}`);
  const name = typeof json.name === 'string' ? json.name : '(unnamed package)';
  units.push({
    kind: 'package',
    name,
    lineStart: 1,
    lineEnd: lines.length,
    signature: clip(`${name}@${json.version ?? '?'}${json.private ? ' (private)' : ''}`, MAX_SIGNATURE),
    summary: clip(json.description ?? '', MAX_SUMMARY),
    exported: !json.private,
    facts: {
      version: json.version ?? null,
      private: Boolean(json.private),
      engines: json.engines ?? null,
      dependencies: deps(json.dependencies),
      peerDependencies: deps(json.peerDependencies),
      devDependencies: deps(json.devDependencies).slice(0, 60),
      bin: typeof json.bin === 'string' ? { [name]: json.bin } : json.bin ?? null,
      exports: json.exports && typeof json.exports === 'object' ? Object.keys(json.exports).slice(0, 60) : null,
    },
  });
  for (const [script, command] of Object.entries(json.scripts ?? {})) {
    const at = lineOf(lines, `"${script}"`);
    units.push({ kind: 'script', name: `${name} ${script}`, lineStart: at, lineEnd: at, signature: clip(`npm run ${script}: ${command}`, MAX_SIGNATURE), summary: '', exported: false });
  }
  return units;
}

/** Objects in top-level arrays that carry an `id` and a `name` or `description` become `record` units. */
function extractRecords(lines, json) {
  const units = [];
  const visit = (value, key) => {
    if (!Array.isArray(value)) return;
    for (const item of value) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      if (typeof item.id !== 'string' || (typeof item.name !== 'string' && typeof item.description !== 'string')) continue;
      const at = lineOf(lines, `"${item.id}"`);
      units.push({
        kind: 'record',
        name: item.id,
        lineStart: at,
        lineEnd: at,
        signature: clip(`${key}[${item.id}]: ${item.name ?? ''}`, MAX_SIGNATURE),
        summary: clip(item.description ?? '', MAX_SUMMARY),
        exported: false,
        facts: Object.fromEntries(Object.entries(item).filter(([, v]) => typeof v !== 'object' || Array.isArray(v)).map(([k, v]) => [k, Array.isArray(v) ? v.filter((x) => typeof x !== 'object').slice(0, 30) : v])),
      });
    }
  };
  if (Array.isArray(json)) visit(json, '');
  else if (json && typeof json === 'object') for (const [k, v] of Object.entries(json)) visit(v, k);
  return units;
}

/* ------------------------------------------------ entry point ------------------------------------------------ */

/**
 * Extracts every unit of one file. Always includes one `file` unit (the whole file), so every indexed path is findable
 * by its name even when no finer unit is recognised.
 *
 * @returns {{ role: string, units: object[], identifiers: string[] }}
 */
export function extractFile(path, text) {
  const role = roleOf(path);
  const lines = text.split(/\r?\n/);
  let units = [];
  let summary = '';
  let facts = null;
  if (CODE.test(path)) {
    units = extractCode(path, lines, role);
    summary = leadingComment(lines) || docCommentAbove(['', ...lines], lines.findIndex((l) => l.trim() && !/^\s*(\/\*\*|\*|\/\/|\*\/)/.test(l)) + 1) || '';
  } else if (DOC.test(path)) {
    units = extractMarkdown(lines);
    summary = units[0]?.summary ?? '';
  } else if (/\.json$/.test(path)) {
    try {
      const json = JSON.parse(text);
      units = /(^|\/)package\.json$/.test(path) ? extractPackageJson(lines, json) : extractRecords(lines, json);
      summary = typeof json?.description === 'string' ? clip(json.description, MAX_SUMMARY) : typeof json?.schema === 'string' ? `schema ${json.schema}` : '';
      if (json && typeof json === 'object' && !Array.isArray(json) && !/(^|\/)package\.json$/.test(path)) {
        const scalars = Object.entries(json).filter(([, v]) => v === null || ['string', 'number', 'boolean'].includes(typeof v)).slice(0, 30);
        if (scalars.length) facts = Object.fromEntries(scalars.map(([k, v]) => [k, typeof v === 'string' ? clip(v, 200) : v]));
      }
    } catch {
      summary = 'unparseable JSON';
    }
  }
  const fileUnit = { kind: 'file', name: path, lineStart: 1, lineEnd: Math.max(1, lines.length), signature: '', summary, exported: false, ...(facts ? { facts } : {}) };
  // A code file's identifiers say what it names: in a test, what it exercises ("tested by"); anywhere, where a symbol
  // is used ("referenced by"). Bounded, and a set of names rather than the text.
  const identifiers = CODE.test(path) ? identifiersOf(text) : [];
  return { role, units: [fileUnit, ...units], identifiers };
}
