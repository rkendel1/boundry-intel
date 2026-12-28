/**
 * Registry ingestion: how an authenticated publisher (a collector such as stack-intel) submits evidence about its own
 * subject, and how the registry reconciles it with what it already holds.
 *
 * **It owns no validation, no storage rule and no authority.** The document is checked by `validateDocument` and written
 * by `RegistryStore.assert` / `revise` (create once, revise under compare-and-set with the superseded version kept);
 * authority is `PublisherDirectory.authenticate` plus `authorizes` (scope and subject binding). This module decides only
 * what a repeated observation means:
 *
 * | The registry holds                       | The submission                         | Outcome     | Record written |
 * |------------------------------------------|----------------------------------------|-------------|----------------|
 * | nothing under the id                     | valid                                  | `recorded`  | revision 1     |
 * | the same assertion (any `observedAt`)    | valid                                  | `unchanged` | none           |
 * | a different assertion, observed earlier  | valid                                  | `revised`   | revision n + 1 |
 * | a different assertion, observed later    | valid                                  | `stale`     | none           |
 *
 * "Assertion" is everything the document states except when it was observed (`assertionDigest`). So a daily scan of an
 * unchanged repository confirms the record without revising it, and a changed default branch or visibility is a
 * traceable revision with the old version in `registry_revisions`. The current record's `provenance.observedAt` is when
 * its content was first observed.
 *
 * **Every accepted submission is an observation**, appended to `registry_observations` and never rewritten: who
 * submitted it (the authenticated publisher, not the claimed asserter), when the source was read (`observedAt`), when
 * the collector ran (`collectedAt`), when this registry accepted it (`receivedAt`), the commit or run it was taken at,
 * and what it did to the record. Its id is derived from (registry id, publisher, observedAt, assertion), so resending a
 * submission after a lost response adds nothing: the publisher can retry blindly.
 *
 * **Classification never changes here.** A submission that would change a record's provenance kind (`reference` ↔
 * `observation`) is refused: reclassifying evidence is an operator act, not a side effect of a scan. A `registered-with`
 * relationship with status `verified` needs the `registration:verify` scope; `registry:assert` alone may state
 * `pending` and nothing stronger.
 */
import { field } from '@feltdb/core';
import { digestOf } from '@appport/protocol';

import { assertionDigest, subjectOf, validateDocument } from './contract.mjs';
import { authorizes } from './publishers.mjs';

export const OBSERVATION_COLLECTIONS = Object.freeze({ observations: 'registry_observations' });

const optional = (make) => make({ required: false, nullable: true });
const required = (make) => make({ required: true });

export const OBSERVATION_COLLECTION_SPEC = Object.freeze({
  [OBSERVATION_COLLECTIONS.observations]: {
    fields: {
      registryId: required(field.string),
      publisherId: required(field.string),
      assertedBy: required(field.string),
      assertion: required(field.string),
      outcome: required(field.string),
      revision: required(field.integer),
      observedAt: required(field.string),
      collectedAt: required(field.string),
      receivedAt: required(field.string),
      commit: optional(field.string),
      run: optional(field.string),
    },
    indexes: [
      { name: 'observations_by_registry_id', fields: ['registryId'] },
      { name: 'observations_by_publisher', fields: ['publisherId'] },
    ],
  },
});

export const OUTCOMES = Object.freeze(['recorded', 'revised', 'unchanged']);
const COMMIT = /^[0-9a-f]{7,64}$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const HTTPS_URL = /^https:\/\/[^\s\u0000-\u001f\u007f]{1,500}$/;
const PLAIN = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const issue = (code, pointer, message) => ({ code, pointer, message });

