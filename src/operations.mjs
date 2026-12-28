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

/** How long a source may be silent before its records are not known to be current: the deployed schedules plus slack. */
export const EXPECTED_HOURS = Object.freeze({ host: 8, edge: 8, 'boundry-ci': 8, github: 30 });
const CERT_WARNING_DAYS = 30;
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
      exceptions: Object.entries(count(attention, (a) => a.code)).map(([code, n]) => ({ code, count: n, label: attention.find((a) => a.code === code).label })).sort((a, b) => b.count - a.count),
      outcomes: count(m.items.filter((i) => i.kind === 'deployment'), (i) => i.facts.outcome),
      revised: m.items.filter((i) => i.revision > 1).length,
      sources: m.sources,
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
      for (const a of b.d.artifacts) if (d.imageId === a.digest) link(id, b.id, 'runs build', 'matched', `image digest equals the build's ${a.name} artifact`);
    }
    // Ledger and engine digests are not always the same value, so fall back to the reference, only if unambiguous.
    const named = builds.filter((b) => b.d.artifacts.some((a) => a.image === d.image) && (!d.commit || sameCommit(d.commit, b.d.commit)));
    if (d.image && named.length === 1 && !links.get(id).some((l) => l.relation === 'runs build')) {
      link(id, named[0].id, 'runs build', 'matched', 'the image reference equals one of this build’s artifacts (digests not equal; a tag can be moved)');
    }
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
  }

  // Exceptions, each from a stated field.
  const flag = (item, code, label) => item.attention.push({ code, label });
  for (const item of items) {
    const f = item.facts;
    if (item.currency === 'not-seen') flag(item, 'not-seen', 'Not in its source’s latest collection');
    if (item.currency === 'overdue') flag(item, 'overdue', 'Its source has not collected recently');
    if (item.kind === 'runtime' && f.type === 'container') {
      if (f.state !== 'running') flag(item, 'not-running', 'Container not running');
      if (f.health === 'unhealthy') flag(item, 'unhealthy', 'Container reports unhealthy');
      if (!f.commit) flag(item, 'commit-unknown', 'Image states no commit');
    }
    if (item.kind === 'runtime' && f.state === 'failed') flag(item, 'unit-failed', 'Service failed');
    if (item.kind === 'route' && f.enabled) {
      if (f.health === 'down' || f.health === 'degraded') flag(item, 'route-down', 'Route down or degraded');
      if (f.checks.length && f.checks.every((c) => c === 'tcp')) flag(item, 'port-check-only', 'Route checked only by an open port');
      if (f.certificateExpires && Date.parse(f.certificateExpires) - now.getTime() < CERT_WARNING_DAYS * 86_400_000) flag(item, 'certificate-expiring', `Certificate expires within ${CERT_WARNING_DAYS} days`);
      if (f.health === 'healthy' && links.get(item.id).some((l) => l.relation === 'routes to' && byId.get(l.to).facts.health === 'unhealthy')) flag(item, 'target-unhealthy', 'Route reports healthy but its container is unhealthy');
    }
    if (item.kind === 'workflow' && f.conclusion === 'failure') flag(item, 'ci-failing', 'Latest CI run failed');
    if (item.kind === 'deployment' && !byId.has(`build:${f.ledger}/${f.releaseId}`)) flag(item, 'build-missing', 'No build record for this release');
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
    case 'host': return { os: d.os, kernel: d.kernel, arch: d.arch, cpus: d.cpus, memoryBytes: d.memoryBytes };
    case 'runtime': return { type: d.type, name: d.name, state: d.state, health: d.health, restartCount: d.restartCount, startedAt: d.startedAt, image: d.image, commit: d.commit, ports: d.ports };
    case 'route': return {
      enabled: d.enabled, domains: d.domains, path: d.path, health: d.health, https: d.https,
      upstreams: (d.upstreams ?? []).map((u) => u.url), checks: [...new Set((d.upstreams ?? []).map((u) => u.check).filter(Boolean))],
      certificateExpires: (d.certificates ?? []).map((c) => c.notAfter).filter(Boolean).sort()[0],
    };
    default: return {};
  }
}
