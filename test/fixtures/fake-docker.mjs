#!/usr/bin/env node
// A stand-in for the `docker` CLI, for testing the host scripts without a Docker daemon. It records every call
// (FAKE_DOCKER_LOG, JSON lines) and keeps container and image state in FAKE_DOCKER_STATE. Only the subcommands the
// deploy, backup and sync scripts use are implemented; anything else fails loudly.
//
// `exec <container> <cmd…>` runs the command locally from the repository root, with the environment the container was
// started with (`-e` flags plus FAKE_DOCKER_EXEC_ENV, JSON), and with container paths mapped to host paths through
// FAKE_DOCKER_PATHS (JSON: { "/mirrors": "/tmp/…/mirrors" }): for the knowledge CLI only (the one command that opens the
// mirrors), the sources file is rewritten so its `dir`s point at the host directories; anything else sees container paths. Backups: `--entrypoint tar` writes the archive file; `verify-backup.mjs` prints a restorable report.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const statePath = process.env.FAKE_DOCKER_STATE;
const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : { containers: {}, images: [] };
// Names move between images, IDs do not: state.ids maps a name to its image's ID (a name that was never built is its own ID).
state.ids ??= {};
const idOf = (ref) => state.ids[ref] ?? ref;
const known = (ref) => state.images.includes(ref) || Object.values(state.ids).includes(ref);
const save = () => writeFileSync(statePath, JSON.stringify(state, null, 2));
appendFileSync(process.env.FAKE_DOCKER_LOG, `${JSON.stringify(args)}\n`);
const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const paths = JSON.parse(process.env.FAKE_DOCKER_PATHS ?? '{}');
const toHost = (p) => { for (const [c, h] of Object.entries(paths)) if (p === c || p.startsWith(`${c}/`)) return h + p.slice(c.length); return p; };
const fail = (msg) => { process.stderr.write(`fake docker: ${msg}\n`); process.exit(1); };

const [cmd, ...rest] = args;
if (cmd === 'inspect') {
  const fmt = rest[0] === '-f' ? rest[1] : null;
  const c = state.containers[rest[fmt ? 2 : 0]];
  if (!c) process.exit(1);
  if (fmt === '{{.State.Running}}') console.log(c.running ? 'true' : 'false');
  else if (fmt === '{{.Config.Image}}') console.log(c.image);
  else if (fmt === '{{.Image}}') console.log(c.imageId ?? idOf(c.image));
  process.exit(0);
}
if (cmd === 'image' && rest[0] === 'inspect') process.exit(state.images.includes(rest[1]) ? 0 : 1);
if (cmd === 'build') { const t = rest[rest.indexOf('-t') + 1]; state.images.push(t); state.ids[t] = `sha256:build${state.images.length}`; save(); console.log('sha256:fake'); process.exit(0); }
if (cmd === 'tag') { if (!known(rest[0])) fail(`no image ${rest[0]}`); state.images.push(rest[1]); state.ids[rest[1]] = idOf(rest[0]); save(); process.exit(0); }
if (cmd === 'rm') { delete state.containers[rest[rest.length - 1]]; save(); process.exit(0); }
if (cmd === 'stop') { state.containers[rest[rest.length - 1]].running = false; save(); process.exit(0); }
if (cmd === 'start') { state.containers[rest[0]].running = true; save(); process.exit(0); }
if (cmd === 'logs') process.exit(0);
if (cmd === 'run') {
  if (rest.includes('--rm')) {
    const vol = (flag) => rest.filter((_, i) => rest[i - 1] === '-v').map((v) => v.split(':')).find((v) => v[1] === flag);
    if (rest.includes('tar')) { const dest = vol('/backup')[0]; const name = rest[rest.indexOf('-czf') + 1].replace('/backup/', ''); writeFileSync(`${dest}/${name}`, 'fake archive'); process.exit(0); }
    if (rest.some((a) => a.endsWith('verify-backup.mjs'))) { console.log(JSON.stringify({ restorable: true, collections: { intel_events: { count: 0 } } }, null, 2)); process.exit(0); }
    fail(`unsupported run --rm ${rest.join(' ')}`);
  }
  const name = rest[rest.indexOf('--name') + 1];
  const env = {};
  rest.forEach((a, i) => { if (rest[i - 1] === '-e') { const k = a.slice(0, a.indexOf('=')); env[k] = a.slice(a.indexOf('=') + 1); } });
  const image = rest[rest.length - 1];
  if (!known(image)) fail(`no image ${image}`);
  state.containers[name] = { image, imageId: idOf(image), running: true, env, volumes: rest.filter((_, i) => rest[i - 1] === '-v'), ports: rest.filter((_, i) => rest[i - 1] === '-p'), envFile: rest[rest.indexOf('--env-file') + 1] };
  save();
  console.log('fakecontainerid');
  process.exit(0);
}
if (cmd === 'exec') {
  const c = state.containers[rest[0]];
  if (!c?.running) fail(`container ${rest[0]} is not running`);
  // As docker does: the --env-file, then -e flags, override nothing else of the host's environment.
  const fileEnv = {};
  if (c.envFile && existsSync(c.envFile)) for (const line of readFileSync(c.envFile, 'utf8').split('\n')) { const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim()); if (m) fileEnv[m[1]] = m[2]; }
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, ...JSON.parse(process.env.FAKE_DOCKER_EXEC_ENV ?? '{}'), ...fileEnv, ...c.env };
  const mountOf = (target) => c.volumes.map((v) => v.split(':')).find((v) => v[1] === target);
  if (env.BOUNDRY_INTEL_KNOWLEDGE_SOURCES && !rest.some((a) => a.endsWith('scripts/knowledge.mjs'))) {
    // Any other command reads the sources file as the container sees it: container paths unchanged.
    env.BOUNDRY_INTEL_KNOWLEDGE_SOURCES = mountOf(env.BOUNDRY_INTEL_KNOWLEDGE_SOURCES)[0];
  } else if (env.BOUNDRY_INTEL_KNOWLEDGE_SOURCES) {
    // The knowledge CLI opens the mirrors: rewrite the container dirs to the host dirs they are mounted from.
    const sources = JSON.parse(readFileSync(mountOf(env.BOUNDRY_INTEL_KNOWLEDGE_SOURCES)[0], 'utf8'));
    for (const r of sources.repositories) r.dir = toHost(r.dir);
    const rewritten = `${process.env.FAKE_DOCKER_STATE}.sources.json`;
    writeFileSync(rewritten, JSON.stringify(sources));
    env.BOUNDRY_INTEL_KNOWLEDGE_SOURCES = rewritten;
  }
  const r = spawnSync(rest[1], rest.slice(2), { cwd: repoRoot, env, stdio: 'inherit' });
  process.exit(r.status ?? 1);
}
fail(`unsupported: ${args.join(' ')}`);
