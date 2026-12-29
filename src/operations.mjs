/**
 * The operations read model: what the registry already holds, arranged so an operator can search it, follow it and see
 * what is missing. It stores nothing and asserts nothing. Every value is read from records, observations and publishers;
 * everything derived from them is listed here.
 *
 * - **Evidence class.** A record is `observed` (provenance `observation`) or `declared` (provenance `reference`: what an
 *   authority states). Nothing in `boundry.registry/1` records a functional verification, so nothing is `verified`.
 * - **Currency.** A *source* is one publisher. `not-seen`: its latest collection did not include this record.
 *   `overdue`: the source itself has not collected within its expected interval, so nothing it said is known to be
 *   current. Both use the collector's `collectedAt`, not when this registry received it.
 * - **Links** are never invented. `stated`: a field of one record names the other. `matched`: two records carry the same
 *   value (image digest or reference, full or 12+ character commit, published port), and the rule is given. There are no dependency
 *   links: no record states one.
 */
import { RUN_COLLECTIONS } from './collections.mjs';
import { OBSERVATION_COLLECTIONS } from './ingestion.mjs';
import { COLLECTIONS } from './store.mjs';

const CERT_WARNING_DAYS = 30;
const finding = (category, label, why) => Object.freeze({ category, label, why });
/** `failure` and `drift` are established; `investigate` may be nothing; `evidence` is a gap; `stale` is old news. */
export const FINDINGS = Object.freeze({
  'unhealthy': finding('failure', 'Container reports unhealthy', 'Its own health check is failing while it runs.'),
  'route-down': finding('failure', 'Router reports the route down or degraded', 'Requests to this route may be failing.'),
  'unit-failed': finding('failure', 'Service failed', 'The service manager gave up on it.'),
  'certificate-expired': finding('failure', 'Certificate expired', 'Clients will refuse the connection.'),
  'image-drift': finding('drift', 'Running image differs from the last committed deployment', 'The ledger says something else should be running.'),
  'target-unhealthy': finding('investigate', 'Route check passes but its container is unhealthy', 'Two checks disagree; the route can be reachable while the application is not working.'),
  'not-running': finding('investigate', 'Container not running', 'Whether it is meant to be stopped is not recorded.'),
  'ci-failing': finding('investigate', 'Latest CI run failed', 'A build or release path is broken; running systems are not necessarily affected.'),
  'certificate-expiring': finding('investigate', `Certificate expires within ${CERT_WARNING_DAYS} days`, 'Renewal should have happened.'),
  'port-check-only': finding('evidence', 'Route checked only by an open port', 'Nothing says the application behind it works.'),
  'datastore-not-ready': finding('failure', 'Database is not ready', 'Everything that stores data in it is affected.'),
  'audit-log-large': finding('investigate', 'Audit log is over 1 GB', 'Something may be calling the database far more than it should; the log and every backup grow with it.'),
  'recovery-failed': finding('failure', 'Backup, off-host copy or restore drill failed', 'The last attempt did not succeed, so what can be recovered is older than it should be, or unproven.'),
  'recovery-late': finding('investigate', 'Backup or restore evidence is old', 'Data written since would be lost, and an old drill says nothing about current data.'),
  'no-off-host-copy': finding('investigate', 'No off-host copy on record', 'A backup on the same machine does not survive losing the machine.'),
  'restore-unproven': finding('evidence', 'Restored but not functionally verified', 'A service that starts has not been shown to do its work.'),
  'commit-unknown': finding('evidence', 'Image states no commit', 'What source produced it cannot be told.'),
  'identity-by-name': finding('evidence', 'Running build matched by name only', 'A tag can be moved; this does not prove what is running.'),
  'build-missing': finding('evidence', 'No build record for this release', 'The deployment cannot be traced to an artifact.'),
  'not-seen': finding('stale', 'Not in its source’s latest collection', 'It may be gone; the values shown are old.'),
  'overdue': finding('stale', 'Its source has not collected recently', 'The values shown may no longer be true.'),
});

/** How old each stage may be when it is looked at: the backup and its copy are hourly, the drill weekly. */
export const RECOVERY_MAX_HOURS = Object.freeze({ 'local-backup': 3, 'off-host-copy': 36, 'restore-drill': 192 });
/** How long a source may be silent before its records are not known to be current: the deployed schedules plus slack. */
export const EXPECTED_HOURS = Object.freeze({ host: 8, edge: 8, feltdb: 8, appboundry: 8, resolver: 8, 'boundry-ci': 8, github: 30 });
/** Systems whose facts the registry is meant to hold. One with no record is a gap, not an empty answer. */
export const EXPECTED_SYSTEMS = Object.freeze([
  ['github', 'Repositories, releases, CI results'],
  ['boundry-ci', 'Builds and deployments'],
  ['edge', 'Routes and certificates'],
  ['host', 'Containers, services, hosts'],
  ['resolver', 'Configuration references, grants, declared consumers'],
  ['appboundry', 'Hosted applications and their configuration'],
  ['feltdb', 'Storage, backup and restore evidence'],
]);

