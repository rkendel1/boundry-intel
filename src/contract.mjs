/**
 * The Boundry Intel registry contract, `boundry.registry/1`.
 *
 * A registry document is a closed, versioned statement about one thing in the Boundry ecosystem: a product, a product
 * version, a GitHub repository, a capability, an integration identity, or one explicit relationship between two of
 * them. Every document carries provenance: where the statement came from, who or what asserted it, when the source
 * stated it, and whether it is a **reference** to an authority (GitHub, a product repository's release, npm, a product
 * manifest) or an **observation** Boundry made itself. The registry never holds the authority's data: it holds the
 * attributable pointer and what was observed.
 *
 * Grammars shared with `boundry.event/1` (the ecosystem event contract) are copied here character for character so
 * that product ids and event ids mean the same thing in both contracts: `PRODUCT_ID`, `IDENTIFIER`, `VERSION`,
 * `TIMESTAMP`, `LABEL`, `PRINCIPAL_TYPES`. Integration mechanisms are `appport.feedback/1`'s, imported.
 *
 * Normative schema: `../schema/boundry-registry-1.schema.json`. This module is the reference validator: pure,
 * deterministic, machine-readable issues (`{ code, pointer, message }`), never echoing a refused value. No LLM, no I/O.
 */
import { FEEDBACK_INTEGRATION_MECHANISMS, canonicalize, detectSensitive, digestOf } from '@appport/protocol';

export const REGISTRY_SCHEMA = 'boundry.registry/1';
export const SUPPORTED_REGISTRY_SCHEMAS = Object.freeze([REGISTRY_SCHEMA]);

/** Entity kinds, then the one relationship kind. Closed in `/1`. */
/** The kinds an ecosystem event may evidence. */
const EVENT_EVIDENCED_KINDS = Object.freeze(['product', 'product-version', 'repository', 'capability', 'integration']);
/**
 * `release` and `workflow` are what a source authority says *about a repository*: they name it in `repository`, so they
 * share its subject (`subjectOf`) and its publisher, and may be submitted before or after the repository's own record.
 */
export const ENTITY_KINDS = Object.freeze([...EVENT_EVIDENCED_KINDS, 'release', 'workflow', 'build', 'deployment', 'host', 'runtime', 'route', 'recovery', 'datastore', 'hosted-app', 'config-store']);
/** The kinds that name the host they were observed on, which is therefore their subject. */
export const HOST_SCOPED_KINDS = Object.freeze(['runtime', 'route', 'recovery', 'datastore', 'hosted-app', 'config-store']);
/**
 * The stages of a host's recovery evidence. Each is its own statement: a set being written says nothing about a copy off
 * the host, and neither says anything about a restore. The registry holds what a job reported, never a backup.
 */
export const RECOVERY_STAGES = Object.freeze(['local-backup', 'off-host-copy', 'restore-drill']);
/** The kinds that name their repository, which is therefore their subject. */
export const REPOSITORY_SCOPED_KINDS = Object.freeze(['release', 'workflow', 'build', 'deployment']);
export const RELATIONSHIP_KIND = 'relationship';
export const KINDS = Object.freeze([...ENTITY_KINDS, RELATIONSHIP_KIND]);

/**
 * Relationship types and the kinds they may join. `evidenced-by` points from any entity at an ecosystem event by
 * reference (`event:<productId>:<eventId>`); the event itself stays in the event store.
 *
 * Both endpoints of every type but `evidenced-by` are FeltDB reference fields in the store, so the authority refuses a
 * relationship whose endpoint is not recorded and refuses deleting an entity a relationship still names. That is why
 * a registration is a relationship (`registered-with`) and not a kind of its own: a registration that named a
 * repository nobody recorded would be a statement about nothing, and its history is the relationship's revisions.
 */
export const RELATIONSHIP_TYPES = Object.freeze({
  'repository-of': { from: ['repository'], to: ['product'], attributes: ['role'] },
  'released-from': { from: ['product-version'], to: ['repository'], attributes: ['tag', 'commit', 'url'], required: ['tag'] },
  provides: { from: ['product', 'product-version'], to: ['capability'], attributes: ['mechanism'] },
  'authorized-for': { from: ['integration'], to: ['product', 'capability', 'repository'], attributes: ['mode'] },
  'evidenced-by': { from: EVENT_EVIDENCED_KINDS, to: ['event'], attributes: ['eventType', 'occurredAt'] },
  /** What a product needs from another product, at the granularity the asserter knows (product or a single version). */
  'depends-on': { from: ['product', 'product-version'], to: ['product', 'product-version'], attributes: ['scope'] },
  /** A product that is part of another product rather than a separate thing people adopt. */
  'component-of': { from: ['product'], to: ['product'], attributes: [] },
  /**
   * A product or repository has registered with an integration (the GitHub App, a publisher key, a manifest): the
   * integration status and when it was last verified. `publisher` names the publisher identity that speaks for the
   * subject (`src/publishers.mjs`); the credential itself is never a registry document.
   */
  'registered-with': { from: ['product', 'repository'], to: ['integration'], attributes: ['status', 'method', 'lastVerifiedAt', 'publisher'], required: ['status'] },
});
export const REPOSITORY_ROLES = Object.freeze(['primary', 'documentation', 'examples', 'mirror']);
/** `depends-on`: why one product needs another. */
export const DEPENDENCY_SCOPES = Object.freeze(['runtime', 'build', 'peer', 'optional']);
/**
 * `registered-with`: the integration status of a subject. `pending` was asserted but not verified; `verified` was
 * checked against the integration itself at `lastVerifiedAt`; `failed` was checked and refused; `revoked` was ended.
 * Nothing here is inferred: a status is only ever what an asserter stated, with its provenance.
 */
