/**
 * The part of npm's semver range grammar that manifests use, deterministic and dependency-free: `||` alternatives,
 * space-separated comparators (`>=`, `>`, `<=`, `<`, `=`), caret `^`, tilde `~`, x-ranges (`1.x`, `1.2.*`, `*`) and hyphen
 * ranges (`1.0.0 - 2.0.0`). Prerelease versions are compared by their numeric core only (stated, not hidden).
 * A range it cannot read (`workspace:*`, `file:…`, a URL, a tag like `latest`) answers `null`: unknown, never false.
 */
const VERSION = /^v?(\d+)(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function parse(v) {
  const m = VERSION.exec(String(v).trim());
  if (!m) return null;
  const n = (x) => (x === undefined || /[xX*]/.test(x) ? null : Number(x));
  return [Number(m[1]), n(m[2]), n(m[3])];
}
const cmp = (a, b) => (a[0] - b[0]) || (a[1] - b[1]) || (a[2] - b[2]);
const fill = (p) => [p[0], p[1] ?? 0, p[2] ?? 0];

/** The comparators of one range part, as `[op, [maj, min, pat]]`, or null when unreadable. */
function comparators(part) {
  const p = part.trim();
  if (p === '' || p === '*' || /^[xX]$/.test(p)) return [];
  const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(p);
  if (hyphen) {
    const a = parse(hyphen[1]); const b = parse(hyphen[2]);
    if (!a || !b) return null;
    return [['>=', fill(a)], b[1] === null ? ['<', [b[0] + 1, 0, 0]] : b[2] === null ? ['<', [b[0], b[1] + 1, 0]] : ['<=', b]];
  }
  const out = [];
  for (const token of p.split(/\s+/)) {
    const m = /^(\^|~|>=|<=|>|<|=)?\s*(.+)$/.exec(token);
    const v = m && parse(m[2]);
    if (!v) return null;
    const op = m[1] ?? '';
    const [maj, min, pat] = v;
    if (op === '^') {
      const lo = fill(v);
      const hi = maj > 0 || min === null ? [maj + 1, 0, 0] : min > 0 || pat === null ? [0, min + 1, 0] : [0, 0, pat + 1];
      out.push(['>=', lo], ['<', hi]);
    } else if (op === '~') {
      out.push(['>=', fill(v)], ['<', min === null ? [maj + 1, 0, 0] : [maj, min + 1, 0]]);
    } else if (op === '' || op === '=') {
      if (min === null) out.push(['>=', [maj, 0, 0]], ['<', [maj + 1, 0, 0]]);
      else if (pat === null) out.push(['>=', [maj, min, 0]], ['<', [maj, min + 1, 0]]);
      else out.push(['=', v]);
    } else {
      out.push([op, fill(v)]);
    }
  }
  return out;
}

/** Whether `version` satisfies `range`: true, false, or null when either cannot be read. */
export function satisfies(range, version) {
  const v = parse(version);
  if (!v || v[1] === null || v[2] === null) return null;
  const parts = String(range).split('||');
  let readable = false;
  for (const part of parts) {
    const cs = comparators(part);
    if (cs === null) continue;
    readable = true;
    const ok = cs.every(([op, b]) => {
      const c = cmp(v, b);
      return op === '>=' ? c >= 0 : op === '>' ? c > 0 : op === '<=' ? c <= 0 : op === '<' ? c < 0 : c === 0;
    });
    if (ok) return true;
  }
  return readable ? false : null;
}