/** The submission envelope: the document plus what the collector knows about how it got it. Never echoes a value. */
export function checkSubmission(submission, { now = new Date(), maxSkewSeconds = 300 } = {}) {
  const issues = [];
  if (!PLAIN(submission)) return [issue('submission.type', '', 'must be an object { document, evidence }')];
  for (const key of Object.keys(submission)) if (!['document', 'evidence'].includes(key)) issues.push(issue('submission.field.unknown', `/${key}`, 'is not a member of a registry submission'));
  if (!PLAIN(submission.document)) issues.push(issue('submission.field.required', '/document', 'must be a boundry.registry/1 document'));
  const e = submission.evidence;
  if (!PLAIN(e)) return [...issues, issue('submission.field.required', '/evidence', 'must be an object { collectedAt, commit?, run? }')];
  for (const key of Object.keys(e)) if (!['collectedAt', 'commit', 'run'].includes(key)) issues.push(issue('submission.field.unknown', `/evidence/${key}`, 'is not a member of evidence'));
  if (typeof e.collectedAt !== 'string' || !TIMESTAMP.test(e.collectedAt) || Number.isNaN(Date.parse(e.collectedAt))) issues.push(issue('submission.timestamp.invalid', '/evidence/collectedAt', 'must be an RFC 3339 date-time with a time zone'));
  else if (Date.parse(e.collectedAt) - now.getTime() > maxSkewSeconds * 1000) issues.push(issue('submission.collected-at.future', '/evidence/collectedAt', `is more than ${maxSkewSeconds}s in the future`));
  if (e.commit !== undefined && (typeof e.commit !== 'string' || !COMMIT.test(e.commit))) issues.push(issue('submission.commit.invalid', '/evidence/commit', 'must be a hexadecimal commit id'));
  if (e.run !== undefined && (typeof e.run !== 'string' || !HTTPS_URL.test(e.run))) issues.push(issue('submission.run.invalid', '/evidence/run', 'must be an https URL of the collector run'));
  return issues;
}

const observationKey = (registryId, publisherId, observedAt, assertion) => `obs_${digestOf([registryId, publisherId, observedAt, assertion]).slice('sha256:'.length, 'sha256:'.length + 32)}`;

/** An observation as readers see it. */
const observationView = (r) => ({
  registryId: r.registryId,
  publisherId: r.publisherId,
  assertedBy: r.assertedBy,
  assertion: r.assertion,
  outcome: r.outcome,
  revision: r.revision,
  observedAt: r.observedAt,
  collectedAt: r.collectedAt,
  receivedAt: r.receivedAt,
  commit: r.commit ?? null,
  run: r.run ?? null,
});

export class RegistryIngestor {
  #db;
  #store;
  #now;

  /**
   * @param {import('@feltdb/core').StateFirstDB} db the Boundry Intel FeltDB application
   * @param {import('./store.mjs').RegistryStore} store
   * @param {{ now?: () => Date }} [options]
   */
  constructor(db, store, options = {}) {
    this.#db = db;
    this.#store = store;
    this.#now = options.now ?? (() => new Date());
  }

