import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { applyThrough, settingsFrom } from '../src/settings.mjs';

const fake = () => {
  const refs = {
    'ref://prod/vars/portal': { kind: 'value', revision: 1, value: { PORT: 'ref://prod/portal/port', TOKEN: 'ref://prod/portal/token', DB: 'ref://prod/portal/db', OTHER: 'ref://prod/vars/portal' } },
    'ref://prod/portal/port': { kind: 'value', revision: 2, value: '8080' },
    'ref://prod/portal/token': { kind: 'secret', revision: 1, value: 'synthetic-secret' },
    'ref://prod/portal/db': { kind: 'value', revision: 1, value: 'postgres://u:synthetic@db/x' },
  };
  const puts = [];
  const missing = () => Object.assign(new Error('no'), { code: 'NOT_FOUND' });
  return {
    puts,
    list: async (prefix) => ({ refs: Object.keys(refs).filter((r) => r.startsWith(prefix)).map((ref) => ({ ref })) }),
    resolve: async (ref) => { if (!refs[ref]) throw missing(); return { kind: refs[ref].kind, revision: refs[ref].revision }; },
    get: async (ref) => { if (!refs[ref]) throw missing(); assert.notEqual(refs[ref].kind, 'secret'); return refs[ref].value; },
    put: async (input) => { if (input.expectedRevision !== (refs[input.ref]?.revision ?? 0)) throw Object.assign(new Error(`echo ${input.secret}`), { code: 'CONFLICT' }); puts.push(input); refs[input.ref] = { kind: input.kind ?? refs[input.ref].kind, revision: input.expectedRevision + 1, value: input.secret ?? input.binding.value }; return { revision: input.expectedRevision + 1 }; },
  };
};

test('settings show values, never a secret or a password in a URL, and never another list', async () => {
  const settings = settingsFrom(fake());
  assert.deepEqual(await settings.services(), { services: ['portal'] });
  const { variables } = await settings.variables('portal');
  assert.deepEqual(variables.map((v) => [v.name, v.value]), [['DB', undefined], ['PORT', '8080'], ['TOKEN', undefined]]);
  assert.ok(!JSON.stringify(variables).includes('synthetic'));
});

test('a change replaces one listed variable at the revision seen, and a refusal repeats nothing sent', async () => {
  const client = fake();
  const settings = settingsFrom(client);
  await settings.change({ service: 'portal', name: 'TOKEN', value: 'new-synthetic', revision: 1, by: 'tester' });
  assert.deepEqual(client.puts, [{ ref: 'ref://prod/portal/token', expectedRevision: 1, reason: 'registry: tester', secret: 'new-synthetic' }]);
  const refused = async (input, status) => assert.rejects(settings.change({ service: 'portal', by: 'tester', revision: 1, ...input }), (e) => e.status === status && !e.message.includes('synthetic'));
  await refused({ name: 'TOKEN', value: 'new-synthetic', revision: 9 }, 409);
  await refused({ name: 'OTHER', value: 'x' }, 404);
  await refused({ name: 'PORT', value: 'two\nlines' }, 400);
  await refused({ service: '../x', name: 'PORT', value: 'x' }, 404);
  assert.equal(client.puts.length, 1);
});

test('applying only leaves a request, and only for a service the host turned on', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apply-'));
  mkdirSync(join(dir, 'requests'));
  mkdirSync(join(dir, 'results'));
  writeFileSync(join(dir, 'results', 'enabled.json'), '["portal"]');
  const settings = settingsFrom(fake(), applyThrough(dir));
  assert.equal((await settings.apply({ service: 'portal', by: 'tester' })).state, 'waiting');
  assert.deepEqual(readdirSync(join(dir, 'requests')), ['portal.json']);
  assert.equal((await settings.variables('portal')).apply.state, 'waiting');
  await assert.rejects(settings.apply({ service: 'vars', by: 'tester' }), (e) => e.status === 404);
  assert.deepEqual(applyThrough(dir).status('intent'), { available: false });
});

test('variables are added and deleted in the service’s list, and names that could run code are refused', async () => {
  const client = fake();
  const settings = settingsFrom(client);
  const names = async () => (await settings.variables('portal')).variables.map((v) => v.name);
  await settings.add({ service: 'portal', name: 'NEW_TOKEN', value: 'synthetic-new', secret: true, by: 't' });
  assert.deepEqual(await names(), ['DB', 'NEW_TOKEN', 'PORT', 'TOKEN']);
  await settings.remove({ service: 'portal', name: 'NEW_TOKEN', by: 't' });
  assert.deepEqual(await names(), ['DB', 'PORT', 'TOKEN']);
  await settings.add({ service: 'portal', name: 'NEW_TOKEN', value: 'synthetic-again', secret: true, by: 't' });
  assert.ok((await names()).includes('NEW_TOKEN'));
  for (const name of ['NODE_OPTIONS', 'LD_PRELOAD', 'PATH', 'RESOLVER_API_KEY', 'HTTPS_PROXY', 'APP_IMAGE', 'lower']) {
    await assert.rejects(settings.add({ service: 'portal', name, value: 'x', by: 't' }), (e) => e.status === 400, name);
  }
  await assert.rejects(settings.add({ service: 'portal', name: 'PORT', value: 'x', by: 't' }), (e) => e.status === 409);
});
