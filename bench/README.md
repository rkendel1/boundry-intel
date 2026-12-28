# Boundry Intelligence benchmark

Measures how much Boundry knowledge (`boundry.context/1` from `src/knowledge`) changes what a model gets right about a
repository, against frozen evaluation sets whose answers are verified against git before every run. Provider adapters
live here and nowhere in `src/`. This directory holds **code only**: evaluation sets, run records and training data
derived from private repositories live in the private repository `rkendel1/boundry-knowledge`, and `bench/runs/*.json`
and `bench/training/*.jsonl` are git-ignored here.

```bash
# retrieval only: no model, no key
node bench/run.mjs --source <checkout> --dataset <eval set JSON> --retrieval-only
# models: provider:model, comma-separated. Providers and keys: anthropic (BENCH_API_KEY), nebius (NEBIUS_API_KEY),
# openai (OPENAI_API_KEY), gateway (AI_GATEWAY_API_KEY)
node bench/run.mjs --source <checkout> --dataset <eval set JSON> --subject <name> --models anthropic:claude-haiku-5-5 --out <record.json>
# training examples from a snapshot, holding out every frozen set's evidence paths
node bench/training/generate.mjs --source <checkout> --owner <owner> --name <repo> --commit <sha> --holdout <eval set JSON> --out <file.jsonl>
```

Also:

```bash
# retrieval quality without a model: hit@k, MRR, completeness, support, budget survival, paraphrase agreement, stability
node bench/retrieval.mjs --source <checkout> --dataset <retrieval or eval set JSON> [--artifacts …] [--out record.json]
# re-grade stored answers with boundry.grade/2 (no model calls)
node bench/regrade.mjs --run <record.json> --dataset <eval set JSON> --source <checkout> [--artifact-paths paths.json]
```

Grading: each answer gets `boundry.grade/1` (expect/forbid, kept so earlier results stay comparable) and
`boundry.grade/2` (`grade.mjs`): correctness, unsupported claims, abstention, attribution and conflict disclosure, each on
its own denominator. Tasks may declare `absent: { subject, valuePattern }` (what an invented answer looks like; any
abstention passes) and `conflict: { mustMention }`. Validate any grader change against hand-adjudicated answers it was
not developed on before relying on it.

## Method

1. **Verify the dataset**: every task's `verify` evidence (path + exact string at the pinned commit) must hold in git, or
   the run is refused.
2. **Ingest** that commit into a fresh local store with the same code the service runs.
3. **Retrieval without a model**: whether a task's evidence file is among the findings, and at which rank (hit@k, MRR).
4. **Each model, two conditions**: `base` (the model alone) and `knowledge` (the same model with the rendered
   `boundry.context/1` answer for that question). Same system prompt apart from the knowledge sentence.
5. **Deterministic grading**: every `expect` group needs one matching pattern, no `forbid` pattern may match.
6. **Record** (`boundry.bench-run/1`): dataset digest, snapshot, prompts' context digests, every answer and grade,
   usage, latency, phase timings. Scores can be recomputed and new metrics added without calling a model again.

Evaluation set format (`boundry.eval-set/1`): `repository`, pinned `commit`, `"frozen": true|false`, and tasks of `id`,
`category`, `question`, `expect` (groups of alternative regexes), `forbid`, `verify` (path + exact string at the commit,
or `{ "path": "*", "includes": s, "absent": true }`: s occurs nowhere in the commit — for hallucination tasks), and
optionally `verifyArtifact` (`{ package, version, path, present }`, checked against the integrity-verified tarball).

Options: `--artifacts name@version:packageDir,…` ingests release artifacts as evidence for the knowledge condition;
`--samples n` asks each question n times and reports passes per sample (`passedPerSample`), so spread is visible. Both
are recorded in the run's settings. Tune retrieval only against unfrozen (development) sets.

Before claiming anything about model quality: several tasks per product, ≥ 3 samples per task and condition, and tasks
that measure hallucination (the right answer is "not in this snapshot" or "unreleased"), not only abstention. Claude
models reject `temperature`, so they run at default sampling; other providers run at temperature 0.
