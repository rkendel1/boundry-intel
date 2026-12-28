# Boundry Intelligence — architecture

Each part is marked **Built** (code and tests in this repository), **Designed** (decided, not built) or **Open**.

## 1. Thesis, made concrete

- The **authority for content is git**: a commit is the version, a blob id names exact content.
- The **authority for Boundry's derived knowledge is Boundry Intel**, on its one FeltDB application contract:
  snapshots, file maps and located units, each traceable to (repository, commit, path, lines, blob).
- **Indexes are projections**, rebuilt from stored units, never stored as truth.
- **Models are clients.** They reach knowledge through AppPort capabilities (HTTP) or the MCP projection of the same
  capabilities. No provider code exists in `src/`; provider adapters exist only in `bench/`.
- **Model output is never written back as knowledge.** Answers are graded and recorded as evaluation evidence only.

```
application / agent (any MCP or AppPort client)
        │  intel.knowledge.context | .snapshots | .source
        ▼
Boundry Intel (one process, one FeltDB contract)          ◀── git (authority for content)
  knowledge/extract   deterministic units per blob               ▲ excerpts read by blob id
  knowledge/store     knowledge_snapshots | _files | _units      │
  knowledge/ingest    incremental by blob ───────────────────────┘
  knowledge/retrieve  BM25 projection → boundry.context/1
  registry / events   (existing: identities, provenance, boundry.event/1)
        │
        ▼  (outside the service)
bench/   runner · provider adapters · training generation        (data: private boundry-knowledge repository)
```

## 2. Knowledge representation — Built

Units of kind `file`, `function`, `class`, `constant`, `type`, `export`, `test`, `section`, `package`, `script`,
`record`. A unit stores location, kind, name, a one-line signature (≤ 240 chars), a bounded derived summary (≤ 280
chars), manifest facts, documented mentions and, for code files, up to 800 distinct identifiers. It never stores file
bodies: excerpts are read from the git object at answer time, so the store cannot drift from the source and is not a
copy of it. Repository history is kept: every ingested commit stays queryable (`snapshot.status: historical`).

Not one vector database: lexical BM25 over identifier-aware tokens is measured first; embeddings are adopted only if the
same frozen benchmark shows a gain, and through FeltDB's own retrieval once released, not a second store.

## 3. Ingestion — Built

`ingestRepository(store, { dir, repository, rev, ref })`: resolve the revision; a complete snapshot of that commit by the
same extractor ⇒ `unchanged`; list the tree; keep indexable paths; units keyed by (repository, path, blob, extractor)
are reused, others extracted and stored one transaction per file; the file map, then the snapshot record **last** as the
completeness marker. A new commit re-extracts only changed blobs; an interrupted ingestion leaves no visible snapshot.

## 4. The model context interface — Built

`intel.knowledge.context`, `intel.knowledge.snapshots`, `intel.knowledge.source`: AppPort capabilities
(`effect: observation`, permission `intel.read`, typed, bounded) on the existing `/appport`, projected to MCP tools on
`/mcp`. Output is `boundry.context/1` (`schema/boundry-context-1.schema.json`); `renderContext()` gives provider-neutral
text. A model can follow up during an execution: a narrower question, or up to 200 lines of a cited file at the cited
commit. `commit` selects a historical snapshot.

## 5. Knowledge acquisition is not knowledge authority — Built (documented, implemented, tested, released); Designed (deployed)

Ingestion *acquires* knowledge: it discovers that something is written in a repository at a commit. Discovery does not
make it authoritative. Different claims need different evidence:

| Authority | Establishes | Evidence that grants it | Today |
|---|---|---|---|
| `documented` | someone claims it | a documentation section mentions it | recorded (`basis: documentation`, `mentions`) |
| `implemented` | it is in the source | a declaration or manifest fact at the commit | recorded (`basis: implementation`/`manifest`) |
| `tested` | its behaviour was checked | a recorded test run at the commit (§5.1) | **built**: `unknown` · `exists` · `named` · `executed` · `passed` · `failed` · `stale` |
| `released` | it shipped | the fact is present in a published artifact of a version (package tarball, release tag) | **built**: npm artifacts (below) |
| `deployed` | it actually runs | a probe or `boundry.event/1` from a running deployment reports that version | not recorded (`unknown`) |

