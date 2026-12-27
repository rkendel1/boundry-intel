# Deliverable F — Training dataset specification (`boundry.training-example/1`)

No model has been trained. This specifies the data, generates and validates a first set, and states the smallest
experiment. A model is "trained" only when weights, their manifest and an evaluation run record exist.

## 1. One example

One JSON object per line (JSONL), chat-format so it is portable across SFT tooling:

```json
{
  "id": "bte_<24 hex of sha256 over the rest>",
  "schema": "boundry.training-example/1",
  "task": { "type": "qa", "generator": "symbol.purpose", "generatorVersion": "boundry.generate/1" },
  "messages": [
    { "role": "system", "content": "…" },
    { "role": "user", "content": "What does openLedger in src/ledger.mjs do?" },
    { "role": "assistant", "content": "Opens a durable ledger at the given path and returns its handle. It is declared at src/ledger.mjs:2-4." }
  ],
  "provenance": { "repositoryId": "repository:github.com/<owner>/<name>", "commit": "<40 hex>", "path": "…", "lineStart": 16, "lineEnd": 18, "blob": "<git blob id>", "extractorVersion": "boundry.extract/1" },
  "quality": { "tier": "verified-from-source", "validation": { "method": "source-contains", "checked": ["handlerAgents", "…"] } },
  "permission": { "source": "boundry-owned-repository", "visibility": "private", "use": "internal-training-only" },
  "split": "train"
}
```

| Member | Rule |
|---|---|
| `id` | content digest: the same example always has the same id; regenerating is idempotent |
| `task.type` | `qa` now; reserved: `implement`, `diagnose`, `refactor`, `migrate` (need BI-10/BI-16 outcomes) |
| `provenance` | the exact source version; an example without a blob id is invalid |
| `quality.tier` | `verified-from-source` (answer strings found in the cited blob) · `derived-negative` (absence claim, see §3) · reserved `verified-outcome` (tests/build passed, from experience capture) · `corrected` (a human correction) |
| `permission` | from the repository's visibility; `private` ⇒ `internal-training-only`. Customer or application content is never generated from (no generator reads it) |
| `split` | `train` only from generators; evaluation sets are separate files and frozen |

A dataset file has a sibling `*.manifest.json` (`boundry.training-dataset/1`): file, digest of the ordered ids,
snapshot id, generator version, held-out paths, counts per generator, candidates, dropped (with reasons).

## 2. Generation and validation (`bench/training/generate.mjs`)

Generators are fixed templates over extracted facts; no model writes a question or an answer. Each candidate names the
strings that make it true (`mustContain`); the blob is read from git and the candidate is **dropped** unless every
string occurs in it. Copies of the same fact at several paths are kept once.

| Generator | From | Tier |
|---|---|---|
| `starter.record` | records in a starters/catalog JSON (id + name/description): what it is, what it requires | verified-from-source |
| `package.facts` | package manifests: version, runtime dependencies, binaries | verified-from-source |
| `package.script` | package scripts: what `npm run x` runs | verified-from-source |
| `symbol.purpose` | exported, documented functions/classes: what it does, where | verified-from-source |
| `doc.unimplemented` | API-shaped names a doc mentions that **no code file names at all** | derived-negative |

## 3. Negative examples

A negative states an absence, which a heuristic extractor can get wrong. So: the claim is worded as "no declaration
was found in this snapshot … check before relying on it", never "does not exist"; the name must be absent from every
code file's identifier set (not merely undeclared — names imported from dependencies are excluded); and the tier keeps
them out of the default training mix until a parser-based extractor (BI-06) confirms absence.

## 4. Contamination control

Every path a frozen evaluation set cites as evidence is held out of generation entirely. Consequence: a fact whose evidence lives in a held-out file is not trained on at all, even if it is important; such facts
need a second, unfrozen evaluation set before they can enter the curriculum.

## 5. Generated sets

Generated sets and their manifests are written outside this repository (`--out`); sets derived from private
repositories live in the private `rkendel1/boundry-knowledge` repository. A manifest records the snapshot, generator
version, held-out paths, counts per generator, candidates and dropped candidates with reasons.

## 6. The smallest viable fine-tuning experiment (BI-12, not run)

- Base: one Apache-2.0 open-weight instruct model small enough for a single rented GPU (Qwen3 4–8B dense class);
  record exact repository revision and licence.
- Data: `verified-from-source` examples only.
- Method: LoRA SFT, adapter-only artifact (safetensors), 1–3 epochs; hyperparameters in the manifest.
- Evaluation: `bench/run.mjs` against the served adapter, conditions `base` and `knowledge`, each run ≥ 3× for variance.
- Success criterion, fixed in advance: fine-tuned+knowledge beats base+knowledge on the frozen set by more than the
  observed run-to-run spread; fine-tuned without knowledge is reported as measured.