const PAGE = 1000;
const lower = (v) => String(v ?? '').toLowerCase();
const sameCommit = (a, b) => Boolean(a && b) && a.length >= 12 && b.length >= 12 && (a.startsWith(b) || b.startsWith(a));
const short = (sha) => sha?.slice(0, 12) ?? null;

export class OperationsView {
  #db;
  #publishers;
  #now;
  // Observations grow with every run, so only the latest per record and source is held, plus each commit seen.
  // They are never rewritten, so reading those received since the last look is enough.
  #latest = new Map();
  #commits = new Map();
  #cursorAt = null;
  #built = null;
  #builtAt = 0;
  #ttlMs;

  constructor({ db, publishers, now = () => new Date(), ttlMs = 5000 }) {
    this.#db = db;
    this.#publishers = publishers;
    this.#now = now;
    this.#ttlMs = ttlMs;
  }

  async #all(collection, where = [], orderBy) {
    const found = [];
    let cursor;
    for (;;) {
      const page = await this.#db.query({ collection, where, ...(orderBy ? { orderBy } : {}), limit: PAGE, ...(cursor ? { cursor } : {}) });
      found.push(...page.records);
      if (page.exhausted || !page.nextCursor || page.records.length === 0) return found;
      cursor = page.nextCursor;
    }
  }

  async #refreshObservations() {
    const where = this.#cursorAt ? [{ field: 'receivedAt', gte: this.#cursorAt }] : [];
    for (const row of await this.#all(OBSERVATION_COLLECTIONS.observations, where)) {
      const key = `${row.registryId}|${row.publisherId}`;
      const held = this.#latest.get(key);
      if (!held || row.collectedAt > held.collectedAt || (row.collectedAt === held.collectedAt && row.receivedAt > held.receivedAt)) this.#latest.set(key, row);
      if (row.commit) this.#commits.set(`${row.registryId}|${row.commit}`, [row.commit, row.registryId]);
      if (!this.#cursorAt || row.receivedAt > this.#cursorAt) this.#cursorAt = row.receivedAt;
    }
  }

  async #model() {
    if (this.#built && this.#now().getTime() - this.#builtAt < this.#ttlMs) return this.#built;
    await this.#refreshObservations();
    const [rows, publisherList] = await Promise.all([this.#all(COLLECTIONS.records), this.#publishers.list()]);
    this.#built = build(rows, [...this.#latest.values()], [...this.#commits.values()], publisherList, this.#now());
    for (const source of this.#built.sources) {
      const [last] = (await this.#db.query({ collection: RUN_COLLECTIONS.runs, where: [{ field: 'publisherId', eq: source.publisherId }], orderBy: [{ field: 'collectedAt', direction: 'desc' }], limit: 1 })).records;
      source.lastRun = last ? runView(last) : null;
      const [failed] = (await this.#db.query({ collection: RUN_COLLECTIONS.runs, where: [{ field: 'publisherId', eq: source.publisherId }, { field: 'ok', eq: false }], orderBy: [{ field: 'collectedAt', direction: 'desc' }], limit: 1 })).records;
      source.lastFailedAt = failed?.collectedAt ?? null;
    }
    this.#builtAt = this.#now().getTime();
    return this.#built;
  }

  async overview() {
    const m = await this.#model();
    const count = (list, key) => list.reduce((acc, v) => ({ ...acc, [key(v)]: (acc[key(v)] ?? 0) + 1 }), {});
    const containers = m.items.filter((i) => i.kind === 'runtime' && i.facts.type === 'container');
    const attention = m.items.flatMap((i) => i.attention.map((a) => ({ ...a, id: i.id, kind: i.kind, title: i.title })));
    return {
      at: this.#now().toISOString(),
      records: m.items.length,
      byKind: count(m.items, (i) => i.kind),
      byEvidence: { observed: 0, declared: 0, verified: 0, ...count(m.items, (i) => i.evidence) },
      byCurrency: { current: 0, 'not-seen': 0, overdue: 0, ...count(m.items, (i) => i.currency) },
      running: { containers: containers.filter((c) => c.facts.state === 'running').length, containersSeen: containers.length, services: m.items.filter((i) => i.facts.type === 'unit' && i.facts.state === 'active').length },
      // What an operator may have to act on, with the records concerned. Gaps in evidence and old records are not actions.
      actions: Object.entries(FINDINGS).filter(([, f]) => ['failure', 'drift', 'investigate'].includes(f.category))
        .map(([code, f]) => ({ code, category: f.category, label: f.label, why: f.why, records: attention.filter((a) => a.code === code).map((a) => ({ id: a.id, title: a.title, observed: a.observed })) }))
        .filter((a) => a.records.length),
      status: {
        containers: count(containers.filter((c) => c.currency !== 'not-seen'), (c) => (c.facts.state !== 'running' ? 'stopped' : c.facts.health === 'unhealthy' ? 'unhealthy' : 'running')),
        routes: count(m.items.filter((i) => i.kind === 'route' && i.facts.enabled && i.currency !== 'not-seen'), (i) => (['down', 'degraded'].includes(i.facts.health) ? 'down' : i.facts.checks.some((c) => c !== 'tcp') && i.facts.health === 'healthy' ? 'healthy' : 'portOnly')),
        ci: count(m.items.filter((i) => i.kind === 'workflow' && i.currency !== 'not-seen'), (i) => (i.facts.conclusion === 'success' ? 'passing' : i.facts.conclusion === 'failure' ? 'failing' : 'other')),
      },
      recoveryMaxHours: RECOVERY_MAX_HOURS,
      datastores: m.items.filter((i) => i.kind === 'datastore' && i.currency !== 'not-seen').map((i) => ({ id: i.id, ...i.facts })),
      stores: m.items.filter((i) => i.kind === 'config-store' && i.currency !== 'not-seen').map((i) => ({ id: i.id, ...i.facts })),
      apps: m.items.filter((i) => i.kind === 'hosted-app' && i.currency !== 'not-seen').map((i) => ({ id: i.id, ...i.facts })),
      exceptions: Object.entries(count(attention, (a) => a.code)).map(([code, n]) => ({ code, count: n, label: FINDINGS[code].label, category: FINDINGS[code].category })).sort((a, b) => b.count - a.count),
      // Nothing performs a functional operation yet, so nothing can be listed as verified healthy.
      functionallyVerified: 0,
      outcomes: count(m.items.filter((i) => i.kind === 'deployment'), (i) => i.facts.outcome),
      revised: m.items.filter((i) => i.revision > 1).length,
      sources: m.sources,
      recovery: m.items.filter((i) => i.kind === 'recovery').map((i) => ({ id: i.id, host: i.host, currency: i.currency, lastObservedAt: i.lastObservedAt, ...i.facts, attention: i.attention.map((a) => a.code) })),
      missingSystems: EXPECTED_SYSTEMS.filter(([system]) => !m.items.some((i) => i.sourceSystem === system)).map(([system, holds]) => ({ system, holds })),
    };
  }

  /** One page of records, filtered on the server. `q` searches every field of the document, the id and the source. */
  async records({ kind, source, evidence, currency, host, attention, outcome, q, sort = 'id', offset = 0, limit = 50 } = {}) {
    const m = await this.#model();
    const kinds = kind ? String(kind).split(',') : null;
    const terms = lower(q).split(/\s+/).filter(Boolean);
    let found = m.items.filter((i) => (!kinds || kinds.includes(i.kind))
      && (!source || i.sources.includes(source))
      && (!evidence || i.evidence === evidence)
      && (!currency || i.currency === currency)
      && (!host || i.host === host)
      && (!outcome || i.facts.outcome === outcome)
      && (!attention || i.attention.some((a) => attention === 'any' || a.code === attention))
      && terms.every((t) => m.text.get(i.id).includes(t)));
    const by = { id: (i) => i.id, title: (i) => lower(i.title), observed: (i) => i.lastObservedAt ?? '', started: (i) => i.facts.startedAt ?? '' }[sort.replace(/^-/, '')] ?? ((i) => i.id);
    found = found.sort((a, b) => (by(a) < by(b) ? -1 : by(a) > by(b) ? 1 : a.id < b.id ? -1 : 1));
    if (sort.startsWith('-')) found.reverse();
    const from = Math.max(0, Number(offset) || 0);
    const size = Math.min(500, Math.max(1, Number(limit) || 50));
    // Each row carries what it links to, so a list can be followed without a request per row.
    const records = found.slice(from, from + size).map((i) => ({ ...i, linked: (m.links.get(i.id) ?? []).map((l) => summaryLink(l, m.byId.get(l.to))) }));
    return { total: found.length, offset: from, limit: size, records };
  }

  /** One record with its document, history, observations, the records linked to it, and the links one step further. */
  async record(id) {
    const m = await this.#model();
    const item = m.byId.get(id);
    if (!item) return null;
    const row = m.rows.get(id);
    const revisions = await this.#all(COLLECTIONS.revisions, [{ field: 'registryId', eq: id }]);
    const linked = (of) => (m.links.get(of) ?? []).map((l) => ({ ...l, record: m.byId.get(l.to) }));
    const links = linked(id);
    const observed = (await this.#all(OBSERVATION_COLLECTIONS.observations, [{ field: 'registryId', eq: id }]))
      .sort((a, b) => (a.collectedAt < b.collectedAt ? 1 : a.collectedAt > b.collectedAt ? -1 : a.receivedAt < b.receivedAt ? 1 : -1));
    const source = (o) => ({ source: m.publisherName(o.publisherId), publisherId: o.publisherId, outcome: o.outcome, revision: o.revision, observedAt: o.observedAt, collectedAt: o.collectedAt, receivedAt: o.receivedAt, commit: o.commit ?? null, run: o.run ?? null });
    const direct = new Set([id, ...links.map((l) => l.to)]);
    // A second step, so a path such as route → runtime → build → repository is visible from either end.
    const further = [];
    for (const l of links) {
      if (l.record.kind === 'host' || l.record.kind === 'repository') continue; // hubs: everything is one step from them.
      for (const next of linked(l.to)) if (!direct.has(next.to) && next.record.kind !== 'host') { direct.add(next.to); further.push({ ...next, via: l.to }); }
    }
    return {
      summary: item,
      document: row.document,
      digest: row.digest,
      recordedAt: row.recordedAt,
      history: [...revisions.sort((a, b) => a.revision - b.revision).map((r) => ({ revision: r.revision, recordedAt: r.recordedAt, supersededAt: r.supersededAt, document: r.document })), { revision: row.revision, recordedAt: row.recordedAt, supersededAt: null, document: row.document }],
      observations: observed.slice(0, 50).map(source),
      observationCount: observed.length,
      links,
      further,
    };
  }

  /** Records whose content has been revised, newest revision first, with the fields that differ from the previous one. */
  async changes({ offset = 0, limit = 50 } = {}) {
    const m = await this.#model();
    const revised = m.items.filter((i) => i.revision > 1).sort((a, b) => (m.rows.get(a.id).recordedAt < m.rows.get(b.id).recordedAt ? 1 : -1));
    const from = Math.max(0, Number(offset) || 0);
    const page = revised.slice(from, from + Math.min(200, Math.max(1, Number(limit) || 50)));
    const changes = [];
    for (const item of page) {
      const [previous] = (await this.#all(COLLECTIONS.revisions, [{ field: 'registryId', eq: item.id }])).sort((a, b) => b.revision - a.revision);
      changes.push({ record: item, at: m.rows.get(item.id).recordedAt, fields: previous ? differences(previous.document, m.rows.get(item.id).document) : [] });
    }
    return { total: revised.length, offset: from, changes };
  }

  /** One entry per finding, the established ones first, each with what was expected, what was seen and since when. */
  async findings({ category, code, offset = 0, limit = 50 } = {}) {
    const m = await this.#model();
    const order = ['failure', 'drift', 'investigate', 'stale', 'evidence'];
    const all = m.items.flatMap((i) => i.attention
      .filter((a) => (!category || a.category === category) && (!code || a.code === code))
      .map((a) => ({ ...a, id: i.id, kind: i.kind, title: i.title, evidence: i.evidence, source: i.sourceSystem, firstObservedAt: i.observedAt, latestObservedAt: i.lastObservedAt, investigate: ['failure', 'drift', 'investigate'].includes(a.category) })))
      .sort((a, b) => order.indexOf(a.category) - order.indexOf(b.category) || a.code.localeCompare(b.code) || a.id.localeCompare(b.id));
    const from = Math.max(0, Number(offset) || 0);
    const size = Math.min(200, Math.max(1, Number(limit) || 50));
    return { total: all.length, offset: from, limit: size, findings: all.slice(from, from + size) };
  }

  /** The reports one source made of its runs, newest first. */
  async runs({ source, limit = 20 } = {}) {
    const found = await this.#all(RUN_COLLECTIONS.runs, [{ field: 'publisherId', eq: source ?? '' }]);
    return { runs: found.sort((a, b) => (a.collectedAt < b.collectedAt ? 1 : -1)).slice(0, Math.min(200, Math.max(1, Number(limit) || 20))).map(runView) };
  }

  async sources() {
    const m = await this.#model();
    return { sources: m.sources, expected: EXPECTED_SYSTEMS.map(([system, holds]) => ({ system, holds, records: m.items.filter((i) => i.sourceSystem === system).length })), expectedHours: EXPECTED_HOURS };
  }
}

const summaryLink = (l, to) => ({ id: l.to, kind: to.kind, title: to.title, relation: l.relation, direction: l.direction, basis: l.basis, health: to.facts.health ?? null, state: to.facts.state ?? null });

const runView = (r) => ({ collectedAt: r.collectedAt, receivedAt: r.receivedAt, ok: r.ok, accepted: r.accepted, failed: r.failed, incomplete: JSON.parse(r.incomplete), run: r.run ?? null });

/** Fields that differ between two versions of a document, ignoring when it was said. */
export function differences(before, after) {
  const strip = ({ provenance, ...rest }) => rest;
  const [a, b] = [strip(before), strip(after)];
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k])).map((k) => ({ field: k, before: a[k] ?? null, after: b[k] ?? null }));
}

/* ------------------------------------------------ the model ------------------------------------------------ */

function build(rows, observationRows, observedCommits, publisherList, now) {
  const publisherById = new Map(publisherList.map((p) => [p.publisherId, p]));
  const publisherName = (id) => (publisherById.has(id) ? `${publisherById.get(id).name} · ${publisherById.get(id).subject.replace(/^repository:github\.com\//, '')}` : id);
  const observations = new Map();
  for (const o of observationRows) {
    if (!observations.has(o.registryId)) observations.set(o.registryId, []);
    observations.get(o.registryId).push(o);
  }
  for (const list of observations.values()) list.sort((a, b) => (a.collectedAt < b.collectedAt ? 1 : a.collectedAt > b.collectedAt ? -1 : a.receivedAt < b.receivedAt ? 1 : -1));

  // A source is a publisher. Its latest collection is the newest `collectedAt` it sent anything with.
  const latest = new Map();
  const systems = new Map();
  const documentOf = new Map(rows.map((r) => [r.registryId, r.document]));
  for (const o of observationRows) {
    if (!latest.has(o.publisherId) || o.collectedAt > latest.get(o.publisherId)) latest.set(o.publisherId, o.collectedAt);
    const system = documentOf.get(o.registryId)?.provenance?.source?.system;
    if (system) systems.set(o.publisherId, (systems.get(o.publisherId) ?? new Set()).add(system));
  }
  const hoursFor = (publisherId) => Math.min(...[...(systems.get(publisherId) ?? [])].map((s) => EXPECTED_HOURS[s] ?? 24), 30);
  const overdue = (publisherId) => now.getTime() - Date.parse(latest.get(publisherId)) > hoursFor(publisherId) * 3_600_000;

  const items = rows.map((row) => {
    const d = row.document;
    const seen = observations.get(row.registryId) ?? [];
    const sources = [...new Set(seen.map((o) => o.publisherId))];
    // Current if any source saw it in that source's latest collection and that source is not overdue.
    const inLatest = sources.filter((p) => seen.some((o) => o.publisherId === p && o.collectedAt === latest.get(p)));
    const currency = !sources.length ? 'not-seen' : inLatest.some((p) => !overdue(p)) ? 'current' : inLatest.length ? 'overdue' : 'not-seen';
    return {
      id: row.registryId,
      kind: row.kind,
      revision: row.revision,
      title: titleOf(d),
      evidence: d.provenance.kind === 'observation' ? 'observed' : 'declared',
      sourceSystem: d.provenance.source.system,
      locator: d.provenance.source.locator ?? null,
      sources,
      observedAt: d.provenance.observedAt, // when this content was first observed
      lastObservedAt: seen.reduce((max, o) => (o.observedAt > max ? o.observedAt : max), d.provenance.observedAt),
      lastCollectedAt: seen[0]?.collectedAt ?? null,
      currency,
      host: d.host?.startsWith('host:') ? d.host.slice(5) : d.target?.host ?? (row.kind === 'host' ? d.name : null),
      facts: factsOf(d),
      attention: [],
    };
  });
  const byId = new Map(items.map((i) => [i.id, i]));
  const row = (id) => documentOf.get(id);

  const links = new Map(items.map((i) => [i.id, []]));
  const link = (from, to, relation, basis, rule) => {
    if (!byId.has(from) || !byId.has(to) || from === to || links.get(from).some((l) => l.to === to && l.relation === relation)) return;
    links.get(from).push({ to, relation, direction: 'out', basis, rule });
    links.get(to).push({ to: from, relation, direction: 'in', basis, rule });
  };
  const of = (kind) => rows.filter((r) => r.kind === kind).map((r) => ({ id: r.registryId, d: r.document }));
  const [builds, deployments, runtimes, routes, repositories] = ['build', 'deployment', 'runtime', 'route', 'repository'].map(of);
  for (const r of rows) {
    const d = r.document;
    if (d.repository) link(r.registryId, d.repository, 'of repository', 'stated', 'the record names the repository');
    if (d.host?.startsWith('host:')) link(r.registryId, d.host, 'on host', 'stated', 'the record names the host');
    if (r.kind === 'relationship') link(d.from, d.to, d.type, 'stated', 'a relationship record');
  }
  for (const { id, d } of deployments) {
    link(id, `host:${d.target.host}`, 'targets host', 'stated', 'the deployment names the host');
    link(id, `build:${d.ledger}/${d.releaseId}`, 'deployed build', 'stated', 'same ledger and release id');
    if (d.restoredReleaseId) link(id, `build:${d.ledger}/${d.restoredReleaseId}`, 'rolled back to', 'stated', 'the ledger names the restored release');
    if (d.previousReleaseId) link(id, `build:${d.ledger}/${d.previousReleaseId}`, 'replaced', 'stated', 'the ledger names the previous release');
  }
  // Commits a source has tied to a repository: builds, releases, CI runs and the observed default-branch head.
  const commits = [
    ...of('build').map((b) => [b.d.commit, b.d.repository]),
    ...of('release').map((x) => [x.d.commit, x.d.repository]),
    ...of('workflow').map((w) => [w.d.run?.commit, w.d.repository]),
    ...observedCommits.filter(([, id]) => byId.get(id)?.kind === 'repository'),
  ].filter(([c]) => c);
  for (const { id, d } of runtimes) {
    for (const b of builds) {
      for (const artifact of b.d.artifacts) {
        const field = d.configDigest === artifact.digest ? 'config digest' : d.imageId === artifact.digest ? 'image id' : null;
        if (field) link(id, b.id, 'runs build', 'matched', `exact artifact: the image’s ${field} equals the build’s ${artifact.name} artifact`);
      }
    }
    const exact = links.get(id).some((l) => l.relation === 'runs build');
    // By name only, and only if unambiguous. A tag can be moved, so this is a lead, not an identity.
    const named = builds.filter((b) => b.d.artifacts.some((a) => a.image === d.image) && (!d.commit || sameCommit(d.commit, b.d.commit)));
    if (!exact && d.image && named.length === 1) link(id, named[0].id, 'may run build', 'matched', 'name only: the image reference equals one of this build’s artifacts; the digests were not compared equal');
    const repos = new Set(commits.filter(([c]) => sameCommit(d.commit, c)).map(([, repo]) => repo));
    if (repos.size === 1) link(id, [...repos][0], 'built from', 'matched', `the image states commit ${short(d.commit)}, which a source ties to this repository`);
  }
  for (const route of routes) {
    for (const u of route.d.upstreams ?? []) {
      const port = Number(/^https?:\/\/(?:127\.0\.0\.1|localhost):(\d+)/.exec(u.url)?.[1]);
      if (!port) continue;
      for (const rt of runtimes) if (rt.d.host === route.d.host && rt.d.ports?.includes(port)) link(route.id, rt.id, 'routes to', 'matched', `the upstream port ${port} is published by this container`);
    }
  }

  // A deployment's commit is its build's; it is "running" only where a runtime's image is one of that build's artifacts.
  const latestFor = new Map();
  for (const item of items.filter((i) => i.kind === 'deployment')) {
    const key = [item.facts.ledger, item.host, item.facts.service].join('|');
    if (!latestFor.has(key) || latestFor.get(key).facts.startedAt < item.facts.startedAt) latestFor.set(key, item);
  }
  for (const item of items.filter((i) => i.kind === 'deployment')) {
    const build = `build:${item.facts.ledger}/${item.facts.releaseId}`;
    item.facts.commit = byId.get(build)?.facts.commit;
    item.facts.latestForTarget = latestFor.get([item.facts.ledger, item.host, item.facts.service].join('|')) === item;
    item.facts.runningIn = (links.get(build) ?? []).filter((l) => l.relation === 'runs build').map((l) => l.to);
    item.facts.runningByNameOnly = (links.get(build) ?? []).filter((l) => l.relation === 'may run build').map((l) => l.to);
  }

  for (const item of items) {
    if (item.kind === 'runtime' && item.facts.type === 'container') item.identity = identityOf(item, links.get(item.id));
    item.checks = checksOf(item, row(item.id));
  }

  // Findings, each from stated fields. `category` says what kind of claim it is; there is no score.
  const flag = (item, code, observed, expected = null) => item.attention.push({ code, ...FINDINGS[code], observed, expected });
  for (const item of items) {
    const f = item.facts;
    if (item.currency === 'not-seen') flag(item, 'not-seen', 'absent from its source’s latest collection', 'seen in each collection');
    if (item.currency === 'overdue') flag(item, 'overdue', 'its source is past its expected interval', 'a collection within the interval');
    // Gone from its source: its last state is history, not a condition to report now. Ledger records are history by nature.
    if (item.currency === 'not-seen' && item.kind !== 'deployment') continue;
    if (item.kind === 'datastore') {
      if (!f.ready) flag(item, 'datastore-not-ready', 'its readiness check does not pass', 'ready');
      if (f.auditBytes > 1e9) flag(item, 'audit-log-large', `${(f.auditBytes / 1e9).toFixed(1)} GB`, 'under 1 GB');
    }
    if (item.kind === 'recovery') {
      if (f.outcome === 'failed') flag(item, 'recovery-failed', f.failed?.length ? `failed: ${f.failed.join(', ')}` : 'the job reported failure', 'succeeded');
      // Age when last looked at, not now: a silent collector is reported as overdue, not as a late backup.
      const age = (Date.parse(item.lastObservedAt) - Date.parse(f.performedAt)) / 3_600_000;
      if (age > RECOVERY_MAX_HOURS[f.stage]) flag(item, 'recovery-late', `last ${f.performedAt}`, `one within ${RECOVERY_MAX_HOURS[f.stage]} hours`);
      if (f.stage === 'local-backup' && !byId.has(`recovery:${item.host}/off-host-copy`)) flag(item, 'no-off-host-copy', 'no copy off this host has been reported', 'a copy elsewhere');
      if (f.stage === 'restore-drill' && f.booted + f.files > 0) flag(item, 'restore-unproven', `${f.verified} verified, ${f.booted} started only, ${f.files} unpacked only`, 'every service verified');
    }
    if (item.kind === 'runtime' && f.type === 'container') {
      if (f.state !== 'running') flag(item, 'not-running', `state ${f.state}`);
      else if (f.health === 'unhealthy') flag(item, 'unhealthy', f.healthFailure === 'timeout' ? 'its health check timed out' : 'its health check failed', 'the check succeeds');
      if (!f.commit) flag(item, 'commit-unknown', 'the image states no source commit');
      if (item.identity.level === 'image-reference') flag(item, 'identity-by-name', 'matched to a build by image name only', 'an equal digest');
    }
    if (item.kind === 'runtime' && f.state === 'failed') flag(item, 'unit-failed', 'state failed', 'active or inactive');
    if (item.kind === 'route' && f.enabled) {
      if (f.health === 'down' || f.health === 'degraded') flag(item, 'route-down', `the router reports ${f.health}`, 'healthy');
      if (f.checks.length && f.checks.every((c) => c === 'tcp')) flag(item, 'port-check-only', 'only an open port is checked', 'an application health check');
      const left = f.certificateExpires && Date.parse(f.certificateExpires) - now.getTime();
      if (left !== undefined && left <= 0) flag(item, 'certificate-expired', `expired ${f.certificateExpires}`, 'a valid certificate');
      else if (left !== undefined && left < CERT_WARNING_DAYS * 86_400_000) flag(item, 'certificate-expiring', `expires ${f.certificateExpires}`, `more than ${CERT_WARNING_DAYS} days left`);
      const sick = links.get(item.id).filter((l) => l.relation === 'routes to' && byId.get(l.to).currency !== 'not-seen' && byId.get(l.to).facts.health === 'unhealthy');
      if (f.health === 'healthy' && sick.length) flag(item, 'target-unhealthy', 'the router’s check passes while the container’s check fails', 'the two agree');
    }
    if (item.kind === 'workflow' && f.conclusion === 'failure') flag(item, 'ci-failing', 'the latest default-branch run failed', 'success');
    if (item.kind === 'deployment' && !byId.has(`build:${f.ledger}/${f.releaseId}`)) flag(item, 'build-missing', 'no build record for this release', 'a build with its artifacts');
  }
  // Drift from the ledger: the last committed deployment of a service says what its containers should be running.
  for (const deployment of latestFor.values()) {
    const release = documentOf.get(`build:${deployment.facts.ledger}/${deployment.facts.releaseId}`);
    if (deployment.facts.outcome !== 'committed' || !release) continue;
    const repositoryOf = (ref) => String(ref).replace(/(@sha256:.*|:[^/:]*)$/, '');
    for (const item of items) {
      const f = item.facts;
      if (item.kind !== 'runtime' || item.currency === 'not-seen' || f.type !== 'container' || f.state !== 'running' || item.host !== deployment.host || !f.project?.startsWith(deployment.facts.service)) continue;
      const wanted = release.artifacts.filter((a) => repositoryOf(a.image) === repositoryOf(f.image));
      if (!wanted.length || wanted.some((a) => a.digest === f.configDigest || a.digest === f.imageId)) continue;
      const sameName = wanted.some((a) => a.image === f.image);
      // Without a config digest an equal name cannot be told apart from equal content.
      if (sameName && !f.configDigest) continue;
      flag(item, 'image-drift', sameName ? `${f.image} with different content` : f.image, `${wanted[0].image} (release ${deployment.facts.releaseId})`);
    }
  }

  const sources = publisherList.filter((p) => !p.revokedAt).map((p) => {
    const at = latest.get(p.publisherId) ?? null;
    const contributed = items.filter((i) => i.sources.includes(p.publisherId));
    return {
      publisherId: p.publisherId,
      name: publisherName(p.publisherId),
      subject: p.subject,
      systems: [...(systems.get(p.publisherId) ?? [])].sort(),
      records: contributed.length,
      notSeen: at ? contributed.filter((i) => !(observations.get(i.id) ?? []).some((o) => o.publisherId === p.publisherId && o.collectedAt === at)).length : 0,
      lastCollectedAt: at,
      expectedHours: at ? hoursFor(p.publisherId) : null,
      state: at === null ? 'never-collected' : overdue(p.publisherId) ? 'overdue' : 'current',
    };
  }).sort((a, b) => (a.name < b.name ? -1 : 1));

  const text = new Map(items.map((i) => [i.id, lower([i.id, i.title, i.sourceSystem, i.sources.map(publisherName).join(' '), JSON.stringify(documentOf.get(i.id))].join(' '))]));
  return { items, byId, links, sources, text, publisherName, rows: new Map(rows.map((r) => [r.registryId, r])) };
}

/** How firmly a running container is tied to what produced it. */
function identityOf(item, links) {
  const to = (relation) => links.find((l) => l.relation === relation);
  const exact = to('runs build');
  const named = to('may run build');
  const commit = item.facts.commit ?? null;
  const level = exact ? 'exact' : named ? 'image-reference' : commit ? 'commit' : 'unknown';
  return { level, build: (exact ?? named)?.to ?? null, commit };
}

/**
 * What was actually tested, one entry per level. A level with no entry is unknown. An open port is reachability and
 * nothing more; a health endpoint is the application's own report; nothing here performs a functional operation.
 */
function checksOf(item, document) {
  const made = (level, ok, check, source, reason = null) => ({ level, result: ok ? 'pass' : 'fail', check, source, reason, observedAt: item.lastObservedAt, stale: item.currency !== 'current', evidence: item.evidence });
  if (item.kind === 'route') {
    const upstreams = (document.upstreams ?? []).filter((u) => typeof u.healthy === 'boolean' && u.check);
    const of = (list) => [list.every((u) => u.healthy), [...new Set(list.map((u) => u.check))].join(', ')];
    const http = upstreams.filter((u) => u.check !== 'tcp');
    const reached = upstreams.filter((u) => u.check === 'tcp' || u.healthy);
    return [
      ...(reached.length ? [made('reachability', ...of(reached), 'router check')] : []),
      ...(http.length ? [made('application', ...of(http), 'router check', of(http)[0] ? null : 'the router’s reason is not recorded')] : []),
    ];
  }
  if (item.kind === 'runtime' && ['healthy', 'unhealthy'].includes(item.facts.health)) {
    const probe = item.facts.healthCheck;
    const level = probe?.kind === 'http' ? 'application' : 'container';
    const check = probe?.kind === 'http' ? `GET ${probe.path ?? ''}`.trim() : probe ? 'a command in the container' : 'the container’s health check (what it tests is not recorded)';
    return [made(level, item.facts.health === 'healthy', check, 'container engine', item.facts.healthFailure ?? null)];
  }
  return [];
}

function titleOf(d) {
  switch (d.kind) {
    case 'repository': return `${d.owner}/${d.name}`;
    case 'release': return `${d.repository.split('/').pop()} ${d.tag}`;
    case 'workflow': return `${d.repository.split('/').pop()}: ${d.name}`;
    case 'build': return `${d.ledger} ${d.releaseId}`;
    case 'deployment': return `${d.target.service} on ${d.target.host} · ${d.releaseId}`;
    case 'relationship': return `${d.from} ${d.type} ${d.to}`;
    default: return d.name ?? d.productId ?? d.integrationId ?? d.kind;
  }
}

/** The fields the lists show, per kind, exactly as the document states them. */
function factsOf(d) {
  switch (d.kind) {
    case 'repository': return { defaultBranch: d.defaultBranch, visibility: d.visibility, archived: d.archived, currentName: d.currentName };
    case 'release': return { tag: d.tag, source: d.source, commit: d.commit, publishedAt: d.publishedAt };
    case 'workflow': return { name: d.name, conclusion: d.run?.conclusion, status: d.run?.status, commit: d.run?.commit, startedAt: d.run?.startedAt, url: d.run?.url };
    case 'build': return { ledger: d.ledger, releaseId: d.releaseId, commit: d.commit, artifacts: d.artifacts.length };
    case 'deployment': return { ledger: d.ledger, releaseId: d.releaseId, service: d.target.service, outcome: d.outcome, startedAt: d.startedAt, finishedAt: d.finishedAt, restoredReleaseId: d.restoredReleaseId };
    case 'datastore': return { name: d.name, ready: d.ready, bytes: d.bytes, auditBytes: d.auditBytes };
    case 'config-store': return { name: d.name, values: d.values, secrets: d.secrets, others: d.others };
    case 'hosted-app': return { name: d.name, state: d.state };
    case 'recovery': return { stage: d.name, outcome: d.outcome, performedAt: d.performedAt, stamp: d.stamp, bytes: d.bytes, seconds: d.seconds, items: d.items, failed: d.failed, verified: d.verified, booted: d.booted, files: d.files, copy: d.copy, secretsIncluded: d.secretsIncluded };
    case 'host': return { os: d.os, kernel: d.kernel, arch: d.arch, cpus: d.cpus, memoryBytes: d.memoryBytes };
    case 'runtime': return { type: d.type, name: d.name, state: d.state, health: d.health, restartCount: d.restartCount, startedAt: d.startedAt, image: d.image, imageId: d.imageId, configDigest: d.configDigest, healthCheck: d.healthCheck, healthFailure: d.healthFailure, project: d.project, commit: d.commit, ports: d.ports };
    case 'route': return {
      enabled: d.enabled, domains: d.domains, path: d.path, health: d.health, https: d.https,
      upstreams: (d.upstreams ?? []).map((u) => u.url), checks: [...new Set((d.upstreams ?? []).map((u) => u.check).filter(Boolean))],
      certificateExpires: (d.certificates ?? []).map((c) => c.notAfter).filter(Boolean).sort()[0],
    };
    default: return {};
  }
}