**Built (ranking `boundry.authority/1`).** Every finding carries `authority: { documented, implemented, tested, released,
deployed, contradictedBy? }`.

- *Release artifacts* (`src/knowledge/artifact.mjs`, `knowledge artifact --package name@version --package-dir dir`): the
  registry's tarball is verified against its SRI integrity before a byte is read, then each shipped file is recorded by
  git blob id. `released.file` is `identical` (same bytes as the commit), `changed` (shipped, but the repository moved
  on), `compiled` (source not shipped; a shipped code file of the same name names the symbol), `absent`, or `unknown`
  (no ingested artifact covers the path). A package manifest reports whether the version it declares is published
  (`version-published` / `version-not-ingested`) and what the newest ingested artifact ships at its top level.
- *Version claims*: documentation sections record `package` + version pairs on a line (extractor `boundry.extract/2`);
  each line is checked against the manifest of the same snapshot. A line contradicts only if none of its versions is
  the manifest's. A section whose every claim contradicts is multiplied by 0.35; every contradiction relevant to a
  returned manifest is stated in `limitations` even when demotion keeps the document out of the findings.
- *Version and release questions* multiply package manifests by 1.6.
- Measured (dev set tuned, frozen set measured once): see the backlog's BI-04 entry for the numbers.

1. **Separate fields, never one score.** `unknown` (not looked for) and `no` (looked for, absent) are different.
2. **Ranking prefers the authority the question asks for.** Version, "current" and API questions prefer `implemented`
   and `released` over `documented`; a documentation claim that conflicts with an implementation fact of the same
   snapshot ranks below it, and the conflict is reported as a finding, never resolved silently.
3. **Release is checked against the artifact**, not inferred from the repository: a repository's default branch can
   hold capabilities its latest published version does not ship.
4. **Training eligibility follows authority.** Describing what *is* needs `implemented`; recommending an API to build
   with needs `released`; a behaviour claim needs `tested: passed`; `documented`-only facts are never trained as truth.
5. **Authority is recorded with its evidence** (artifact and version, test run, probe) so it can be re-checked and
   revoked.

### 5.1 Test execution evidence — Built

`tested` is never promoted from a file name. `knowledge test-run --dir <clean checkout> --repository o/n [-- args]` runs
`node --test` with a reporter (`src/knowledge/test-reporter.mjs`) that emits each test's identity as the runner gives it
(file, line, name, nesting) and its outcome, and records a run (`knowledge_test_runs`, `knowledge_test_results`) tied to
the repository, the commit of a **clean** checkout (a dirty worktree is refused; a checkout that moves during the run is
refused), the exact command, start and finish, exit code and environment (Node, platform, architecture). Results for
files not in the commit are dropped and counted.

- A test unit: its own result at the snapshot's commit (`passed`/`failed`; skipped or todo is `executed`, never passed);
  results only at other commits: `stale`; never run: `exists`.
