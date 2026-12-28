/**
 * The Hetzner deployment scripts (deploy/hetzner), run for real against a stand-in `docker` (test/fixtures/fake-docker.mjs)
 * that records every call and simulates container state. `docker exec` runs the real knowledge CLI against real git
 * mirrors and a real FeltDB store. What these tests hold the scripts to: the order (build, backup with the current image,
 * replace, wait for readiness), the container's mounts, environment and loopback port, rollback when readiness never
 * comes, refusal without prerequisites, and a sync that mirrors, ingests into the service's store, and survives one
 * failing repository.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createFeltDB } from '@feltdb/core';

import { KnowledgeReader, KnowledgeStore } from '../src/knowledge/index.mjs';
import { prepare } from '../src/application.mjs';
import { knowledgeSourceDirs } from '../src/main.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const FAKE = fileURLToPath(new URL('./fixtures/fake-docker.mjs', import.meta.url));
const git = (dir, ...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' }).trim();

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  symlinkSync(FAKE, join(bin, 'docker'));
  const base = join(dir, 'opt');
  mkdirSync(base);
  const state = join(dir, 'state.json');
  const log = join(dir, 'docker.log');
  return { dir, bin, base, state, log, calls: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []), close: () => rmSync(dir, { recursive: true, force: true }) };
}

/** A /ready endpoint whose answer depends on which image the fake container runs. */
async function readiness(sb, readyFor = () => true) {
  const server = createServer((req, res) => {
    const st = existsSync(sb.state) ? JSON.parse(readFileSync(sb.state, 'utf8')) : { containers: {} };
    const c = st.containers['boundry-intel'];
    const ok = c?.running && readyFor(c.image);
    res.writeHead(ok ? 200 : 503, { 'content-type': 'application/json' }).end(JSON.stringify({ status: ok ? 'ready' : 'not ready' }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { port: server.address().port, close: () => new Promise((r) => server.close(r)) };
}

/** Runs a script without blocking this process: the readiness server above must keep answering while it runs. */
function sh(script, options) {
  return new Promise((resolve) => {
    const child = spawn('sh', [script], options);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

const env = (sb, extra = {}) => ({ PATH: `${sb.bin}:${process.env.PATH}`, HOME: process.env.HOME, FAKE_DOCKER_STATE: sb.state, FAKE_DOCKER_LOG: sb.log, REQUIRE_ROOT: '0', ...extra });

function prerequisites(sb, port) {
  writeFileSync(join(sb.base, 'env'), `NODE_ENV=development\nBOUNDRY_INTEL_OPERATOR_TOKEN=${'o'.repeat(40)}\nBOUNDRY_INTEL_READER_TOKEN=${'r'.repeat(40)}\n`);
  writeFileSync(join(sb.base, 'knowledge-sources.json'), JSON.stringify({ repositories: [] }));
  writeFileSync(sb.state, JSON.stringify({ containers: { 'boundry-intel': { image: 'boundry-intel:local', running: true, env: {}, volumes: ['boundry_intel_data:/data'], ports: [`127.0.0.1:${port}:8080`] } }, images: ['boundry-intel:local'] }));
}

test('deploy: builds beside the running image, backs up with the current image, replaces the container with the knowledge mounts, and waits for readiness', async () => {
  const sb = sandbox();
  const ready = await readiness(sb);
  try {
    prerequisites(sb, ready.port);
    const r = await sh(join(ROOT, 'deploy/hetzner/deploy-knowledge.sh'), { cwd: ROOT, env: env(sb, { BASE: sb.base, PORT: String(ready.port), BACKUP_DIR: join(sb.dir, 'backups'), READY_ATTEMPTS: '5' }) });
    assert.equal(r.status, 0, r.stderr);
    const calls = sb.calls().map((c) => c.slice(0, 2).join(' '));
    const at = (prefix) => calls.findIndex((c) => c.startsWith(prefix));
    assert.ok(at('build') >= 0 && at('build') < at('stop'), 'build before anything stops');
    assert.ok(at('stop') < at('start'), 'the backup stops and restarts the running container');
    assert.ok(at('tag boundry-intel:local') > at('start'), 'the current image is kept as previous after the backup');
    const backup = sb.calls().find((c) => c.includes('--entrypoint'));
    assert.equal(backup[backup.indexOf('tar') + 1], 'boundry-intel:local', 'the backup archives with the current image');
    const st = JSON.parse(readFileSync(sb.state, 'utf8'));
    const c = st.containers['boundry-intel'];
    assert.equal(c.image, 'boundry-intel:next');
    assert.deepEqual(c.ports, [`127.0.0.1:${ready.port}:8080`], 'loopback only');
    assert.deepEqual(c.volumes, ['boundry_intel_data:/data', `${sb.base}/mirrors:/mirrors:ro`, `${sb.base}/knowledge-sources.json:/etc/boundry-intel/knowledge-sources.json:ro`]);
    assert.equal(c.env.BOUNDRY_INTEL_KNOWLEDGE_SOURCES, '/etc/boundry-intel/knowledge-sources.json');
    assert.ok(st.images.includes('boundry-intel:previous'));
    assert.ok(readFileSync(join(sb.dir, 'docker.log'), 'utf8').includes('"tag","boundry-intel:next","boundry-intel:local"'), 'the new image becomes :local once ready');
    assert.match(readFileSync(join(sb.dir, 'backups', readFileSync(join(sb.dir, 'docker.log'), 'utf8').match(/intel-\d{8}T\d{6}Z\.tgz/)[0] + '.verify.json'), 'utf8'), /"restorable": true/);
  } finally {
    await ready.close();
    sb.close();
  }
});

test('deploy: a second deploy keeps the image that was running as :previous, not the one just built', async () => {
  const sb = sandbox();
  const ready = await readiness(sb);
  try {
    prerequisites(sb, ready.port);
    const deploy = () => sh(join(ROOT, 'deploy/hetzner/deploy-knowledge.sh'), { cwd: ROOT, env: env(sb, { BASE: sb.base, PORT: String(ready.port), BACKUP_DIR: join(sb.dir, 'backups'), READY_ATTEMPTS: '5' }) });
    const first = await deploy();
    assert.equal(first.status, 0, first.stderr);
    const running = JSON.parse(readFileSync(sb.state, 'utf8')).containers['boundry-intel'].imageId;
    const second = await deploy();
    assert.equal(second.status, 0, second.stderr);
    const st = JSON.parse(readFileSync(sb.state, 'utf8'));
    assert.equal(st.ids['boundry-intel:previous'], running);
    assert.notEqual(st.containers['boundry-intel'].imageId, running);
  } finally {
    await ready.close();
    sb.close();
  }
});

test('deploy: with KNOWLEDGE=auto and no sources file, deploys without the knowledge mounts', async () => {
  const sb = sandbox();
  const ready = await readiness(sb);
  try {
    prerequisites(sb, ready.port);
    rmSync(join(sb.base, 'knowledge-sources.json'));
    const r = await sh(join(ROOT, 'deploy/hetzner/deploy-knowledge.sh'), { cwd: ROOT, env: env(sb, { KNOWLEDGE: 'auto', BASE: sb.base, PORT: String(ready.port), BACKUP_DIR: join(sb.dir, 'backups'), READY_ATTEMPTS: '5' }) });
    assert.equal(r.status, 0, r.stderr);
    const c = JSON.parse(readFileSync(sb.state, 'utf8')).containers['boundry-intel'];
    assert.deepEqual(c.volumes, ['boundry_intel_data:/data']);
    assert.deepEqual(c.env, {});
  } finally {
    await ready.close();
    sb.close();
  }
});

test('deploy: when the new image never becomes ready, the previous image is put back and the deploy fails', async () => {
  const sb = sandbox();
  const ready = await readiness(sb, (image) => image !== 'boundry-intel:next');
  try {
    prerequisites(sb, ready.port);
    const r = await sh(join(ROOT, 'deploy/hetzner/deploy-knowledge.sh'), { cwd: ROOT, env: env(sb, { BASE: sb.base, PORT: String(ready.port), BACKUP_DIR: join(sb.dir, 'backups'), READY_ATTEMPTS: '3' }) });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /rolling back/);
    assert.match(r.stderr, /rolled back; the previous image is serving/);
    const c = JSON.parse(readFileSync(sb.state, 'utf8')).containers['boundry-intel'];
    assert.equal(c.image, 'boundry-intel:previous');
    assert.ok(c.volumes.includes(`${sb.base}/mirrors:/mirrors:ro`), 'the rollback keeps the knowledge mounts');
    assert.ok(c.running);
  } finally {
    await ready.close();
    sb.close();
  }
});

test('deploy: refuses to run unprivileged unless told it may (the host runs it as root)', () => {
  if (process.getuid?.() === 0) return; // as root the guard passes, which is the point; nothing to observe
  const sb = sandbox();
  try {
    const r = spawnSync('sh', [join(ROOT, 'deploy/hetzner/deploy-knowledge.sh')], { cwd: ROOT, env: env(sb, { BASE: sb.base, REQUIRE_ROOT: '1' }), encoding: 'utf8' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /run as root/);
    assert.deepEqual(sb.calls(), []);
  } finally {
    sb.close();
  }
});

test('deploy: refuses without the environment file or the sources file, before building anything', () => {
  const sb = sandbox();
  try {
    writeFileSync(join(sb.base, 'env'), 'NODE_ENV=development\n');
    const r = spawnSync('sh', [join(ROOT, 'deploy/hetzner/deploy-knowledge.sh')], { cwd: ROOT, env: env(sb, { BASE: sb.base }), encoding: 'utf8' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /knowledge-sources\.json is missing/);
    assert.deepEqual(sb.calls(), [], 'no docker call at all');
  } finally {
    sb.close();
  }
});

test('sync: creates and fetches bare mirrors, ingests into the service\'s own store through --service-store, and survives a failing repository', async () => {
  const sb = sandbox();
  const upstream = mkdtempSync(join(tmpdir(), 'deploy-upstream-'));
  const store = join(sb.dir, 'store');
  try {
    git(upstream, 'init', '-q', '-b', 'main');
    git(upstream, 'config', 'user.email', 'f@example.invalid');
    git(upstream, 'config', 'user.name', 'F');
    writeFileSync(join(upstream, 'README.md'), '# Kit\n\n## Usage\n\nCall `openLedger`.\n');
    git(upstream, 'add', '-A');
    git(upstream, 'commit', '-q', '-m', 'one');
    const sources = { schema: 'boundry.knowledge-sources/1', repositories: [
      { owner: 'f', name: 'kit', dir: '/mirrors/kit.git', ref: 'main', url: upstream },
      { owner: 'f', name: 'gone', dir: '/mirrors/gone.git', ref: 'main', url: join(sb.dir, 'no-such-repo') },
    ] };
    writeFileSync(join(sb.base, 'knowledge-sources.json'), JSON.stringify(sources));
    // The env file as on the host: the service's own store configuration, which --service-store resolves.
    writeFileSync(join(sb.base, 'env'), `NODE_ENV=development\nFELTDB_MODE=local\nFELTDB_PATH=${store}\nFELTDB_NAMESPACE=boundry-intel-registry\n`);
    writeFileSync(sb.state, JSON.stringify({ containers: { 'boundry-intel': { image: 'boundry-intel:local', running: true, envFile: join(sb.base, 'env'), env: { BOUNDRY_INTEL_KNOWLEDGE_SOURCES: '/etc/boundry-intel/knowledge-sources.json' }, volumes: [`${join(sb.base, 'mirrors')}:/mirrors:ro`, `${join(sb.base, 'knowledge-sources.json')}:/etc/boundry-intel/knowledge-sources.json:ro`] } }, images: ['boundry-intel:local'] }));
    const run = () => spawnSync('sh', [join(ROOT, 'deploy/hetzner/sync-knowledge.sh')], { env: env(sb, { MIRRORS: join(sb.base, 'mirrors'), FAKE_DOCKER_PATHS: JSON.stringify({ '/mirrors': join(sb.base, 'mirrors') }) }), encoding: 'utf8', timeout: 300_000 });

    const first = run();
    assert.equal(first.status, 1, 'one repository cannot be cloned: the run reports failure');
    assert.match(first.stderr, /cloned /);
    assert.match(first.stderr, /CLONE FAILED/);
    assert.equal(git(join(sb.base, 'mirrors', 'kit.git'), 'rev-parse', '--is-bare-repository'), 'true');
    assert.match(first.stdout, /"repository":\s*"f\/kit",\s*"status":\s*"ingested"/);
    assert.match(first.stdout, /"repository":\s*"f\/gone",\s*"status":\s*"failed"/);

    // Upstream moves on; the next run fetches and ingests the new commit.
    writeFileSync(join(upstream, 'README.md'), '# Kit\n\n## Usage\n\nCall `openLedger`, then `closeLedger`.\n');
    git(upstream, 'commit', '-q', '-am', 'two');
    const second = run();
    assert.match(second.stderr, /fetched /);
    assert.match(second.stdout, /"repository":\s*"f\/kit",\s*"status":\s*"ingested"/);

    // The service's store (same path and namespace the service resolves) holds both commits; the newest is current.
    const db = createFeltDB({ mode: 'local', namespace: 'boundry-intel-registry', path: store, access: 'shared' });
    try {
      await prepare(db);
      const snaps = await new KnowledgeReader(new KnowledgeStore(db)).snapshots();
      assert.deepEqual(snaps.map((s) => [s.repositoryId, s.commit, s.status]), [['repository:github.com/f/kit', git(upstream, 'rev-parse', 'HEAD'), 'current'], ['repository:github.com/f/kit', git(upstream, 'rev-parse', 'HEAD~1'), 'historical']]);
    } finally {
      await db.close();
    }
  } finally {
    sb.close();
    rmSync(upstream, { recursive: true, force: true });
  }
});

test('the example sources file is valid for the service, and the Caddy site serves only the read surface', () => {
  const dirs = knowledgeSourceDirs(join(ROOT, 'deploy/hetzner/knowledge-sources.example.json'));
  assert.deepEqual([...dirs.keys()], ['repository:github.com/rkendel1/boundry-intel']);
  const caddy = readFileSync(join(ROOT, 'deploy/hetzner/Caddyfile.knowledge'), 'utf8');
  assert.match(caddy, /^knowledge\.boundry\.company \{/m);
  assert.match(caddy, /@read path \/health \/ready \/\.well-known\/appport \/appport \/appport\/\* \/mcp/);
  assert.doesNotMatch(caddy.replace(/^#.*$/gm, ''), /\/v1/, 'no write route is proxied');
  assert.match(caddy, /reverse_proxy 127\.0\.0\.1:21010/);
});

test('--service-store refuses a managed (remote) store: the knowledge CLI writes only where the service holds an embedded store', () => {
  const r = spawnSync('node', [join(ROOT, 'scripts/knowledge.mjs'), '--service-store', 'snapshots'], { cwd: ROOT, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'development', FELTDB_MODE: 'remote', FELTDB_URL: 'https://feltdb.example.invalid', FELTDB_TOKEN: 'x', FELTDB_APPLICATION_ID: 'app_x', FELTDB_NAMESPACE: 'ns', FELTDB_ENVIRONMENT: 'production' } });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /--service-store writes only to a local \(embedded\) store; the service is configured for "remote"/);
});
