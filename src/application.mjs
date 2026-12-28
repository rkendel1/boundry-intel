/**
 * The Boundry Intel FeltDB application: one state contract over every collection this system owns.
 *
 * FeltDB governs a store with exactly one application contract — evolving a second is refused
 * (`this store is governed by contract …; it cannot be replaced by …`), and writing a collection the active contract
 * does not declare is refused too (both verified against the local runtime, `test/integration.test.mjs`). So the
 * registry, the publisher directory and the event store are not three contracts: they are three sets of collections in
 * one application, composed here and nowhere else.
 *
 * Each module still owns what its own collections mean and declares their fields and indexes; this module only joins
 * them and names the application. That keeps one source of truth per collection and one source of truth for the
 * contract the authority enforces.
 *
 * | Collections                                     | Module               | Holds                                      |
 * |-------------------------------------------------|----------------------|--------------------------------------------|
 * | `registry_records`, `registry_revisions`        | `store.mjs`          | `boundry.registry/1` documents and history |
 * | `intel_publishers`                              | `publishers.mjs`     | publisher identities (hash only, no key)   |
 * | `intel_events`                                  | `acceptance.mjs`     | accepted `boundry.event/1` envelopes       |
 * | `knowledge_snapshots`, `knowledge_files`,       | `knowledge/store.mjs`| ingested repository snapshots and the      |
 * | `knowledge_units`                               |                      | located units extracted from them          |
 * | `knowledge_artifacts`, `knowledge_artifact_files` | `knowledge/store.mjs` | published release artifacts (evidence)   |
 * | `registry_observations`                         | `ingestion.mjs`      | every accepted registry submission         |
 * | `registry_collections`                          | `collections.mjs`    | each publisher's reports of its own runs   |
 *
 * Version 2 added the three knowledge collections; version 3 added `knowledge_artifacts` and
 * `knowledge_artifact_files` (release evidence); version 4 added `knowledge_test_runs`, `knowledge_test_results` (execution
 * evidence) and `knowledge_ingestions` (every ingestion attempt); version 5 added `registry_observations` (every
 * observation a publisher submitted to the registry); version 6 added `registry_collections` (collection run reports). Each changed nothing else: every earlier collection, field and index is
 * identical, so an earlier store evolves without rewriting a record.
 */
import { defineStateContract } from '@feltdb/core';

import { REGISTRY_COLLECTION_SPEC } from './store.mjs';
import { PUBLISHER_COLLECTION_SPEC } from './publishers.mjs';
import { EVENT_COLLECTION_SPEC } from './acceptance.mjs';
import { KNOWLEDGE_COLLECTION_SPEC } from './knowledge/store.mjs';
import { OBSERVATION_COLLECTION_SPEC } from './ingestion.mjs';
import { RUN_COLLECTION_SPEC } from './collections.mjs';

export const APPLICATION_NAME = 'boundry-intel';
export const APPLICATION_VERSION = 6;

/** Every collection of the Boundry Intel application, with the field and index declarations of its owning module. */
export const BOUNDRY_INTEL_CONTRACT = Object.freeze({
  name: APPLICATION_NAME,
  version: APPLICATION_VERSION,
  collections: Object.freeze({ ...REGISTRY_COLLECTION_SPEC, ...PUBLISHER_COLLECTION_SPEC, ...EVENT_COLLECTION_SPEC, ...KNOWLEDGE_COLLECTION_SPEC, ...OBSERVATION_COLLECTION_SPEC, ...RUN_COLLECTION_SPEC }),
});

export const boundryIntelStateContract = () => defineStateContract(BOUNDRY_INTEL_CONTRACT);

/**
 * Installs the application contract on `db`, or evolves an earlier version of it. Returns true when it installed or
 * evolved the contract now, false when the store already had this version (or a newer one). A store governed by a
 * different contract throws, because that store belongs to another application and silently taking it over would be
 * the opposite of a durable home for this data.
 */
export async function prepare(db) {
  const active = await db.stateContract.active();
  if (active && active.name === APPLICATION_NAME && active.version >= APPLICATION_VERSION) return false;
  await db.stateContract.evolve(boundryIntelStateContract());
  return true;
}