- Anything else: the results, at the snapshot's commit, of the test files that name it (`evidence.tests.scope:
  files-naming-it`); naming is not proof a test exercises it, and the answer says so. Not named by any test: `unknown`.
- Not recorded: CI workflow conclusions (no per-test identity). They cannot make a unit `passed`.

## 6. Coverage, freshness and conflicts — Built

`intel.knowledge.coverage` (and `knowledge coverage`) reports observed facts per repository: expected (knowledge sources
configuration and registry `repository` records) or not; the current snapshot and whether its extractor is outdated;
every ingestion attempt (`knowledge_ingestions`: ingested, unchanged, failed with the error) and failures since the last
success — a failed attempt never replaces the known-good current snapshot; the configured mirror's head against the
snapshot (`current-with-mirror`, `behind-mirror` with the changed files, `diverged-from-mirror`); release artifacts and
test runs. `missing` lists expected repositories with no snapshot. `conflicts` lists dependency ranges in one current
snapshot's manifests that the version declared by that package's manifest in another current snapshot does not satisfy
(`semver.mjs`; unreadable ranges are counted, never judged).

## 7. Retrieval of process knowledge — Built (`boundry.process/1`)

Scripts state their purpose in a leading comment and are wired up through package scripts; both were invisible to
retrieval. Extractor `boundry.extract/3` takes a file's leading comment as its summary; a file with no finer unit is not
discounted; a package script that runs `node <file>` is linked to that file both ways (`evidence.runs`, `evidence.runBy`)
and found by what the file says it does; a declaration carries its file's stated purpose (`evidence.fileSummary`); the
relevance cutoff is measured without the exact-name bonus, so a symbol named in the question does not cut its own tests
and documentation. A snapshot made by an older extractor is re-extracted and replaced under compare-and-set.

## 8. Evaluation and grading — Built (`bench/`)

`bench/retrieval.mjs` measures retrieval without a model: hit@1/3/8, MRR, evidence completeness, whether the returned text
carries the supporting statement, survival under the context budget, paraphrase agreement and stability across rebuilds.
`bench/grade.mjs` (`boundry.grade/2`) grades what an answer may claim, as separate dimensions: correctness (the task's
facts), unsupported claims (invented values a task declares absent; tests-passed and deployed claims; categorical
deployment/test statements, either way, with no cited file), abstention (a correct outcome where the truth is unknown,
in any wording), attribution (fabricated paths; evidence cited) and conflict disclosure. Negation and conditionals are
judged per clause. `bench/regrade.mjs` re-applies it to stored answers. Its agreement with hand-adjudicated answers,
including on answers it was not developed on, is recorded with the evaluation records; it is a deterministic aid with
known gaps (an invention is caught only where a task declares it; filenames offered as suggestions can count as
invalid citations), not a substitute for review.

## 9. Training pipeline — Designed (data generation Built)

Baseline unmodified models with and without knowledge first; then a deterministic, source-validated dataset
(`training-dataset-spec.md`); then the smallest LoRA SFT experiment on one permissively licensed open-weight model, an
adapter-only artifact with a manifest (base model and revision, licence, dataset digest, hyperparameters, evaluation run).
Promotion requires beating the base model *with knowledge*, since that is how it will be used. Nothing updates weights
automatically. No hardware is bought before measured need; training rents GPU per run.

## 10. Evaluation — Built (method)

Frozen evaluation sets whose expected answers are verified against git before every run; deterministic grading;
retrieval scored with no model (hit@k, MRR); every answer recorded so grades can be recomputed. The four-way comparison:
base vs fine-tuned, each with and without Boundry knowledge. Claims about model quality need several tasks per product,
≥ 3 samples per task and condition, and tasks that measure hallucination (the right answer is "not in this snapshot" or
"unreleased"), not only abstention.

## 11. Experience capture — Designed

Reuse `boundry.event/1`: an execution is recorded by reference (task, knowledge snapshot ids and context digests used,
model id, change produced, test/build/deploy results), with verification levels as separate fields — asserted,
accepted, tested, built, deployed, observed in production. A reviewed, permission-checked export is the only path to
training data. Customer or private application content is excluded unless its owner's permission is recorded.

## 12. Runtime

Knowledge runs inside the existing Boundry Intel process. `BOUNDRY_INTEL_KNOWLEDGE_SOURCES` names local git mirrors for
excerpts; without them answers carry locations but no excerpts, and say so. The application contract (now version 4) evolves
from any earlier version by `prepare()` (tested); a managed authority needs the regenerated `boundry-intel.contract.json`.

## 13. Decisions

| Decision | Alternative | Why |
|---|---|---|
| Module of Boundry Intel | a new knowledge service | Intel already owns Boundry-wide state, provenance, the read credential and the AppPort/MCP surface |
| BM25 in process | a database's ranked retrieval | the pinned FeltDB has none released; same ranking family, so `boundry.context/1` does not change when it moves |
| Excerpts from git | stored chunks | no copy, no drift, verifiable by blob id |
| Line-pattern extraction | a parser | no new dependency; limits stated in every answer; a parser comes behind a new extractor version |
| Providers only in `bench/` | a shared provider layer here | the knowledge layer must never know which model reads it |
