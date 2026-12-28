/**
 * Boundry knowledge: what Boundry's own repositories contain, ingested from git by commit, kept with provenance, and
 * served as model-independent `boundry.context/1` answers. See docs/intelligence/architecture.md.
 */
export { EXTRACTOR_VERSION, extractFile, isIndexable, roleOf, identifiersOf } from './extract.mjs';
export { resolveCommit, listTree, readBlob, readBlobs, BlobReader } from './git.mjs';
export { KnowledgeStore, KNOWLEDGE_COLLECTIONS, KNOWLEDGE_COLLECTION_SPEC, repositoryIdOf, snapshotIdOf, fileKeyOf, artifactIdOf } from './store.mjs';
export { ingestArtifact, ArtifactError, gitBlobId, verifyIntegrity, untar } from './artifact.mjs';
export { recordTestRun, runAndRecordTests, parseTestEvents, cleanCommit, TestEvidenceError, REPORTER } from './tests.mjs';
export { coverageReport, mirrorState, dependencyConflicts } from './coverage.mjs';
export { satisfies } from './semver.mjs';
export { ingestRepository } from './ingest.mjs';
export { KnowledgeReader, CONTEXT_SCHEMA, RANKING, renderContext, tokenize } from './retrieve.mjs';
