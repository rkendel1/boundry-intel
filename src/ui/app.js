// The operations view. It keeps no copy of the registry: every screen asks the service for the page it shows.
// Everything from the registry is inserted as text, never as markup.
const main = document.getElementById('main');
const session = { get token() { return sessionStorage.getItem('token'); }, get name() { return sessionStorage.getItem('name'); } };

function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat(Infinity)) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}

class SignedOut extends Error {}

async function api(path, params = {}) {
  const query = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== '' && v !== undefined && v !== null)).toString();
  const res = await fetch(`/v1/ops/${path}${query ? `?${query}` : ''}`, { headers: { authorization: `Bearer ${session.token}`, 'boundry-operator': session.name } });
  if (res.status === 401 || (res.status === 403 && path !== 'settings')) throw new SignedOut('Sign in again.');
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.message ?? `The service answered ${res.status}.`);
  return body;
}

/* ---------------------------------------------------------------- pieces */
const UNKNOWN = () => h('span', { class: 'dim' }, 'unknown');
const val = (v) => (v === undefined || v === null || v === '' ? UNKNOWN() : String(v));
const when = (iso) => (iso ? h('time', { datetime: iso, title: iso }, `${iso.slice(0, 16).replace('T', ' ')}Z (${ago(iso)})`) : UNKNOWN());
function ago(iso) {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  const [n, unit] = Math.abs(s) < 3600 ? [s / 60, 'min'] : Math.abs(s) < 172800 ? [s / 3600, 'h'] : [s / 86400, 'd'];
  return s >= 0 ? `${Math.round(n)} ${unit} ago` : `in ${Math.round(-n)} ${unit}`;
}
const image = (s) => (!s ? UNKNOWN() : s.startsWith('sha256:') ? sha(s) : s.length > 60 ? h('span', { title: s }, `${s.slice(0, 57)}…`) : s);
const sha = (s) => (s ? h('code', { title: s }, s.replace(/^sha256:/, '').slice(0, 12)) : UNKNOWN());
const recordHref = (id) => `#/record/${encodeURIComponent(id)}`;
const ref = (id, label) => h('a', { href: recordHref(id) }, label ?? id);
const external = (url, label) => (/^https?:\/\//.test(url ?? '') ? h('a', { href: url, rel: 'noreferrer', target: '_blank' }, label ?? url) : (label ?? url ?? UNKNOWN()));
const tag = (text, tone, title) => h('span', { class: `tag ${tone ?? ''}`, title }, text);
const EVIDENCE = {
  observed: 'Observed: a collector saw this in the running system.',
  declared: 'Declared: an authority (GitHub, the CI ledger) states this. Not observed running.',
};
const evidence = (r) => tag(r.evidence, '', EVIDENCE[r.evidence]);
const currency = (r) => (r.currency === 'current' ? tag('current', 'ok', 'Seen in its source’s latest collection') : tag(r.currency === 'overdue' ? 'source overdue' : 'not seen lately', 'warn', 'Last observed values are shown; they may no longer be true.'));
const flags = (r) => r.attention.map((a) => tag(a.label, ['failure', 'drift'].includes(a.category) ? 'bad' : 'warn', a.why));
/** One level of health as tested, or unknown. A pass at one level says nothing about the next. */
const level = (r, name) => {
  const c = r.checks.find((x) => x.level === name);
  if (!c) return h('span', { class: 'dim' }, 'unknown');
  return [tag(c.result, c.stale ? 'warn' : c.result === 'pass' ? 'ok' : 'bad', `${c.check} · ${c.source}`), c.stale && ' stale', c.reason && ` ${c.reason}`];
};
const IDENTITY = { 'exact': ['exact artifact', 'ok'], 'image-reference': ['name only', 'warn'], 'commit': ['commit only', ''], 'unknown': ['unknown', 'warn'] };
const identity = (r) => (r.identity ? tag(IDENTITY[r.identity.level][0], IDENTITY[r.identity.level][1]) : '—');
const health = (v) => (v ? tag(v, v === 'healthy' ? 'ok' : v === 'unhealthy' || v === 'down' ? 'bad' : 'warn') : UNKNOWN());
const linked = (r, pick) => r.linked.filter(pick);
const refs = (list) => (list.length ? list.map((l, i) => [i ? ', ' : '', ref(l.id, l.title)]) : UNKNOWN());

function table(heads, rows, empty = 'Nothing recorded.') {
  if (!rows.length) return h('p', { class: 'dim' }, empty);
  return h('div', { class: 'scroll' }, h('table', {}, h('thead', {}, h('tr', {}, heads.map((t) => h('th', {}, t)))), h('tbody', {}, rows.map((cells) => h('tr', {}, cells.map((c) => h('td', {}, c)))))));
}

/** A table over one server-filtered page of records, with its own pager. */
async function pagedRecords(params, heads, row, empty, offsetState = { offset: 0 }) {
  const box = h('div', {});
  async function draw() {
    const page = await api('records', { limit: 50, ...params, offset: offsetState.offset });
    const last = page.offset + page.records.length;
    box.replaceChildren(
      table(heads, page.records.map(row), empty),
      h('div', { class: 'pager' },
        h('span', { class: 'dim' }, page.total ? `${page.offset + 1}–${last} of ${page.total}` : '0 records'),
        page.total > page.limit && h('button', { type: 'button', disabled: page.offset === 0, onclick: () => { offsetState.offset = Math.max(0, page.offset - page.limit); draw().catch(fail); } }, 'Previous'),
        page.total > page.limit && h('button', { type: 'button', disabled: last >= page.total, onclick: () => { offsetState.offset = last; draw().catch(fail); } }, 'Next')),
    );
  }
  await draw();
  return box;
}

/* ---------------------------------------------------------------- views */
const views = {};

// The front page answers one question: what needs doing. Everything else is one click further.
const AREAS = [
  ['Databases', ['datastore-not-ready', 'audit-log-large']],
  ['Backups and recovery', ['recovery-failed', 'recovery-late', 'no-off-host-copy']],
  ['Running services', ['unhealthy', 'unit-failed', 'not-running', 'image-drift']],
  ['Web routes and certificates', ['route-down', 'certificate-expired', 'certificate-expiring', 'target-unhealthy']],
  ['Builds', ['ci-failing']],
];
const URGENT = ['failure', 'drift'];
const svg = (tag, attrs) => {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
};

/** One bar split by share, with its numbers written out so nothing depends on colour. */
function bar(title, parts, href, empty = 'Nothing collected.') {
  const total = parts.reduce((n, [, value]) => n + value, 0);
  const chart = svg('svg', { viewBox: '0 0 100 8', preserveAspectRatio: 'none', class: 'bar', 'aria-hidden': 'true' });
  let x = 0;
  for (const [, value, tone] of parts) {
    if (!value) continue;
    const width = (value / total) * 100;
    chart.append(svg('rect', { x, y: 0, width, height: 8, class: `fill-${tone}` }));
    x += width;
  }
  return h('a', { class: 'tile', href },
    h('h3', {}, title), total ? chart : h('p', { class: 'dim' }, empty),
    h('div', { class: 'legend' }, parts.filter(([, value]) => value).map(([name, value, tone]) => h('span', {}, h('i', { class: `dot fill-${tone}` }), `${value} ${name}`))));
}

/** How old each recovery stage is against how old it is allowed to be: a full bar is late. */
function freshness(reported, limits) {
  return h('div', { class: 'tile' }, h('h3', {}, 'Backups: age against limit'), STAGES.map(([stage, title]) => {
    const r = reported.find((x) => x.stage === stage);
    const hours = r ? Math.max(0, (Date.now() - Date.parse(r.performedAt)) / 3_600_000) : null;
    const bad = !r || r.outcome !== 'succeeded' || hours > limits[stage];
    const chart = svg('svg', { viewBox: '0 0 100 8', preserveAspectRatio: 'none', class: 'bar', 'aria-hidden': 'true' });
    chart.append(svg('rect', { x: 0, y: 0, width: r ? Math.max(2, Math.min(100, (hours / limits[stage]) * 100)) : 100, height: 8, class: bad ? 'fill-bad' : 'fill-ok' }));
    return h('div', { class: 'gauge' },
      h('div', { class: 'gauge-head' }, r ? ref(r.id, title) : h('span', {}, title),
        h('span', { class: bad ? 'bad-text' : 'dim' }, !r ? 'never reported' : `${r.outcome === 'succeeded' ? '' : 'failed, '}${ago(r.performedAt)} · limit ${limits[stage]} h`)),
      chart);
  }));
}

function needs(o) {
  const cards = AREAS.map(([area, codes]) => {
    const found = o.actions.filter((a) => codes.includes(a.code));
    if (!found.length) return null;
    const urgent = found.some((a) => URGENT.includes(a.category));
    return { urgent, el: h('div', { class: `card ${urgent ? 'urgent' : ''}` }, h('h3', {}, area), found.map((a) => h('details', {},
      h('summary', {}, h('b', {}, a.records.length), ` ${a.label}`),
      h('p', { class: 'dim' }, a.why),
      h('ul', {}, a.records.slice(0, 8).map((r) => h('li', {}, ref(r.id, r.title), h('span', { class: 'dim' }, ` ${r.observed}`)))),
      a.records.length > 8 && h('a', { href: `#/findings?category=${a.category}&code=${a.code}` }, `All ${a.records.length}`)))) };
  }).filter(Boolean);
  const silent = o.sources.filter((s) => s.state !== 'current' || (s.lastRun && !s.lastRun.ok));
  if (silent.length) cards.push({ urgent: true, el: h('div', { class: 'card urgent' }, h('h3', {}, 'Data collection'), h('p', {}, `${silent.length} source(s) failed or are behind, so what is shown may be out of date.`), h('ul', {}, silent.map((s) => h('li', {}, s.name))), h('a', { href: '#/sources' }, 'See sources')) });
  cards.sort((a, b) => Number(b.urgent) - Number(a.urgent));
  return cards.length ? h('div', { class: 'cards' }, cards.map((c) => c.el)) : h('p', { class: 'allclear' }, 'Nothing needs you, as far as what is collected shows.');
}

/** Size of each database, longest bar the largest; the audit log is the part drawn in the warning colour. */
function databases(list) {
  const most = Math.max(1, ...list.map((x) => x.bytes ?? 0));
  return h('div', { class: 'tile' }, h('h3', {}, 'Databases: size, audit log marked'), list.length ? list.map((x) => {
    const chart = svg('svg', { viewBox: '0 0 100 8', preserveAspectRatio: 'none', class: 'bar', 'aria-hidden': 'true' });
    const audit = ((x.auditBytes ?? 0) / most) * 100;
    chart.append(svg('rect', { x: 0, y: 0, width: audit, height: 8, class: 'fill-warn' }), svg('rect', { x: audit, y: 0, width: Math.max(1, (((x.bytes ?? 0) - (x.auditBytes ?? 0)) / most) * 100), height: 8, class: x.ready ? 'fill-ok' : 'fill-bad' }));
    return h('div', { class: 'gauge' }, h('div', { class: 'gauge-head' }, ref(x.id, x.name), h('span', { class: x.ready ? 'dim' : 'bad-text' }, `${x.ready ? '' : 'not ready · '}${((x.bytes ?? 0) / 1e9).toFixed(1)} GB, ${((x.auditBytes ?? 0) / 1e9).toFixed(1)} GB audit`)), chart);
  }) : h('p', { class: 'dim' }, 'Nothing collected.'));
}

views.overview = async () => {
  const o = await api('overview');
  const { containers: c, routes: r, ci } = o.status;
  return [
    h('h1', {}, 'Needs you'),
    needs(o),
    h('h2', {}, 'Status'),
    h('div', { class: 'tiles' },
      freshness(o.recovery, o.recoveryMaxHours),
      databases(o.datastores),
      bar('Settings held by Resolver', [['settings', o.stores.reduce((n, s) => n + s.values, 0), 'ok'], ['secrets', o.stores.reduce((n, s) => n + s.secrets, 0), 'warn'], ['other', o.stores.reduce((n, s) => n + (s.others ?? 0), 0), 'none']], '#/settings', o.stores.length ? 'Connected, and holds nothing yet.' : 'Nothing collected.'),
      bar('Hosted apps', [['running', o.apps.filter((a) => a.state === 'running').length, 'ok'], ['stopped', o.apps.filter((a) => a.state === 'stopped').length, 'none']], '#/records?kind=hosted-app'),
      bar('Containers', [['running', c.running ?? 0, 'ok'], ['unhealthy', c.unhealthy ?? 0, 'bad'], ['stopped', c.stopped ?? 0, 'warn']], '#/hosts'),
      bar('Web routes', [['healthy', r.healthy ?? 0, 'ok'], ['down', r.down ?? 0, 'bad'], ['only a port checked', r.portOnly ?? 0, 'none']], '#/routes'),
      bar('Latest builds', [['passing', ci.passing ?? 0, 'ok'], ['failing', ci.failing ?? 0, 'bad'], ['other', ci.other ?? 0, 'none']], '#/records?kind=workflow')),
    o.missingSystems.length > 0 && h('p', { class: 'dim' }, 'Not connected yet, so nothing above covers them: ', o.missingSystems.map((m) => m.system).join(', '), '.'),
    h('p', { class: 'dim' }, 'As of ', when(o.at), '. No component is verified by using it. ', h('a', { href: '#/details' }, 'Details')),
  ];
};

views.details = async () => {
  const o = await api('overview');
  const list = (query, text) => h('a', { href: `#/records?${new URLSearchParams(query)}` }, text);
  return [
    h('h1', {}, 'Details'),
    h('p', {}, [['findings', 'All findings'], ['records', 'All records'], ['dependencies', 'Dependencies'], ['changes', 'Changes'], ['sources', 'Sources']].map(([key, text], i) => [i ? ' · ' : '', h('a', { href: `#/${key}` }, text)])),
    recovery(o.recovery),
    h('div', { class: 'columns' },
      h('section', {}, CATEGORIES.map(([category, title, none]) => [h('h2', {}, h('a', { href: `#/findings?category=${category}` }, title)),
        table(['What', 'Records'], o.exceptions.filter((e) => e.category === category).map((e) => [e.label, h('a', { href: `#/findings?category=${category}&code=${e.code}` }, e.count)]), none)])),
      h('section', {}, h('h2', {}, 'Inventory'),
        table(['Kind', 'Records'], Object.entries(o.byKind).sort().map(([k, n]) => [k, list({ kind: k }, n)])),
        h('h2', {}, 'Evidence'),
        table(['Class', 'Records'], [['Observed', list({ evidence: 'observed' }, o.byEvidence.observed)], ['Declared', list({ evidence: 'declared' }, o.byEvidence.declared)], ['Verified', o.byEvidence.verified]]),
        h('h2', {}, 'Currency'),
        table(['State', 'Records'], [['Current', list({ currency: 'current' }, o.byCurrency.current)], ['Not in latest collection', list({ currency: 'not-seen' }, o.byCurrency['not-seen'])], ['Source overdue', list({ currency: 'overdue' }, o.byCurrency.overdue)], ['Revised since first recorded', h('a', { href: '#/changes' }, o.revised)]])),
      h('section', {}, h('h2', {}, 'Not collected'),
        table(['System', 'Would tell us'], o.missingSystems.map((m) => [m.system, m.holds]), 'Every expected system has contributed records.'),
        h('h2', {}, 'Sources'),
        table(['Source', 'Records', 'Last collected'], o.sources.map((s) => [s.name, s.records, when(s.lastCollectedAt)])))),
  ];
};

// Each stage is shown as what it is. Nothing here concludes that the platform is recoverable.
const STAGES = [['local-backup', 'Backup on the host'], ['off-host-copy', 'Copy off the host'], ['restore-drill', 'Restore drill']];
function recovery(reported) {
  const hosts = [...new Set(reported.map((r) => r.host))].sort();
  if (!hosts.length) return h('section', {}, h('h2', {}, 'Recovery'), h('p', { class: 'dim' }, 'No backup or restore has been reported. Nothing here says anything could be recovered.'));
  const detail = (r) => r.stage === 'restore-drill'
    ? `from the ${r.copy === 'offsite' ? 'off-host' : 'local'} copy: ${r.verified} verified, ${r.booted} started, ${r.files} unpacked`
    : [r.items !== undefined && `${r.items} sources`, r.bytes !== undefined && `${Math.round(r.bytes / 1e6)} MB`, r.stage === 'off-host-copy' && (r.secretsIncluded ? 'with secrets' : 'without secrets')].filter(Boolean).join(', ');
  return h('section', {}, h('h2', {}, 'Recovery'), hosts.map((host) => table(['Stage', 'Last result', 'When', 'Detail'], STAGES.map(([stage, title]) => {
    const r = reported.find((x) => x.host === host && x.stage === stage);
    if (!r) return [title, tag('none on record', 'warn'), '—', stage === 'off-host-copy' ? 'Losing this host would lose its data.' : '—'];
    return [ref(r.id, title), tag(r.outcome, r.outcome === 'succeeded' && !r.attention.includes('recovery-late') ? 'ok' : 'bad'), when(r.performedAt), [detail(r), r.failed?.length ? `; failed: ${r.failed.join(', ')}` : '']];
  }))));
}

const CATEGORIES = [
  ['failure', 'Confirmed failures', 'No record states a failure. That is not proof there is none.'],
  ['drift', 'Drift', 'No difference from an established expectation.'],
  ['investigate', 'To investigate', 'Nothing.'],
  ['stale', 'Stale', 'Every record was seen in its source’s latest collection.'],
  ['evidence', 'Missing evidence', 'Nothing.'],
];

views.findings = async (_, query) => {
  const category = query.get('category') ?? '';
  const code = query.get('code') ?? '';
  const offset = Number(query.get('offset') ?? 0);
  const f = await api('findings', { category, code, offset });
  const at = (next) => `#/findings?${new URLSearchParams({ ...(category && { category }), ...(code && { code }), offset: next })}`;
  return [
    h('h1', {}, 'Findings'),
    h('div', { class: 'filters' }, h('a', { href: '#/findings' }, 'All'), CATEGORIES.map(([c, title]) => h('a', { href: `#/findings?category=${c}`, 'aria-current': c === category ? 'page' : null }, title))),
    table(['Category', 'Component', 'Finding', 'Observed', 'Expected', 'This state since', 'Last observed', 'Why it matters'], f.findings.map((x) => [
      tag(x.category, ['failure', 'drift'].includes(x.category) ? 'bad' : 'warn'), [ref(x.id, x.title), ' ', h('span', { class: 'dim' }, x.kind)], x.label, x.observed, x.expected ?? h('span', { class: 'dim' }, 'not established'),
      when(x.firstObservedAt), when(x.latestObservedAt), x.why]), 'No finding of this kind.'),
    h('div', { class: 'pager' }, h('span', { class: 'dim' }, `${f.total} findings`),
      offset > 0 && h('a', { href: at(Math.max(0, offset - f.limit)) }, 'Previous'),
      offset + f.findings.length < f.total && h('a', { href: at(offset + f.findings.length) }, 'Next')),
  ];
};

const FILTERS = ['q', 'kind', 'source', 'evidence', 'currency', 'host', 'attention', 'outcome'];
views.records = async (_, query) => {
  const [o, hosts] = await Promise.all([api('overview'), api('records', { kind: 'host', limit: 200 })]);
  const params = Object.fromEntries(FILTERS.map((k) => [k, query.get(k) ?? '']));
  const select = (name, label, options) => h('select', {
    'aria-label': label,
    onchange: (e) => { const next = new URLSearchParams(query); if (e.target.value) next.set(name, e.target.value); else next.delete(name); location.hash = `#/records?${next}`; },
  }, h('option', { value: '' }, label), options.map(([value, text]) => h('option', { value, selected: params[name] === value }, text)));
  return [
    h('h1', {}, params.q ? `Records matching “${params.q}”` : 'Records'),
    h('div', { class: 'filters' },
      select('kind', 'Any type', Object.keys(o.byKind).sort().map((k) => [k, k])),
      select('source', 'Any source', o.sources.map((s) => [s.publisherId, s.name])),
      select('evidence', 'Any evidence', [['observed', 'Observed'], ['declared', 'Declared']]),
      select('currency', 'Any currency', [['current', 'Current'], ['not-seen', 'Not in latest collection'], ['overdue', 'Source overdue']]),
      select('host', 'Any host', hosts.records.map((r) => [r.host, r.host])),
      select('attention', 'Any condition', [['any', 'Needs attention'], ...o.exceptions.map((e) => [e.code, e.label])]),
      select('outcome', 'Any deploy outcome', Object.keys(o.outcomes).sort().map((v) => [v, v])),
      [...query.keys()].length > 0 && h('a', { href: '#/records' }, 'Clear')),
    await pagedRecords(params, ['Name', 'Type', 'Evidence', 'Currency', 'Last observed', 'Source', 'Condition'],
      (r) => [ref(r.id, r.title), r.kind, evidence(r), currency(r), when(r.lastObservedAt), r.sourceSystem, flags(r)],
      'No record matches. This means nothing recorded matches, not that nothing exists.'),
  ];
};

views.hosts = async () => {
  const hosts = await api('records', { kind: 'host', limit: 200 });
  const out = [h('h1', {}, 'Hosts and runtime')];
  if (!hosts.records.length) out.push(h('p', { class: 'dim' }, 'No host has been collected.'));
  for (const host of hosts.records) {
    const f = host.facts;
    out.push(
      h('h2', {}, ref(host.id, host.title), ' ', currency(host)),
      h('p', { class: 'dim' }, [f.os, f.kernel, f.arch, f.cpus && `${f.cpus} CPUs`, f.memoryBytes && `${(f.memoryBytes / 2 ** 30).toFixed(1)} GiB memory`].filter(Boolean).join(' · '), ' · observed ', when(host.lastObservedAt), '. Resource usage is not collected.'),
      await pagedRecords({ kind: 'runtime', host: host.host, limit: 100, sort: 'title' }, ['Name', 'Type', 'State', 'Application', 'Container check', 'Identity', 'Image', 'Commit', 'Repository', 'Routes', 'Started', 'Restarts', 'Ports'],
        (r) => [[ref(r.id, r.title), ' ', r.currency !== 'current' && currency(r)], r.facts.type, r.facts.state === 'running' || r.facts.state === 'active' ? r.facts.state : tag(r.facts.state ?? 'unknown', 'bad'), level(r, 'application'), level(r, 'container'), identity(r), image(r.facts.image), sha(r.facts.commit), refs(linked(r, (l) => l.relation === 'built from')), refs(linked(r, (l) => l.relation === 'routes to')), when(r.facts.startedAt), val(r.facts.restartCount), val(r.facts.ports?.join(', '))],
        'No container or service observed on this host.'),
    );
  }
  return out;
};

views.deployments = async () => [
  h('h1', {}, 'Deployments'),
  h('p', { class: 'dim' }, 'From the CI deployment ledger. “Committed” is the ledger’s outcome for a deployment; it is not proof the service is healthy now. A container runs a build only when its image digest equals one of the build’s artifacts; a match by image name alone is marked.'),
  await pagedRecords({ kind: 'deployment', sort: '-started' }, ['Started', 'Service', 'Host', 'Release', 'Commit', 'Outcome', 'Rolled back to', 'Exact artifact running in'],
    (r) => [when(r.facts.startedAt), [ref(r.id, r.facts.service), ' ', r.facts.latestForTarget && tag('latest for target')], val(r.host), ref(`build:${r.facts.ledger}/${r.facts.releaseId}`, r.facts.releaseId), sha(r.facts.commit), tag(r.facts.outcome, r.facts.outcome === 'committed' ? 'ok' : 'bad'), r.facts.restoredReleaseId ?? '—',
      r.facts.runningIn.length ? r.facts.runningIn.map((id) => ref(id, id.split('/').pop())) : r.facts.runningByNameOnly.length ? [r.facts.runningByNameOnly.map((id) => ref(id, id.split('/').pop())), ' ', tag('name only', 'warn')] : h('span', { class: 'dim' }, 'not established')],
    'No deployment recorded.'),
  h('h2', {}, 'Builds'),
  await pagedRecords({ kind: 'build' }, ['Build', 'Commit', 'Artifacts', 'Deployments', 'Running in'],
    (r) => [ref(r.id, r.title), sha(r.facts.commit), r.facts.artifacts, refs(linked(r, (l) => l.relation === 'deployed build')), refs(linked(r, (l) => l.relation === 'runs build'))], 'No build recorded.'),
];

views.routes = async () => [
  h('h1', {}, 'Routes and certificates'),
  h('p', { class: 'dim' }, 'Results are Edge’s own upstream check, one sample per collection. A “tcp” check shows only that a port accepts connections; a GET shows what the application’s health endpoint answered within Edge’s timeout. Neither exercises the application.'),
  await pagedRecords({ kind: 'route', sort: 'title', limit: 100 }, ['Route', 'Domains', 'Upstream', 'Container', 'Container health', 'Reachability', 'Application', 'Check', 'Certificate expires', 'Condition'],
    (r) => {
      const targets = linked(r, (l) => l.relation === 'routes to');
      return [[ref(r.id, r.title), ' ', !r.facts.enabled && tag('disabled'), r.currency !== 'current' && currency(r)], (r.facts.domains ?? []).map((d, i) => [i ? ', ' : '', external(`https://${d}`, d)]), h('code', {}, r.facts.upstreams.join(', ')), refs(targets), targets.length ? targets.map((t) => health(t.health)) : UNKNOWN(), level(r, 'reachability'), level(r, 'application'), val(r.facts.checks.join(', ')), when(r.facts.certificateExpires), flags(r)];
    }, 'No route observed.'),
];

views.dependencies = async () => {
  const [sources, relationships] = await Promise.all([api('sources'), pagedRecords({ kind: 'relationship' }, ['Relationship', 'Evidence'], (r) => [ref(r.id, r.title), evidence(r)], 'No relationship record exists.')]);
  const has = (system) => sources.expected.find((s) => s.system === system)?.records ?? 0;
  return [
    h('h1', {}, 'Dependencies and configuration'),
    h('div', { class: 'notice' }, 'Coverage gap: dependencies and configuration are not collected. An empty list here does not mean a component has no dependencies or needs no configuration.'),
    table(['Source', 'Would tell us', 'State'], sources.expected.filter((s) => ['resolver', 'appboundry', 'feltdb'].includes(s.system)).map((s) => [s.system, s.holds, has(s.system) ? `${has(s.system)} records` : tag('not connected', 'warn')])),
    h('h2', {}, 'Declared relationships'),
    relationships,
    h('p', {}, 'Links that records do establish (repository, host, build, route target) are on each record’s page.'),
  ];
};

views.changes = async (_, query) => {
  const offset = Number(query.get('offset') ?? 0);
  const c = await api('changes', { offset });
  return [
    h('h1', {}, 'Changes'),
    h('p', { class: 'dim' }, 'Records whose content changed since it was first recorded, newest first. Only the previous and current values are compared here; full history is on each record.'),
    table(['Recorded', 'Record', 'Type', 'Changed'], c.changes.map((x) => [when(x.at), ref(x.record.id, x.record.title), x.record.kind,
      x.fields.map((f) => h('div', {}, h('b', {}, f.field), ': ', h('span', { class: 'mono dim' }, brief(f.before)), ' → ', h('span', { class: 'mono' }, brief(f.after))))]), 'Nothing has been revised.'),
    h('div', { class: 'pager' }, h('span', { class: 'dim' }, `${c.total} revised records`),
      offset > 0 && h('a', { href: `#/changes?offset=${Math.max(0, offset - 50)}` }, 'Newer'),
      offset + c.changes.length < c.total && h('a', { href: `#/changes?offset=${offset + c.changes.length}` }, 'Older')),
  ];
};
const brief = (v) => { const s = typeof v === 'string' ? v : JSON.stringify(v); return s === 'null' ? '(none)' : s.length > 90 ? `${s.slice(0, 90)}…` : s; };

views.sources = async () => {
  const s = await api('sources');
  return [
    h('h1', {}, 'Sources and collection'),
    h('p', { class: 'dim' }, 'A source is one publisher identity. “Expected every” is this view’s configured expectation of the deployed schedules, not something the source declares. “Last run” is the collector’s own report; a source with none has not reported, which is not the same as succeeding.'),
    table(['Source', 'Systems', 'Records', 'Missing from latest run', 'Last data received', 'Last run', 'Last failed run', 'Expected every', 'State'], s.sources.map((x) => [
      h('a', { href: `#/records?source=${encodeURIComponent(x.publisherId)}` }, x.name), x.systems.join(', ') || '—', x.records, x.notSeen ? h('a', { href: `#/records?source=${encodeURIComponent(x.publisherId)}&currency=not-seen` }, x.notSeen) : 0,
      x.lastCollectedAt ? when(x.lastCollectedAt) : 'never', lastRun(x), x.lastFailedAt ? when(x.lastFailedAt) : 'none recorded', x.expectedHours ? `${x.expectedHours} h` : '—', tag(x.state.replace('-', ' '), x.state === 'current' ? 'ok' : 'warn')])),
    s.sources.filter((x) => x.lastRun?.incomplete.length).map((x) => [h('h2', {}, `Not collected in the last run: ${x.name}`), h('ul', {}, x.lastRun.incomplete.map((reason) => h('li', {}, reason)))]),
    h('h2', {}, 'Coverage'),
    table(['System', 'Would tell us', 'Records'], s.expected.map((e) => [e.system, e.holds, e.records || tag('none collected', 'warn')])),
  ];
};

const lastRun = (source) => {
  const run = source.lastRun;
  if (!run) return h('span', { class: 'dim' }, 'none reported');
  const state = !run.ok || run.failed ? tag(run.failed ? `${run.failed} refused or failed` : 'failed', 'bad') : run.incomplete.length ? tag(`${run.incomplete.length} not collected`, 'warn') : tag('complete', 'ok');
  return [state, ' ', `${run.accepted} accepted · `, when(run.collectedAt), run.run ? [' · ', external(run.run, 'run')] : ''];
};

views.record = async (id) => {
  const r = await api('record', { id });
  const s = r.summary;
  const fields = Object.entries(r.document).filter(([k]) => !['schema', 'kind', 'provenance'].includes(k));
  const linkRows = (list) => list.map((l) => [l.direction === 'out' ? l.relation : `← ${l.relation}`, ref(l.to, l.record.title), l.record.kind, l.record.checks.length || l.record.facts.state ? [l.record.checks.map((c) => tag(`${c.level} ${c.result}`, c.stale ? 'warn' : c.result === 'pass' ? 'ok' : 'bad', `${c.check} · ${c.source}`)), l.record.facts.state && ` ${l.record.facts.state}`] : '—', tag(l.basis, l.basis === 'stated' ? '' : 'warn', l.rule), h('span', { class: 'dim' }, l.rule, l.via ? [' (through ', ref(l.via), ')'] : '')]);
  return [
    h('h1', {}, s.title),
    h('p', {}, h('code', {}, s.id), ' · ', s.kind, ' · revision ', s.revision, ' ', evidence(s), currency(s), flags(s)),
    ['route', 'runtime'].includes(s.kind) && [
      h('h2', {}, 'Health, by what was tested'),
      table(['Level', 'Result', 'Check', 'Source', 'Observed'], [['reachability', 'Reachability'], ['application', 'Application reports health'], ['container', 'Container check'], ['functional', 'Functional operation']]
        .filter(([name]) => name !== 'container' || s.checks.some((c) => c.level === 'container'))
        .map(([name, title]) => { const c = s.checks.find((x) => x.level === name); return [title, level(s, name), c?.check ?? '—', c?.source ?? '—', c ? when(c.observedAt) : '—']; }))],
    s.identity && [h('h2', {}, 'Identity'), table(['', ''], [['Match', identity(s)], ['Build', s.identity.build ? ref(s.identity.build) : UNKNOWN()], ['Source commit', sha(s.identity.commit)]])],
    s.attention.length > 0 && [h('h2', {}, 'Findings'), table(['Finding', 'Observed', 'Expected', 'Why it matters'], s.attention.map((a) => [a.label, a.observed, a.expected ?? '—', a.why]))],
    h('div', { class: 'columns' },
      h('section', {}, h('h2', {}, 'What is recorded'),
        table(['Field', 'Value'], fields.map(([k, v]) => [k, typeof v === 'string' && /^(repository|host|build):/.test(v) && k !== 'id' ? ref(v) : typeof v === 'object' ? h('pre', {}, JSON.stringify(v, null, 2)) : external(k === 'url' ? v : null, String(v))]))),
      h('section', {}, h('h2', {}, 'Evidence'),
        table(['', ''], [
          ['Class', EVIDENCE[s.evidence]],
          ['Source', [r.document.provenance.source.system, r.document.provenance.source.locator && [' · ', external(r.document.provenance.source.locator)]]],
          ['Asserted by', `${r.document.provenance.assertedBy.type} ${r.document.provenance.assertedBy.id}`],
          ['This content first observed', when(s.observedAt)],
          ['Last observed', when(s.lastObservedAt)],
          ['Last collected', when(s.lastCollectedAt)],
          ['Recorded by the registry', when(r.recordedAt)],
          ['Verified', 'No functional verification recorded.'],
          ['Digest', h('code', {}, r.digest)],
        ]))),
    h('h2', {}, 'Linked records'),
    table(['Relation', 'Record', 'Type', 'State', 'Basis', 'Why'], linkRows(r.links), 'No link is established by the fields recorded. That is not proof the component stands alone.'),
    r.further.length > 0 && [h('h2', {}, 'One step further'), table(['Relation', 'Record', 'Type', 'State', 'Basis', 'Why'], linkRows(r.further))],
    h('h2', {}, `Observations (${r.observationCount}${r.observationCount > r.observations.length ? `, newest ${r.observations.length} shown` : ''})`),
    table(['Observed', 'Collected', 'Source', 'Result', 'Revision', 'Commit', 'Run'], r.observations.map((o) => [when(o.observedAt), when(o.collectedAt), o.source, o.outcome, o.revision, sha(o.commit), o.run?.url ? external(o.run.url, 'run') : (o.run ? brief(o.run) : '—')])),
    h('h2', {}, `History (${r.history.length} revision${r.history.length === 1 ? '' : 's'})`),
    r.history.slice().reverse().map((v) => h('details', {}, h('summary', {}, `Revision ${v.revision} · recorded `, when(v.recordedAt), v.supersededAt ? [' · superseded ', when(v.supersededAt)] : ' · current'), h('pre', {}, JSON.stringify(v.document, null, 2)))),
  ];
};

views.settings = async (service) => {
  if (!service) {
    const { services } = await api('settings');
    return [
      h('h1', {}, 'Settings'),
      h('p', { class: 'dim' }, 'Held by Resolver, one list per service.'),
      h('div', { class: 'tiles' }, services.map((s) => h('a', { class: 'tile', href: `#/settings/${s}` }, h('h3', {}, s)))),
    ];
  }
  const { variables, apply } = await api('settings', { service });
  return [
    h('h1', {}, service),
    h('p', {}, h('a', { href: '#/settings' }, 'All services')),
    h('p', { class: 'notice' }, apply.available ? 'Saving changes what Resolver holds. Press Apply to restart the service with the saved values.' : 'Saving changes what Resolver holds. The running service keeps its old value: applying is not turned on for it.'),
    apply.available && applyPanel(service, apply),
    adder(service),
    table(['Variable', 'Current value', 'Change to', ''], variables.map((v) => {
      const current = v.kind === 'secret' ? h('span', { class: 'dim' }, 'secret, never shown') : v.value !== undefined ? h('span', { class: 'mono' }, v.value) : h('span', { class: 'dim' }, 'hidden');
      // Only a value that was being shown is replaced on screen; what was hidden stays hidden.
      const saved = (value) => { if (v.value !== undefined) current.textContent = value; };
      return [h('code', {}, v.name), current, v.editable ? editor(service, v, saved) : h('span', { class: 'dim' }, 'not edited here'), remover(service, v)];
    }), 'This service has no variables.'),
  ];
};

const APPLY_STATE = { waiting: 'Waiting', applying: 'Applying', applied: 'Applied', refused: 'Not applied', 'rolled-back': 'Undone', failed: 'Failed' };
function applyPanel(service, first) {
  const said = h('span', { role: 'status' });
  const button = h('button', { type: 'button' }, `Apply to ${service}`);
  const show = (a) => {
    said.className = ['refused', 'rolled-back', 'failed'].includes(a.state) ? 'bad-text' : 'dim';
    said.textContent = a.state ? `${APPLY_STATE[a.state] ?? a.state}: ${a.message}${a.changed?.length ? ` (${a.changed.join(', ')})` : ''}${a.at ? `, ${ago(a.at)}` : ''}` : '';
    button.disabled = a.state === 'waiting' || a.state === 'applying';
    // Followed only while this panel is on screen.
    if (button.disabled) setTimeout(async () => { if (said.isConnected) { try { show((await api('settings', { service })).apply); } catch (error) { said.textContent = error.message; } } }, 3000);
  };
  button.addEventListener('click', async () => {
    if (!confirm(`Restart ${service} with the saved values?`)) return;
    const res = await fetch('/v1/ops/settings/apply', { method: 'POST', headers: { authorization: `Bearer ${session.token}`, 'boundry-operator': session.name, 'content-type': 'application/json' }, body: JSON.stringify({ service }) });
    const body = await res.json().catch(() => ({}));
    if (res.status === 401) return signIn('Sign in again.');
    if (!res.ok) { said.textContent = body.message ?? `The service answered ${res.status}.`; return; }
    show(body);
  });
  setTimeout(() => show(first), 100);
  return h('p', {}, button, ' ', said);
}

/** One change to a service's settings. Answers the reply, or the reason there is none. */
async function settingsRequest(body) {
  const res = await fetch('/v1/ops/settings', { method: 'POST', headers: { authorization: `Bearer ${session.token}`, 'boundry-operator': session.name, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const answer = await res.json().catch(() => ({}));
  if (res.status === 401) signIn('Sign in again.');
  if (!res.ok) throw new Error(answer.message ?? `The service answered ${res.status}.`);
  return answer;
}

function adder(service) {
  const name = h('input', { 'aria-label': 'Name of the new variable', placeholder: 'NAME', required: true, autocomplete: 'off', spellcheck: 'false' });
  const value = h('input', { 'aria-label': 'Value of the new variable', placeholder: 'Value', required: true, autocomplete: 'new-password' });
  const secret = h('input', { type: 'checkbox', onchange: () => { value.type = secret.checked ? 'password' : 'text'; } });
  // A name that sounds secret starts out as one.
  name.addEventListener('input', () => { name.value = name.value.toUpperCase(); secret.checked = /(SECRET|TOKEN|PASSWORD|_KEY)/.test(name.value); value.type = secret.checked ? 'password' : 'text'; });
  const said = h('span', { class: 'dim', role: 'alert' });
  return h('form', {
    class: 'edit',
    onsubmit: async (e) => {
      e.preventDefault();
      try {
        await settingsRequest({ action: 'add', service, name: name.value.trim(), value: value.value, secret: secret.checked });
        render();
      } catch (error) { said.textContent = error.message; }
    },
  }, name, value, h('label', {}, secret, ' secret'), h('button', { type: 'submit' }, 'Add'), said);
}

function remover(service, v) {
  const said = h('span', { class: 'bad-text', role: 'alert' });
  return h('span', {}, h('button', {
    type: 'button',
    onclick: async () => {
      if (!confirm(`Delete ${v.name} from ${service}?`)) return;
      try {
        await settingsRequest({ action: 'delete', service, name: v.name });
        render();
      } catch (error) { said.textContent = error.message; }
    },
  }, 'Delete'), ' ', said);
}

function editor(service, v, saved) {
  const input = h('input', { type: v.kind === 'secret' ? 'password' : 'text', 'aria-label': `New value for ${v.name}`, autocomplete: 'new-password', required: true });
  const said = h('span', { class: 'dim', role: 'status' });
  return h('form', {
    class: 'edit',
    onsubmit: async (e) => {
      e.preventDefault();
      if (!confirm(`Replace ${v.name} for ${service}?`)) return;
      said.textContent = 'Saving…';
      try {
        const res = await fetch('/v1/ops/settings', { method: 'POST', headers: { authorization: `Bearer ${session.token}`, 'boundry-operator': session.name, 'content-type': 'application/json' }, body: JSON.stringify({ service, name: v.name, value: input.value, revision: v.revision }) });
        const body = await res.json().catch(() => ({}));
        if (res.status === 401) return signIn('Sign in again.');
        if (!res.ok) { said.textContent = body.message ?? `The service answered ${res.status}.`; return; }
        v.revision = body.revision;
        saved(input.value);
        input.value = '';
        said.textContent = 'Saved. Not applied yet.';
      } catch (error) {
        said.textContent = `Could not save: ${error.message}`;
      }
    },
  }, input, h('button', { type: 'submit' }, 'Save'), said);
}

/* ---------------------------------------------------------------- shell */
const NAV = [['overview', 'Needs you'], ['hosts', 'Services'], ['routes', 'Routes'], ['deployments', 'Deployments'], ['settings', 'Settings'], ['details', 'Details']];

function signIn(message) {
  sessionStorage.clear();
  document.getElementById('signout').hidden = true;
  document.getElementById('nav').replaceChildren();
  const name = h('input', { name: 'name', required: true, autocomplete: 'username', placeholder: 'Your name (recorded in the access log)' });
  const token = h('input', { name: 'token', type: 'password', required: true, autocomplete: 'current-password', placeholder: 'Password' });
  main.replaceChildren(h('form', {
    class: 'signin',
    onsubmit: async (e) => {
      e.preventDefault();
      try {
        const res = await fetch('/v1/ops/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: token.value }) });
        const body = await res.json().catch(() => ({}));
        // With no password set on the service, what was typed is the read token.
        if (!res.ok && body.code !== 'PASSWORD_NOT_SET') return signIn(res.status === 401 ? 'That password was not accepted.' : body.message ?? `The service answered ${res.status}.`);
        sessionStorage.setItem('token', res.ok ? body.token : token.value.trim());
        sessionStorage.setItem('name', name.value.trim());
        render();
      } catch (error) {
        signIn(`Could not sign in: ${error.message}`);
      }
    },
  }, h('h1', {}, 'Sign in'), h('p', { class: 'dim' }, 'Your password is sent only to this service and is not kept by the browser tab.'), message && h('p', { class: 'notice' }, message), name, token, h('button', { type: 'submit' }, 'Sign in')));
}

function fail(error) {
  if (error instanceof SignedOut) return signIn(error.message);
  main.replaceChildren(h('h1', {}, 'Unavailable'), h('p', { class: 'notice' }, `The registry could not be read: ${error.message} Nothing shown earlier should be assumed current.`), h('button', { type: 'button', onclick: () => render() }, 'Try again'));
}

let turn = 0;
async function render() {
  if (!session.token || !session.name) return signIn();
  const mine = ++turn;
  const [path, search = ''] = location.hash.replace(/^#\/?/, '').split('?');
  const [name = 'overview', ...rest] = path.split('/');
  const view = views[name] ?? views.overview;
  document.getElementById('signout').hidden = false;
  document.getElementById('nav').replaceChildren(...NAV.map(([key, text]) => h('a', { href: `#/${key}`, 'aria-current': key === (name || 'overview') ? 'page' : null }, text)));
  main.replaceChildren(h('p', { class: 'dim' }, 'Loading…'));
  try {
    const content = await view(decodeURIComponent(rest.join('/')), new URLSearchParams(search));
    if (mine === turn) main.replaceChildren(...content.flat(Infinity).filter(Boolean));
  } catch (error) {
    if (mine === turn) fail(error);
  }
}

document.getElementById('search').addEventListener('submit', (e) => { e.preventDefault(); location.hash = `#/records?${new URLSearchParams({ q: document.getElementById('q').value })}`; });
document.getElementById('signout').addEventListener('click', () => signIn());
addEventListener('hashchange', () => { render(); scrollTo(0, 0); });
render();