  /**
   * Submits one document for an authenticated publisher (`PublisherDirectory.authenticate`'s view, or null). Never
   * throws for a refusal: it answers `{ status, ... }` with `rejected`, `forbidden` or `stale`. A storage failure throws,
   * and nothing was acknowledged, so the publisher resends.
   */
  async submit(publisher, submission) {
    if (!publisher) return { status: 'forbidden', issues: [issue('publisher.unauthenticated', '', 'a publisher key is required')] };
    const now = this.#now();
    const shape = checkSubmission(submission, { now });
    if (shape.length) return { status: 'rejected', issues: shape };
    const checked = validateDocument(submission.document, { now });
    if (!checked.ok) return { status: 'rejected', issues: checked.issues };
    const document = checked.value;

    const subject = subjectOf(document);
    const scope = document.kind === 'relationship' && document.type === 'registered-with' && document.attributes?.status === 'verified' ? 'registration:verify' : 'registry:assert';
    const allowed = authorizes(publisher, { scope, subject });
    if (!allowed.ok) return { status: 'forbidden', id: document.id, issues: [issue(allowed.reason, allowed.reason === 'publisher.subject' ? '/document' : '', allowed.reason === 'publisher.subject' ? 'a publisher may only submit documents about its own subject' : `this publisher lacks the ${scope} scope`)] };

    const assertion = assertionDigest(document);
    const current = await this.#store.get(document.id);
    let outcome;
    // Not every id is derived from its subject (a ledger's are not), so the record's own subject is checked too.
    if (current && subjectOf(current.document) !== subject) {
      return { status: 'forbidden', id: document.id, issues: [issue('publisher.subject', '/document', 'this record belongs to another subject')] };
    }
    if (!current) {
      outcome = await this.#store.assert(document);
    } else if (assertionDigest(current.document) === assertion) {
      outcome = { status: 'unchanged', id: document.id, digest: current.digest, revision: current.revision };
    } else if (current.document.hostId !== undefined && document.hostId !== undefined && current.document.hostId !== document.hostId) {
      // The name was reused: GitHub's id says this is another repository, so it must not take over this one's history.
      return { status: 'rejected', id: document.id, issues: [issue('registry.identity.changed', '/document/hostId', 'the record under this id is a different repository at its host')], current };
    } else if (current.document.provenance.kind !== document.provenance.kind) {
      return { status: 'rejected', id: document.id, issues: [issue('registry.provenance.reclassified', '/document/provenance/kind', `the record is a ${current.document.provenance.kind}; changing its classification is an operator act`)], current };
    } else if (Date.parse(document.provenance.observedAt) <= Date.parse(current.document.provenance.observedAt)) {
      return { status: 'stale', id: document.id, issues: [issue('registry.observation.stale', '/document/provenance/observedAt', 'the record holds a different assertion observed at or after this one')], current };
    } else {
      outcome = await this.#store.revise(document, { expectedDigest: current.digest });
    }
    if (!['recorded', 'revised', 'unchanged'].includes(outcome.status)) return outcome;

    const observation = {
      registryId: document.id,
      publisherId: publisher.publisherId,
      assertedBy: `${document.provenance.assertedBy.type}:${document.provenance.assertedBy.id}`,
      assertion,
      outcome: outcome.status,
      revision: outcome.revision,
      observedAt: document.provenance.observedAt,
      collectedAt: submission.evidence.collectedAt,
      receivedAt: now.toISOString(),
      commit: submission.evidence.commit ?? null,
      run: submission.evidence.run ?? null,
    };
    const key = observationKey(document.id, publisher.publisherId, observation.observedAt, assertion);
    const existing = await this.#db.collection(OBSERVATION_COLLECTIONS.observations).get(key);
    // A resend of a submission already accepted: the original answer, nothing new written.
    if (existing) return { status: existing.outcome, id: document.id, digest: outcome.digest, revision: existing.revision, observation: observationView(existing), duplicate: true };
    await this.#db.transaction({ operations: [{ collection: OBSERVATION_COLLECTIONS.observations, id: key, requireAbsent: true, value: { id: key, ...observation } }] });
    return { ...outcome, observation: observationView(observation) };
  }

  /** Observations of one registry id, newest observation first. Bounded. */
  async observations(registryId, { limit = 100 } = {}) {
    const found = [];
    let cursor;
    while (found.length < 10_000) {
      const page = await this.#db.query({ collection: OBSERVATION_COLLECTIONS.observations, where: [{ field: 'registryId', eq: registryId }], limit: 1000, ...(cursor ? { cursor } : {}) });
      found.push(...page.records.filter((r) => r.registryId === registryId));
      if (page.exhausted || !page.nextCursor || page.records.length === 0) break;
      cursor = page.nextCursor;
    }
    return found
      .sort((a, b) => (a.observedAt < b.observedAt ? 1 : a.observedAt > b.observedAt ? -1 : a.receivedAt < b.receivedAt ? 1 : -1))
      .slice(0, limit)
      .map(observationView);
  }
}

