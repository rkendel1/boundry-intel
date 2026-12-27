# Boundry Intelligence

Boundry owns the knowledge; models consume it. This folder holds the **public** design: what the knowledge layer is,
how it represents and serves knowledge, and how it is evaluated. It contains no material derived from private
repositories.

| Document | What |
|---|---|
| [architecture.md](architecture.md) | representation, ingestion, retrieval, provenance, the authority model, the model interface, training and evaluation design |
| [training-dataset-spec.md](training-dataset-spec.md) | `boundry.training-example/1`: format, generation, validation, contamination control |
| [../../bench/README.md](../../bench/README.md) | the benchmark method and how to run it |

Evaluation sets, run records with model answers, training data, the ecosystem audit and the backlog describe private
repositories and live in the private repository `rkendel1/boundry-knowledge`. Rule: anything that quotes, summarises
or describes private source goes there, never here.

What works and is tested here: ingest any git commit into Boundry Intel's FeltDB store, incrementally by blob; ask
`intel.knowledge.context` over AppPort or MCP and get a `boundry.context/1` answer with repository, commit, path,
lines, blob, basis, snapshot status, evidence and stated limitations; run the benchmark and the training generator
against any repository and eval set.
