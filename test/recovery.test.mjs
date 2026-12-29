/** Recovery evidence: what a document may state, and that no stage is read as more than it is. */
import assert from 'node:assert/strict';
import test from 'node:test';

import { registryIdOf, subjectOf, validateDocument } from '../src/contract.mjs';
import { OperationsView } from '../src/operations.mjs';
import { RegistryIngestor } from '../src/ingestion.mjs';
import { docs, harness, observation } from './support.mjs';

const T = '2026-12-28T07:00:00Z';
const stage = (name, over = {}) => ({ schema: 'boundry.registry/1', kind: 'recovery', host: 'host:host-1', name, outcome: 'succeeded', performedAt: '2026-12-28T06:30:00Z', provenance: observation({ source: { system: 'host' }, observedAt: T }), ...over });
const later = { provenance: observation({ source: { system: 'host' }, observedAt: '2026-12-28T07:00:01Z' }) };

test('a recovery document belongs to its host, and is closed', () => {
  const good = stage('local-backup', { items: 21, failed: [] });
  assert.deepEqual(validateDocument(good, { now: new Date(T) }).issues ?? [], []);
  assert.equal(registryIdOf(good), 'recovery:host-1/local-backup');
  assert.equal(subjectOf(good), 'host:host-1');
  for (const bad of [stage('verified'), stage('local-backup', { outcome: 'recoverable' }), stage('local-backup', { password: 'x' })]) {
    assert.equal(validateDocument(bad, { now: new Date(T) }).ok, false);
  }
});

test('a backup alone, an old one, a failed copy and an unverified drill are each said', async () => {
  const now = () => new Date(T);
  const h = await harness({ now });
  try {
    const registry = new RegistryIngestor(h.db, h.store, { now });
    const { key } = await h.publishers.issue({ subject: 'host:host-1', name: 'host', scopes: ['registry:assert'], createdBy: 'operator:test' });
    const send = async (document) => {
      const answer = await registry.submit(await h.publishers.authenticate(key), { document, evidence: { collectedAt: T } });
      assert.ok(['recorded', 'revised', 'unchanged'].includes(answer.status), JSON.stringify(answer));
    };
    const operations = new OperationsView({ db: h.db, publishers: h.publishers, now, ttlMs: 0 });
    const attention = async () => Object.fromEntries((await operations.overview()).recovery.map((r) => [r.stage, r.attention]));
    await send(docs.host({ provenance: observation({ source: { system: 'host' }, observedAt: T }) }));
    await send(stage('local-backup', { performedAt: '2026-12-27T00:00:00Z' }));
    assert.deepEqual(await attention(), { 'local-backup': ['recovery-late', 'no-off-host-copy'] });
    // What the front page asks to be acted on names the records; gaps in evidence are not actions.
    const { actions } = await operations.overview();
    assert.deepEqual(actions.map((x) => x.code).sort(), ['no-off-host-copy', 'recovery-late']);
    assert.ok(actions.every((x) => x.records.length === 1 && x.records[0].id === 'recovery:host-1/local-backup'));
    await send(stage('local-backup', later));
    await send(stage('off-host-copy', { outcome: 'failed' }));
    await send(stage('restore-drill', { copy: 'local', verified: 3, booted: 7, files: 8 }));
    assert.deepEqual(await attention(), { 'local-backup': [], 'off-host-copy': ['recovery-failed'], 'restore-drill': ['restore-unproven'] });
  } finally {
    await h.close();
  }
});
