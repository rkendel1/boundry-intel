/**
 * Collection runs: a publisher says that it tried to collect, and how that went. Observations show only what arrived, so
 * without this a failing collector and one with nothing new look the same.
 *
 * A report is a publisher's own account of its own run. It changes no record and proves nothing about the system
 * collected. It is idempotent per publisher and `collectedAt`, and carries counts and short reasons, never documents.
 * Anything that looks like a credential in a reason is removed before it is stored.
 */
import { createHash } from 'node:crypto';

import { field } from '@feltdb/core';

export const RUN_COLLECTIONS = Object.freeze({ runs: 'registry_collections' });

const required = (make) => make({ required: true });

export const RUN_COLLECTION_SPEC = Object.freeze({
  [RUN_COLLECTIONS.runs]: {
    fields: {
      publisherId: required(field.string),
      collectedAt: required(field.string),
      receivedAt: required(field.string),
      ok: required(field.boolean),
      accepted: required(field.integer),
      failed: required(field.integer),
      incomplete: required(field.string), // JSON array of strings
      run: field.string({ required: false, nullable: true }),
    },
    indexes: [{ name: 'collections_by_publisher', fields: ['publisherId'] }],
  },
});

const MAX_INCOMPLETE = 50;
const MAX_REASON = 300;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const HTTPS_URL = /^https:\/\/[^\s\u0000-\u001f\u007f]{1,500}$/;
const SECRETS = /bik_[\w-]+|gh[opsur]_\w+|github_pat_\w+|Bearer\s+\S+|(?<=:\/\/)[^/\s:@]+:[^/\s@]+(?=@)/gi;
const count = (v) => Number.isInteger(v) && v >= 0 && v <= 1_000_000;

export function checkRun(body, { now = new Date(), maxSkewSeconds = 300 } = {}) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return ['the body must be an object'];
  const issues = Object.keys(body).filter((k) => !['collectedAt', 'ok', 'accepted', 'failed', 'incomplete', 'run'].includes(k)).map((k) => `${k} is not a member of a collection report`);
  if (typeof body.collectedAt !== 'string' || !TIMESTAMP.test(body.collectedAt) || Number.isNaN(Date.parse(body.collectedAt))) issues.push('collectedAt must be an RFC 3339 date-time with a time zone');
  else if (Date.parse(body.collectedAt) - now.getTime() > maxSkewSeconds * 1000) issues.push('collectedAt is in the future');
  if (typeof body.ok !== 'boolean') issues.push('ok must be true or false');
  if (!count(body.accepted) || !count(body.failed)) issues.push('accepted and failed must be non-negative integers');
  if (!Array.isArray(body.incomplete) || body.incomplete.some((x) => typeof x !== 'string')) issues.push('incomplete must be a list of strings');
  if (body.run !== undefined && (typeof body.run !== 'string' || !HTTPS_URL.test(body.run))) issues.push('run must be an https URL');
  return issues;
}

export class CollectionRuns {
  #db;
  #now;

  constructor(db, { now = () => new Date() } = {}) {
    this.#db = db;
    this.#now = now;
  }

  /** Stores a checked report. A resend of the same run is `unchanged`. */
  async record(publisherId, body) {
    const id = `col_${createHash('sha256').update(JSON.stringify([publisherId, body.collectedAt])).digest('hex').slice(0, 32)}`;
    const found = await this.#db.query({ collection: RUN_COLLECTIONS.runs, where: [{ field: 'publisherId', eq: publisherId }, { field: 'collectedAt', eq: body.collectedAt }], limit: 1 });
    if (found.records.length) return { status: 'unchanged' };
    const reasons = body.incomplete.slice(0, MAX_INCOMPLETE).map((x) => x.replace(SECRETS, '[redacted]').slice(0, MAX_REASON));
    if (body.incomplete.length > MAX_INCOMPLETE) reasons.push(`and ${body.incomplete.length - MAX_INCOMPLETE} more`);
    const value = {
      id,
      publisherId,
      collectedAt: body.collectedAt,
      receivedAt: this.#now().toISOString(),
      ok: body.ok,
      accepted: body.accepted,
      failed: body.failed,
      incomplete: JSON.stringify(reasons),
      run: body.run ?? null,
    };
    await this.#db.transaction({ operations: [{ collection: RUN_COLLECTIONS.runs, id, requireAbsent: true, value }] });
    return { status: 'recorded' };
  }
}
