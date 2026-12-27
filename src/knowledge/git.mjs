/**
 * Read-only access to a git repository through the `git` command line. Git is the authority for repository content:
 * this module resolves a revision to a commit, lists the tree at that commit with each file's blob id, and reads blobs
 * by id. A blob id is the SHA-1 of the content, so what is read is exactly what the commit holds, and a knowledge unit
 * that names (path, blob) can always be checked against the source.
 *
 * Nothing here writes to the repository, fetches, or touches the working tree.
 */
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const MAX_BUFFER = 256 * 1024 * 1024;

async function git(dir, args) {
  const { stdout } = await run('git', ['-C', dir, ...args], { maxBuffer: MAX_BUFFER, encoding: 'utf8' });
  return stdout;
}

/** The full commit id a revision names, its committer time, and the first line of its message. */
export async function resolveCommit(dir, rev = 'HEAD') {
  const out = await git(dir, ['log', '-1', '--format=%H%x00%cI%x00%s', `${rev}^{commit}`, '--']);
  const [commit, committedAt, subject] = out.trim().split('\u0000');
  if (!/^[0-9a-f]{40}$/.test(commit ?? '')) throw new Error(`git: ${rev} does not name a commit in ${dir}`);
  return { commit, committedAt: new Date(committedAt).toISOString(), subject };
}

/** Every blob in the tree of `commit`: `{ path, blob, size }`, sorted by path. Submodules and symlinks are skipped. */
export async function listTree(dir, commit) {
  const out = await git(dir, ['ls-tree', '-r', '-l', '-z', '--full-tree', commit]);
  const files = [];
  for (const entry of out.split('\u0000')) {
    if (!entry) continue;
    const tab = entry.indexOf('\t');
    const [mode, type, blob, size] = entry.slice(0, tab).split(/\s+/);
    if (type !== 'blob' || mode === '120000') continue;
    files.push({ path: entry.slice(tab + 1), blob, size: Number(size) });
  }
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * Reads many blobs through one `git cat-file --batch` process. Returns a Map blob → utf8 text. A blob that git does not
 * have is absent from the map (the caller decides whether that is an error).
 */
export function readBlobs(dir, blobs) {
  const wanted = [...new Set(blobs)];
  if (wanted.length === 0) return Promise.resolve(new Map());
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-C', dir, 'cat-file', '--batch'], { stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks = [];
    let stderr = '';
    child.stdout.on('data', (c) => chunks.push(c));
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`git cat-file failed (${code}): ${stderr.trim()}`));
      const buf = Buffer.concat(chunks);
      const result = new Map();
      let at = 0;
      for (const blob of wanted) {
        const nl = buf.indexOf(10, at);
        if (nl < 0) break;
        const header = buf.subarray(at, nl).toString('utf8');
        at = nl + 1;
        if (header.endsWith(' missing')) continue;
        const size = Number(header.split(' ')[2]);
        result.set(blob, buf.subarray(at, at + size).toString('utf8'));
        at += size + 1;
      }
      resolve(result);
    });
    child.stdin.end(wanted.map((b) => `${b}\n`).join(''));
  });
}

/** One blob's text, or null when the repository does not hold it. */
export async function readBlob(dir, blob) {
  return (await readBlobs(dir, [blob])).get(blob) ?? null;
}