export const REGISTRATION_STATUSES = Object.freeze(['pending', 'verified', 'failed', 'revoked']);
/** How a registration was verified. `publisher-key` means a key issued by this registry authenticated the subject. */
export const VERIFICATION_METHODS = Object.freeze(['github-app', 'publisher-key', 'manifest', 'operator']);
export const ACCESS_MODES = Object.freeze(['read', 'write', 'read-write']);
export const PRODUCT_STATUSES = Object.freeze(['planned', 'in-development', 'preview', 'available', 'deprecated', 'retired']);
export const RELEASE_CHANNELS = Object.freeze(['release', 'prerelease']);
export const REPOSITORY_HOSTS = Object.freeze(['github.com']);
export const REPOSITORY_VISIBILITIES = Object.freeze(['public', 'private']);
export const OWNER_TYPES = Object.freeze(['user', 'organization']);
/** `release`: a published GitHub release, or a tag nobody published a release for. */
export const RELEASE_SOURCES = Object.freeze(['release', 'tag']);
/** As GitHub's workflow runs API states them. */
export const RUN_STATUSES = Object.freeze(['queued', 'in_progress', 'completed', 'waiting', 'requested', 'pending']);
export const RUN_CONCLUSIONS = Object.freeze(['success', 'failure', 'neutral', 'cancelled', 'skipped', 'timed_out', 'action_required', 'stale', 'startup_failure']);
/**
 * What a deployment ledger says became of one attempt. `incomplete`: it has no terminal entry. None of these states that
 * the deployed software is healthy now.
 */
export const DEPLOYMENT_OUTCOMES = Object.freeze(['committed', 'noop_verified', 'refused', 'failed', 'rolled_back', 'rollback_failed', 'aborted_first_install', 'restored', 'restore_failed', 'incomplete']);
export const RUNTIME_TYPES = Object.freeze(['container', 'unit']);
/** A container's or systemd unit's own state word. */
export const RUNTIME_STATES = Object.freeze(['created', 'running', 'paused', 'restarting', 'removing', 'exited', 'dead', 'active', 'inactive', 'activating', 'deactivating', 'failed', 'reloading']);
export const RUNTIME_HEALTH = Object.freeze(['healthy', 'unhealthy', 'starting']);
/** As a router reports a route: what its own check says, which may be no more than an open port. */
export const ROUTE_HEALTH = Object.freeze(['healthy', 'degraded', 'down', 'pending', 'disabled']);
export const CERTIFICATE_STATES = Object.freeze(['valid', 'expired', 'renewal-failing', 'failed', 'pending']);
export const PACKAGE_REGISTRIES = Object.freeze(['npm']);
export const INTEGRATION_KINDS = Object.freeze(['github-app', 'webhook', 'service', 'agent', 'dashboard', 'operator', 'other']);
/** As in `boundry.event/1` `actor.principal.type`. */
export const PRINCIPAL_TYPES = Object.freeze(['user', 'service', 'device', 'application']);

/** Provenance. `reference` points at an authority and must say where; `observation` is Boundry's own record. */
export const PROVENANCE_KINDS = Object.freeze(['reference', 'observation']);
export const AUTHORITY_SYSTEMS = Object.freeze(['github', 'npm', 'product-repository', 'product-manifest', 'boundry-ci']);
export const OBSERVER_SYSTEMS = Object.freeze(['boundry.event', 'operator', 'integration', 'host', 'edge', 'feltdb', 'appboundry', 'resolver']);
export const SOURCE_SYSTEMS = Object.freeze([...AUTHORITY_SYSTEMS, ...OBSERVER_SYSTEMS]);
export const ASSERTER_TYPES = Object.freeze(['operator', 'integration', 'product', 'job']);

export const LIMITS = Object.freeze({
  /** UTF-8 bytes of a document's canonical JSON. */
  documentBytes: 16_384,
  identifier: 128,
  label: 200,
  summary: 500,
  version: 64,
  tag: 128,
  locator: 512,
  scopes: 32,
  packages: 20,
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* Grammars (those marked "as boundry.event/1" are copied from its reference validator, unchanged)                    */
/* ------------------------------------------------------------------------------------------------------------------ */

const PLAIN = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
/** as boundry.event/1 */
export const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/;
/** as boundry.event/1 */
export const PRODUCT_ID = /^[a-z][a-z0-9-]{1,63}$/;
/** as boundry.event/1 */
const VERSION = /^[^\s\u0000-\u001f\u007f]+$/;
/** A publisher id as `src/publishers.mjs` mints it: 12 hexadecimal characters. The secret is never a document member. */
export const PUBLISHER_ID = /^[0-9a-f]{12}$/;
/** as boundry.event/1 */
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
/** as boundry.event/1 (labels are single-line) */
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const SLUG = /^[a-z][a-z0-9-]{1,63}$/;
const REPOSITORY_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
/** Container, unit and route names: no separator the id uses. */
const RUNTIME_NAME = /^[A-Za-z0-9][A-Za-z0-9_.@:-]{0,127}$/;
const REPOSITORY_FULL_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const CAPABILITY_NAME = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/;
const SCOPE = /^[a-z][a-z0-9_.:-]{0,63}$/;
const COMMIT = /^[0-9a-f]{7,64}$/;
const EVENT_TYPE = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/;
const HTTPS_URL = /^https:\/\/[^\s\u0000-\u001f\u007f]+$/;
const esc = (s) => String(s).replace(/~/g, '~0').replace(/\//g, '~1');
const utf8 = (s) => new TextEncoder().encode(s).length;

/* ------------------------------------------------------------------------------------------------------------------ */
/* Stable identifiers                                                                                                 */
/* ------------------------------------------------------------------------------------------------------------------ */

/**
 * The registry id of a document is derived from its natural key, so the same thing asserted twice has the same id:
 *
 * | kind              | id                                                  |
 * |-------------------|-----------------------------------------------------|
 * | product           | `product:<productId>`                               |
 * | product-version   | `product-version:<productId>@<version>`             |
 * | repository        | `repository:<host>/<owner>/<name>`                  |
 * | capability        | `capability:<name>` or `capability:<name>@<version>`|
 * | integration       | `integration:<integrationId>`                       |
 * | release           | `release:<host>/<owner>/<name>@<tag>`               |
 * | workflow          | `workflow:<host>/<owner>/<name>#<workflowId>`       |
 * | build             | `build:<ledger>/<releaseId>`                        |
 * | deployment        | `deployment:<ledger>/<deploymentId>`                |
 * | host              | `host:<name>`                                       |
 * | runtime           | `runtime:<host>/<type>/<name>`                      |
 * | route             | `route:<host>/<router>/<name>`                      |
 * | relationship      | `relationship:<type>:<digest16 of [from, to]>`      |
 *
 * An ecosystem event is referenced, never stored, as `event:<productId>:<eventId>` (the `boundry.event/1` identity
 * `(product.id, id)`).
 */
const hostName = (id) => String(id).slice('host:'.length);
const repositoryPath = (id) => String(id).slice('repository:'.length);

export function registryIdOf(document) {
  switch (document?.kind) {
    case 'product': return `product:${document.productId}`;
    case 'product-version': return `product-version:${document.productId}@${document.version}`;
    case 'repository': return `repository:${document.host}/${document.owner}/${document.name}`;
    case 'capability': return `capability:${document.name}${document.version !== undefined ? `@${document.version}` : ''}`;
    case 'integration': return `integration:${document.integrationId}`;
    case 'release': return `release:${repositoryPath(document.repository)}@${document.tag}`;
    case 'workflow': return `workflow:${repositoryPath(document.repository)}#${document.workflowId}`;
    case 'build': return `build:${document.ledger}/${document.releaseId}`;
    case 'deployment': return `deployment:${document.ledger}/${document.deploymentId}`;
    case 'host': return `host:${document.name}`;
    case 'runtime': return `runtime:${hostName(document.host)}/${document.type}/${document.name}`;
    case 'route': return `route:${hostName(document.host)}/${document.router}/${document.name}`;
    case 'datastore': return `datastore:${hostName(document.host)}/${document.name}`;
    case 'config-store': return `config-store:${hostName(document.host)}/${document.name}`;
    case 'hosted-app': return `hosted-app:${hostName(document.host)}/${document.name}`;
    case 'recovery': return `recovery:${hostName(document.host)}/${document.name}`;
    case 'relationship': return `relationship:${document.type}:${digestOf([document.from, document.to]).slice('sha256:'.length, 'sha256:'.length + 16)}`;
    default: return null;
  }
}

export const eventReference = (productId, eventId) => `event:${productId}:${eventId}`;

/** The kind a registry or event reference id names, from its prefix; null when the prefix is unknown. */
export function kindOfId(id) {
  if (typeof id !== 'string') return null;
  const prefix = id.slice(0, id.indexOf(':'));
  return KINDS.includes(prefix) || prefix === 'event' ? prefix : null;
}

/** Structural check of a registry id or an event reference. The store checks that referenced records exist. */
export function isRegistryId(id, kinds = [...KINDS, 'event']) {
  if (typeof id !== 'string' || id.length > 512) return false;
  const kind = kindOfId(id);
  if (!kind || !kinds.includes(kind)) return false;
  const rest = id.slice(kind.length + 1);
  switch (kind) {
    case 'product': return PRODUCT_ID.test(rest);
    case 'product-version': {
      const at = rest.indexOf('@');
      return at > 0 && PRODUCT_ID.test(rest.slice(0, at)) && VERSION.test(rest.slice(at + 1)) && rest.length - at - 1 <= LIMITS.version;
    }
    case 'repository': {
      const parts = rest.split('/');
      return parts.length === 3 && REPOSITORY_HOSTS.includes(parts[0]) && REPOSITORY_SEGMENT.test(parts[1]) && REPOSITORY_SEGMENT.test(parts[2]);
    }
    case 'capability': {
      const at = rest.indexOf('@');
      const name = at === -1 ? rest : rest.slice(0, at);
      return CAPABILITY_NAME.test(name) && name.length <= LIMITS.identifier && (at === -1 || /^[1-9][0-9]*$/.test(rest.slice(at + 1)));
    }
    case 'integration': return SLUG.test(rest);
    case 'release': {
      const at = rest.indexOf('@');
      return at > 0 && isRegistryId(`repository:${rest.slice(0, at)}`, ['repository']) && VERSION.test(rest.slice(at + 1)) && rest.length - at - 1 <= LIMITS.tag;
    }
    case 'workflow': {
      const at = rest.lastIndexOf('#');
      return at > 0 && isRegistryId(`repository:${rest.slice(0, at)}`, ['repository']) && /^[1-9][0-9]*$/.test(rest.slice(at + 1));
    }
    case 'build':
    case 'deployment': {
      const slash = rest.indexOf('/');
      return slash > 0 && SLUG.test(rest.slice(0, slash)) && IDENTIFIER.test(rest.slice(slash + 1)) && rest.length - slash - 1 <= LIMITS.identifier;
    }
    case 'host': return SLUG.test(rest);
    case 'recovery': {
      const [host, stage, ...more] = rest.split('/');
      return SLUG.test(host) && RECOVERY_STAGES.includes(stage) && more.length === 0;
    }
    case 'datastore':
    case 'config-store':
    case 'hosted-app': {
      const [host, name, ...more] = rest.split('/');
      return SLUG.test(host) && SLUG.test(name ?? '') && more.length === 0;
    }
    case 'runtime':
    case 'route': {
      const [host, scope, ...name] = rest.split('/');
      return SLUG.test(host) && (kind === 'route' ? SLUG.test(scope ?? '') : RUNTIME_TYPES.includes(scope)) && name.length === 1 && RUNTIME_NAME.test(name[0]);
    }
    case 'relationship': {
      const sep = rest.indexOf(':');
      return sep > 0 && Object.hasOwn(RELATIONSHIP_TYPES, rest.slice(0, sep)) && /^[0-9a-f]{16}$/.test(rest.slice(sep + 1));
    }
    case 'event': {
      const sep = rest.indexOf(':');
      if (sep <= 0) return false;
      const eventId = rest.slice(sep + 1);
      return PRODUCT_ID.test(rest.slice(0, sep)) && eventId.length >= 8 && eventId.length <= LIMITS.identifier && IDENTIFIER.test(eventId);
    }
    default: return false;
  }
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Validator                                                                                                          */
/* ------------------------------------------------------------------------------------------------------------------ */

class Checker {
  issues = [];
  add(code, pointer, message) {
    if (!this.issues.some((i) => i.code === code && i.pointer === pointer)) this.issues.push({ code, pointer, message });
  }
  object(value, pointer, allowed, required) {
    if (!PLAIN(value)) {
      this.add('registry.type', pointer, 'must be an object');
      return false;
    }
    for (const key of Object.keys(value)) if (!allowed.includes(key)) this.add('registry.field.unknown', `${pointer}/${esc(key)}`, `is not a member of ${REGISTRY_SCHEMA}`);
    for (const key of required) if (value[key] === undefined) this.add('registry.field.required', `${pointer}/${esc(key)}`, 'is required');
    return true;
  }
  pattern(value, pointer, regex, max, code, message) {
    if (value === undefined) return false;
    if (typeof value !== 'string' || value.length === 0 || value.length > max || !regex.test(value)) {
      this.add(code, pointer, message);
      return false;
    }
    return true;
  }
  label(value, pointer, max = LIMITS.label) {
    if (value === undefined) return false;
    if (typeof value !== 'string' || value.length === 0 || value.length > max || CONTROL.test(value)) {
      this.add('registry.label.invalid', pointer, `must be a single-line string of 1-${max} characters`);
      return false;
    }
    return true;
  }
  identifier(value, pointer, min = 1) {
    if (value === undefined) return false;
    if (typeof value !== 'string' || value.length < min || value.length > LIMITS.identifier || !IDENTIFIER.test(value)) {
      this.add('registry.identifier.invalid', pointer, `must be ${min}-${LIMITS.identifier} characters of [A-Za-z0-9_.:-]`);
      return false;
    }
    return true;
  }
  version(value, pointer) {
    return this.pattern(value, pointer, VERSION, LIMITS.version, 'registry.version.invalid', `must be 1-${LIMITS.version} characters without whitespace`);
  }
  timestamp(value, pointer) {
    if (value === undefined) return false;
    if (typeof value !== 'string' || !TIMESTAMP.test(value) || Number.isNaN(Date.parse(value))) {
      this.add('registry.timestamp.invalid', pointer, 'must be an RFC 3339 date-time with a time zone');
      return false;
    }
    return true;
  }
  oneOf(value, pointer, allowed) {
    if (value === undefined) return false;
    if (typeof value !== 'string' || !allowed.includes(value)) {
      this.add('registry.enum.invalid', pointer, `must be one of: ${allowed.join(', ')}`);
      return false;
    }
    return true;
  }
  integer(value, pointer, min = 0) {
    if (value === undefined) return false;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) {
      this.add('registry.integer.invalid', pointer, `must be an integer >= ${min}`);
      return false;
    }
    return true;
  }
  boolean(value, pointer) {
    if (value !== undefined && typeof value !== 'boolean') this.add('registry.type', pointer, 'must be a boolean');
  }
  url(value, pointer) {
    return this.pattern(value, pointer, HTTPS_URL, LIMITS.locator, 'registry.url.invalid', 'must be an https URL');
  }
  registryId(value, pointer, kinds) {
    if (value === undefined) return false;
    if (!isRegistryId(value, kinds)) {
      this.add('registry.reference.invalid', pointer, `must be a registry id of kind ${kinds.join(' | ')}`);
      return false;
    }
    return true;
  }
}

const COMMON = ['schema', 'kind', 'id', 'provenance'];

/** Members and checks per kind. Everything a document may carry is listed; nothing else is accepted. */
const ENTITIES = {
  product: {
    members: ['productId', 'name', 'summary', 'category', 'homepage', 'status'],
    required: ['productId', 'name'],
    check(c, d) {
      c.pattern(d.productId, '/productId', PRODUCT_ID, 64, 'registry.product.invalid', 'must be a lowercase product id such as feltdb or appport-services');
      c.label(d.name, '/name');
      c.label(d.summary, '/summary', LIMITS.summary);
      c.label(d.category, '/category');
      c.url(d.homepage, '/homepage');
      c.oneOf(d.status, '/status', PRODUCT_STATUSES);
    },
  },
  'product-version': {
    members: ['productId', 'version', 'releasedAt', 'channel', 'packages'],
    required: ['productId', 'version'],
    check(c, d) {
      c.pattern(d.productId, '/productId', PRODUCT_ID, 64, 'registry.product.invalid', 'must be a lowercase product id such as feltdb or appport-services');
      c.version(d.version, '/version');
      c.timestamp(d.releasedAt, '/releasedAt');
      c.oneOf(d.channel, '/channel', RELEASE_CHANNELS);
      if (d.packages !== undefined) {
        if (!Array.isArray(d.packages) || d.packages.length === 0 || d.packages.length > LIMITS.packages) c.add('registry.array.invalid', '/packages', `must be an array of 1-${LIMITS.packages} packages`);
        else d.packages.forEach((p, i) => {
          if (!c.object(p, `/packages/${i}`, ['registry', 'name', 'version'], ['registry', 'name', 'version'])) return;
          c.oneOf(p.registry, `/packages/${i}/registry`, PACKAGE_REGISTRIES);
          c.pattern(p.name, `/packages/${i}/name`, /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/, 214, 'registry.package.invalid', 'must be a package name');
          c.version(p.version, `/packages/${i}/version`);
        });
      }
    },
  },
  repository: {
    // `hostId` is the host's own stable id: what lets a rename be one repository (`currentName`), not two.
    members: ['host', 'owner', 'name', 'defaultBranch', 'visibility', 'archived', 'hostId', 'currentName', 'ownerType'],
    required: ['host', 'owner', 'name'],
    check(c, d) {
      c.oneOf(d.host, '/host', REPOSITORY_HOSTS);
      c.pattern(d.owner, '/owner', REPOSITORY_SEGMENT, 100, 'registry.repository.invalid', 'must be a repository owner');
      c.pattern(d.name, '/name', REPOSITORY_SEGMENT, 100, 'registry.repository.invalid', 'must be a repository name');
      c.label(d.defaultBranch, '/defaultBranch');
      c.oneOf(d.visibility, '/visibility', REPOSITORY_VISIBILITIES);
      c.boolean(d.archived, '/archived');
      c.integer(d.hostId, '/hostId', 1);
      c.oneOf(d.ownerType, '/ownerType', OWNER_TYPES);
      c.pattern(d.currentName, '/currentName', REPOSITORY_FULL_NAME, 201, 'registry.repository.invalid', 'must be owner/name');
    },
  },
  release: {
    members: ['repository', 'tag', 'source', 'commit', 'publishedAt', 'prerelease'],
    required: ['repository', 'tag', 'source'],
    check(c, d) {
      c.registryId(d.repository, '/repository', ['repository']);
      c.pattern(d.tag, '/tag', VERSION, LIMITS.tag, 'registry.version.invalid', 'must be a tag name without whitespace');
      c.oneOf(d.source, '/source', RELEASE_SOURCES);
      c.pattern(d.commit, '/commit', COMMIT, 64, 'registry.commit.invalid', 'must be a hexadecimal commit id');
      c.timestamp(d.publishedAt, '/publishedAt');
      c.boolean(d.prerelease, '/prerelease');
    },
  },
  workflow: {
    members: ['repository', 'workflowId', 'name', 'path', 'run'],
    required: ['repository', 'workflowId', 'name'],
    check(c, d) {
      c.registryId(d.repository, '/repository', ['repository']);
      c.integer(d.workflowId, '/workflowId', 1);
      c.label(d.name, '/name');
      c.label(d.path, '/path');
      // The latest run on the default branch when the source was read. Absent: none was found, which is not a failure.
      const run = d.run;
      if (run !== undefined && c.object(run, '/run', ['runId', 'status', 'conclusion', 'commit', 'branch', 'startedAt', 'updatedAt', 'url'], ['runId', 'status', 'commit', 'url'])) {
        c.integer(run.runId, '/run/runId', 1);
        c.oneOf(run.status, '/run/status', RUN_STATUSES);
        c.oneOf(run.conclusion, '/run/conclusion', RUN_CONCLUSIONS);
        c.pattern(run.commit, '/run/commit', COMMIT, 64, 'registry.commit.invalid', 'must be a hexadecimal commit id');
        c.label(run.branch, '/run/branch');
        c.timestamp(run.startedAt, '/run/startedAt');
        c.timestamp(run.updatedAt, '/run/updatedAt');
        c.url(run.url, '/run/url');
      }
    },
  },
  capability: {
    members: ['name', 'version', 'summary'],
    required: ['name'],
    check(c, d) {
      c.pattern(d.name, '/name', CAPABILITY_NAME, LIMITS.identifier, 'registry.capability.invalid', 'must be a namespaced capability name such as invoices.create');
      c.integer(d.version, '/version', 1);
      c.label(d.summary, '/summary', LIMITS.summary);
    },
  },
  integration: {
    members: ['integrationId', 'name', 'integrationKind', 'boundary', 'principal', 'contact'],
    required: ['integrationId', 'name', 'integrationKind', 'boundary'],
    check(c, d) {
      c.pattern(d.integrationId, '/integrationId', SLUG, 64, 'registry.integration.invalid', 'must be a lowercase slug');
      c.label(d.name, '/name');
      c.oneOf(d.integrationKind, '/integrationKind', INTEGRATION_KINDS);
      if (d.boundary !== undefined && c.object(d.boundary, '/boundary', ['mode', 'scopes', 'note'], ['mode', 'scopes'])) {
        c.oneOf(d.boundary.mode, '/boundary/mode', ACCESS_MODES);
        if (d.boundary.scopes !== undefined) {
          if (!Array.isArray(d.boundary.scopes) || d.boundary.scopes.length === 0 || d.boundary.scopes.length > LIMITS.scopes || new Set(d.boundary.scopes).size !== d.boundary.scopes.length) c.add('registry.array.invalid', '/boundary/scopes', `must be an array of 1-${LIMITS.scopes} distinct scopes`);
          else d.boundary.scopes.forEach((s, i) => c.pattern(s, `/boundary/scopes/${i}`, SCOPE, 64, 'registry.scope.invalid', 'must be a scope label such as repository:read'));
        }
        c.label(d.boundary.note, '/boundary/note', LIMITS.summary);
      }
      if (d.principal !== undefined && c.object(d.principal, '/principal', ['type', 'id'], ['type', 'id'])) {
        c.oneOf(d.principal.type, '/principal/type', PRINCIPAL_TYPES);
        c.identifier(d.principal.id, '/principal/id');
      }
      c.label(d.contact, '/contact');
    },
  },
};

const ledgerCommon = (c, d) => {
  c.registryId(d.repository, '/repository', ['repository']);
  c.pattern(d.ledger, '/ledger', SLUG, 64, 'registry.ledger.invalid', 'must name the ledger, such as boundry-ci');
  c.identifier(d.releaseId, '/releaseId');
};

ENTITIES.build = {
  members: ['repository', 'ledger', 'releaseId', 'commit', 'artifacts'],
  required: ['repository', 'ledger', 'releaseId', 'commit', 'artifacts'],
  check(c, d) {
    ledgerCommon(c, d);
    c.pattern(d.commit, '/commit', COMMIT, 64, 'registry.commit.invalid', 'must be a hexadecimal commit id');
    if (d.artifacts === undefined) return;
    if (!Array.isArray(d.artifacts) || d.artifacts.length === 0 || d.artifacts.length > LIMITS.packages) c.add('registry.array.invalid', '/artifacts', `must be an array of 1-${LIMITS.packages} artifacts`);
    else d.artifacts.forEach((a, i) => {
      if (!c.object(a, `/artifacts/${i}`, ['name', 'image', 'digest'], ['name', 'image', 'digest'])) return;
      c.identifier(a.name, `/artifacts/${i}/name`);
      c.label(a.image, `/artifacts/${i}/image`, LIMITS.locator);
      c.pattern(a.digest, `/artifacts/${i}/digest`, DIGEST, 71, 'registry.digest.invalid', 'must be a sha256 digest');
    });
  },
};

ENTITIES.deployment = {
  members: ['repository', 'ledger', 'deploymentId', 'releaseId', 'target', 'outcome', 'startedAt', 'finishedAt', 'previousReleaseId', 'restoredReleaseId', 'manualRollback', 'failedChecks', 'entries'],
  required: ['repository', 'ledger', 'deploymentId', 'releaseId', 'target', 'outcome', 'startedAt', 'entries'],
  check(c, d) {
    ledgerCommon(c, d);
    c.identifier(d.deploymentId, '/deploymentId');
    c.oneOf(d.outcome, '/outcome', DEPLOYMENT_OUTCOMES);
    c.timestamp(d.startedAt, '/startedAt');
    c.timestamp(d.finishedAt, '/finishedAt');
    if (d.previousReleaseId !== undefined) c.identifier(d.previousReleaseId, '/previousReleaseId');
    if (d.restoredReleaseId !== undefined) c.identifier(d.restoredReleaseId, '/restoredReleaseId');
    c.boolean(d.manualRollback, '/manualRollback');
    if (d.failedChecks !== undefined) {
      if (!Array.isArray(d.failedChecks) || d.failedChecks.length > 32) c.add('registry.array.invalid', '/failedChecks', 'must be an array of at most 32 check names');
      else d.failedChecks.forEach((n, i) => c.label(n, `/failedChecks/${i}`));
    }
    if (d.target !== undefined && c.object(d.target, '/target', ['host', 'service'], ['host', 'service'])) {
      c.identifier(d.target.host, '/target/host');
      c.identifier(d.target.service, '/target/service');
    }
    // Where in the ledger this came from, so the statement can be checked against it.
    if (d.entries !== undefined && c.object(d.entries, '/entries', ['firstSeq', 'lastSeq', 'lastHash'], ['firstSeq', 'lastSeq', 'lastHash'])) {
      c.integer(d.entries.firstSeq, '/entries/firstSeq', 1);
      c.integer(d.entries.lastSeq, '/entries/lastSeq', 1);
      c.pattern(d.entries.lastHash, '/entries/lastHash', /^[0-9a-f]{64}$/, 64, 'registry.digest.invalid', 'must be a sha256 hex digest');
    }
  },
};

ENTITIES.host = {
  members: ['name', 'os', 'kernel', 'arch', 'cpus', 'memoryBytes'],
  required: ['name'],
  check(c, d) {
    c.pattern(d.name, '/name', SLUG, 64, 'registry.host.invalid', 'must be a lowercase host name');
    c.label(d.os, '/os');
    c.label(d.kernel, '/kernel');
    c.label(d.arch, '/arch');
    c.integer(d.cpus, '/cpus', 1);
    c.integer(d.memoryBytes, '/memoryBytes', 1);
  },
};

ENTITIES.datastore = {
  members: ['host', 'name', 'ready', 'bytes', 'auditBytes'],
  required: ['host', 'name', 'ready'],
  check(c, d) {
    c.registryId(d.host, '/host', ['host']);
    c.pattern(d.name, '/name', SLUG, LIMITS.identifier, 'registry.datastore.invalid', 'must be a database name');
    c.boolean(d.ready, '/ready');
    for (const count of ['bytes', 'auditBytes']) c.integer(d[count], `/${count}`, 0);
  },
};

ENTITIES['hosted-app'] = {
  members: ['host', 'name', 'state'],
  required: ['host', 'name', 'state'],
  check(c, d) {
    c.registryId(d.host, '/host', ['host']);
    c.pattern(d.name, '/name', SLUG, LIMITS.identifier, 'registry.hosted-app.invalid', 'must be an application name');
    c.oneOf(d.state, '/state', ['running', 'stopped']);
  },
};

ENTITIES['config-store'] = {
  members: ['host', 'name', 'values', 'secrets', 'others'],
  required: ['host', 'name', 'values', 'secrets'],
  check(c, d) {
    c.registryId(d.host, '/host', ['host']);
    c.pattern(d.name, '/name', SLUG, LIMITS.identifier, 'registry.config-store.invalid', 'must be a store name');
    for (const count of ['values', 'secrets', 'others']) c.integer(d[count], `/${count}`, 0);
  },
};

ENTITIES.recovery = {
  members: ['host', 'name', 'outcome', 'performedAt', 'stamp', 'bytes', 'seconds', 'items', 'failed', 'verified', 'booted', 'files', 'copy', 'secretsIncluded'],
  required: ['host', 'name', 'outcome', 'performedAt'],
  check(c, d) {
    c.registryId(d.host, '/host', ['host']);
    c.oneOf(d.name, '/name', RECOVERY_STAGES);
    c.oneOf(d.outcome, '/outcome', ['succeeded', 'failed']);
    c.timestamp(d.performedAt, '/performedAt');
    c.label(d.stamp, '/stamp');
    for (const count of ['bytes', 'seconds', 'items', 'verified', 'booted', 'files']) c.integer(d[count], `/${count}`, 0);
    if (d.failed !== undefined) {
      if (!Array.isArray(d.failed) || d.failed.length > 64) c.add('registry.array.invalid', '/failed', 'must be an array of at most 64 names');
      else d.failed.forEach((n, i) => c.label(n, `/failed/${i}`));
    }
    if (d.copy !== undefined) c.oneOf(d.copy, '/copy', ['local', 'offsite']);
    c.boolean(d.secretsIncluded, '/secretsIncluded');
  },
};

ENTITIES.runtime = {
  members: ['host', 'type', 'name', 'state', 'health', 'healthCheck', 'healthFailure', 'restartCount', 'startedAt', 'image', 'imageId', 'configDigest', 'commit', 'project', 'ports'],
  required: ['host', 'type', 'name', 'state'],
  check(c, d) {
    c.registryId(d.host, '/host', ['host']);
    c.oneOf(d.type, '/type', RUNTIME_TYPES);
    c.pattern(d.name, '/name', RUNTIME_NAME, LIMITS.identifier, 'registry.runtime.invalid', 'must be a container or unit name');
    c.oneOf(d.state, '/state', RUNTIME_STATES);
    c.oneOf(d.health, '/health', RUNTIME_HEALTH);
    c.integer(d.restartCount, '/restartCount', 0);
    c.timestamp(d.startedAt, '/startedAt');
    c.label(d.image, '/image', LIMITS.locator);
    c.pattern(d.imageId, '/imageId', DIGEST, 71, 'registry.digest.invalid', 'must be a sha256 digest');
    // The image's config digest: what a build that pins images by configuration records. `imageId` is what the engine
    // calls the image, which on a containerd image store is the manifest digest instead.
    c.pattern(d.configDigest, '/configDigest', DIGEST, 71, 'registry.digest.invalid', 'must be a sha256 digest');
    // What the health result tested, so it is not read as more than it is. Never the command itself.
    if (d.healthCheck !== undefined) {
      const check = d.healthCheck;
      if (check === null || typeof check !== 'object' || Array.isArray(check) || Object.keys(check).some((k) => k !== 'kind' && k !== 'path') || !['http', 'command'].includes(check.kind)) {
        c.add('registry.field.invalid', '/healthCheck', 'must be { kind: http | command, path? }');
      } else c.label(check.path, '/healthCheck/path', LIMITS.locator);
    }
    if (d.healthFailure !== undefined) c.oneOf(d.healthFailure, '/healthFailure', ['timeout', 'failed']);
    // Only what the artifact itself states (an image revision label), never a guess from its tag.
    c.pattern(d.commit, '/commit', COMMIT, 64, 'registry.commit.invalid', 'must be a hexadecimal commit id');
    c.label(d.project, '/project');
    if (d.ports !== undefined) {
      if (!Array.isArray(d.ports) || d.ports.length > 32) c.add('registry.array.invalid', '/ports', 'must be an array of at most 32 published ports');
      else d.ports.forEach((p, i) => c.integer(p, `/ports/${i}`, 1));
    }
  },
};

ENTITIES.route = {
  members: ['host', 'router', 'name', 'enabled', 'domains', 'path', 'upstreams', 'health', 'https', 'certificates'],
  required: ['host', 'router', 'name', 'enabled', 'domains'],
  check(c, d) {
    c.registryId(d.host, '/host', ['host']);
    c.pattern(d.router, '/router', SLUG, 64, 'registry.route.invalid', 'must name the router, such as edge');
    c.pattern(d.name, '/name', RUNTIME_NAME, LIMITS.identifier, 'registry.route.invalid', 'must be a route name');
    c.boolean(d.enabled, '/enabled');
    c.label(d.path, '/path');
    const array = (value, pointer, max, each) => {
      if (value === undefined) return;
      if (!Array.isArray(value) || value.length > max) c.add('registry.array.invalid', pointer, `must be an array of at most ${max} items`);
      else value.forEach((v, i) => each(v, `${pointer}/${i}`));
    };
    array(d.domains, '/domains', 32, (v, p) => c.label(v, p));
    array(d.upstreams, '/upstreams', 16, (u, p) => {
      if (!c.object(u, p, ['url', 'check', 'healthy'], ['url'])) return;
      c.label(u.url, `${p}/url`, LIMITS.locator);
      c.label(u.check, `${p}/check`);
      c.boolean(u.healthy, `${p}/healthy`);
    });
    c.oneOf(d.health, '/health', ROUTE_HEALTH);
    c.oneOf(d.https, '/https', ['ok', 'off', 'pending', 'failed']);
    array(d.certificates, '/certificates', 32, (cert, p) => {
      if (!c.object(cert, p, ['domain', 'state', 'issuer', 'notAfter'], ['domain', 'state'])) return;
      c.label(cert.domain, `${p}/domain`);
      c.oneOf(cert.state, `${p}/state`, CERTIFICATE_STATES);
      c.label(cert.issuer, `${p}/issuer`);
      c.timestamp(cert.notAfter, `${p}/notAfter`);
    });
  },
};

/**
 * Attribute checks, by attribute name. The name is global across relationship types, so a name means one thing
 * everywhere: `status` is a registration status (an entity's own `/status` is checked by its kind, not here).
 */
const ATTRIBUTE_CHECKS = {
  role: (c, v, p) => c.oneOf(v, p, REPOSITORY_ROLES),
  tag: (c, v, p) => c.version(v, p),
  commit: (c, v, p) => c.pattern(v, p, COMMIT, 64, 'registry.commit.invalid', 'must be a hexadecimal commit id'),
  url: (c, v, p) => c.url(v, p),
  mechanism: (c, v, p) => c.oneOf(v, p, FEEDBACK_INTEGRATION_MECHANISMS),
  mode: (c, v, p) => c.oneOf(v, p, ACCESS_MODES),
  eventType: (c, v, p) => c.pattern(v, p, EVENT_TYPE, 64, 'registry.event-type.invalid', 'must be a dotted event type such as product.released (the vocabulary is boundry.event/1)'),
  occurredAt: (c, v, p) => c.timestamp(v, p),
  scope: (c, v, p) => c.oneOf(v, p, DEPENDENCY_SCOPES),
  status: (c, v, p) => c.oneOf(v, p, REGISTRATION_STATUSES),
  method: (c, v, p) => c.oneOf(v, p, VERIFICATION_METHODS),
  lastVerifiedAt: (c, v, p) => c.timestamp(v, p),
  publisher: (c, v, p) => c.pattern(v, p, PUBLISHER_ID, 32, 'registry.publisher.invalid', 'must be a publisher id issued by this registry'),
};

function checkRelationship(c, d) {
  if (!c.oneOf(d.type, '/type', Object.keys(RELATIONSHIP_TYPES))) return;
  const spec = RELATIONSHIP_TYPES[d.type];
  c.registryId(d.from, '/from', spec.from);
  c.registryId(d.to, '/to', spec.to);
  if (d.from !== undefined && d.from === d.to) c.add('registry.relationship.reflexive', '/to', 'must differ from /from');
  if (d.attributes === undefined) {
    if (spec.required?.length) c.add('registry.field.required', '/attributes', `is required for ${d.type}`);
    return;
  }
  if (!c.object(d.attributes, '/attributes', spec.attributes, spec.required ?? [])) return;
  for (const [name, value] of Object.entries(d.attributes)) if (spec.attributes.includes(name)) ATTRIBUTE_CHECKS[name](c, value, `/attributes/${name}`);
}

function checkProvenance(c, p) {
  if (!c.object(p, '/provenance', ['kind', 'source', 'assertedBy', 'observedAt', 'recordedAt'], ['kind', 'source', 'assertedBy', 'observedAt'])) return;
  if (p.recordedAt !== undefined) c.add('registry.provenance.recorded-at.reserved', '/provenance/recordedAt', 'is set by the registry when it records the document');
  const kindOk = c.oneOf(p.kind, '/provenance/kind', PROVENANCE_KINDS);
  if (p.source !== undefined && c.object(p.source, '/provenance/source', ['system', 'locator'], ['system'])) {
    const systemOk = c.oneOf(p.source.system, '/provenance/source/system', SOURCE_SYSTEMS);
    if (p.source.locator !== undefined) c.label(p.source.locator, '/provenance/source/locator', LIMITS.locator);
    if (kindOk && systemOk && p.kind === 'reference') {
      if (!AUTHORITY_SYSTEMS.includes(p.source.system)) c.add('registry.provenance.authority', '/provenance/source/system', `a reference must point at an authority: ${AUTHORITY_SYSTEMS.join(', ')}`);
      if (p.source.locator === undefined) c.add('registry.field.required', '/provenance/source/locator', 'a reference must say where in the authority it points');
    }
  }
  if (p.assertedBy !== undefined && c.object(p.assertedBy, '/provenance/assertedBy', ['type', 'id'], ['type', 'id'])) {
    c.oneOf(p.assertedBy.type, '/provenance/assertedBy/type', ASSERTER_TYPES);
    c.identifier(p.assertedBy.id, '/provenance/assertedBy/id');
  }
  c.timestamp(p.observedAt, '/provenance/observedAt');
}

/**
 * Validates one registry document. Returns `{ ok: true, value, id }` (`value` is the document with its derived `id`
 * filled in) or `{ ok: false, issues }`. `now` bounds how far in the future `observedAt` may be (default 300 s, as
 * `boundry.event/1` bounds `occurredAt`).
 */
export function validateDocument(document, { now = new Date(), maxSkewSeconds = 300 } = {}) {
  const c = new Checker();
  if (!PLAIN(document)) {
    c.add('registry.type', '', 'must be an object');
    return { ok: false, issues: c.issues };
  }
  if (document.schema === undefined) c.add('registry.schema.required', '/schema', 'is required');
  else if (!SUPPORTED_REGISTRY_SCHEMAS.includes(document.schema)) {
    c.add(/^boundry\.registry\/[1-9][0-9]*$/.test(String(document.schema)) ? 'registry.schema.unsupported' : 'registry.schema.invalid', '/schema', `supported: ${SUPPORTED_REGISTRY_SCHEMAS.join(', ')}`);
  }
  if (c.issues.length) return { ok: false, issues: c.issues };
  try {
    if (utf8(canonicalize(document)) > LIMITS.documentBytes) c.add('registry.too-large', '', `must be at most ${LIMITS.documentBytes} bytes of canonical JSON`);
  } catch {
    c.add('registry.json.invalid', '', 'must be JSON with finite numbers');
  }
  if (!c.oneOf(document.kind, '/kind', KINDS)) {
    if (document.kind === undefined) c.add('registry.field.required', '/kind', 'is required');
    return { ok: false, issues: c.issues };
  }
  const spec = document.kind === RELATIONSHIP_KIND
    ? { members: ['type', 'from', 'to', 'attributes'], required: ['type', 'from', 'to'], check: checkRelationship }
    : ENTITIES[document.kind];
  c.object(document, '', [...COMMON, ...spec.members], ['schema', 'kind', 'provenance', ...spec.required]);
  spec.check(c, document);
  if (document.provenance !== undefined) checkProvenance(c, document.provenance);
  if (typeof document.provenance?.observedAt === 'string' && TIMESTAMP.test(document.provenance.observedAt) && Date.parse(document.provenance.observedAt) - now.getTime() > maxSkewSeconds * 1000) {
    c.add('registry.observed-at.future', '/provenance/observedAt', `is more than ${maxSkewSeconds}s in the future`);
  }

  // Credential floor (appport.feedback/1 §5.5): the registry holds identities, never secrets. Never echoes the value.
  for (const [pointer, text] of strings(document)) {
    for (const id of detectSensitive(text)) c.add('registry.sensitive-content', pointer, `appears to contain a credential (${id})`);
  }

  if (c.issues.length) return { ok: false, issues: c.issues };
  const id = registryIdOf(document);
  if (document.id !== undefined && document.id !== id) {
    c.add('registry.id.mismatch', '/id', 'must be the id derived from the document, or absent');
    return { ok: false, issues: c.issues };
  }
  return { ok: true, id, value: { ...document, id } };
}

function* strings(value, pointer = '') {
  if (typeof value === 'string') yield [pointer, value];
  else if (Array.isArray(value)) for (let i = 0; i < value.length; i += 1) yield* strings(value[i], `${pointer}/${i}`);
  else if (PLAIN(value)) for (const [k, v] of Object.entries(value)) {
    yield [`${pointer}/${esc(k)}`, k];
    yield* strings(v, `${pointer}/${esc(k)}`);
  }
}

/**
 * Canonical digest of a document as asserted (RFC 8785 + SHA-256 through `@appport/protocol`, as `boundry.event/1`
 * digests events). `provenance.recordedAt` is excluded: it is the registry's clock, not part of the assertion.
 */
export function documentDigest(document) {
  const { provenance, ...rest } = document;
  const { recordedAt, ...assertion } = provenance ?? {};
  return digestOf({ ...rest, id: registryIdOf(document), provenance: assertion });
}

/**
 * Digest of what a document *says*, without when it was said: `documentDigest` minus `provenance.observedAt` (and the
 * registry's `recordedAt`). Two observations of the same facts at different times share it, so a collector that re-reads
 * an unchanged authority confirms the current record instead of revising it.
 */
export function assertionDigest(document) {
  const { provenance, ...rest } = document;
  const { recordedAt, observedAt, ...assertion } = provenance ?? {};
  return digestOf({ ...rest, id: registryIdOf(document), provenance: assertion });
}

/**
 * The registry id a document speaks about, and therefore who may submit and read it: its `from` for a relationship, its
 * repository for a release, workflow, build or deployment, its host for a runtime or route, and otherwise itself.
 */
export function subjectOf(document) {
  if (document?.kind === RELATIONSHIP_KIND) return document.from;
  if (REPOSITORY_SCOPED_KINDS.includes(document?.kind)) return document.repository;
  if (HOST_SCOPED_KINDS.includes(document?.kind)) return document.host;
  return registryIdOf(document);
}
