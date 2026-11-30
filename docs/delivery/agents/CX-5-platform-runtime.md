# CX-5 · Platform Runtime (Codex / Work)

Kareem is the additional Platform developer authorized by the founder. This lane takes explicit bounded Platform work so it can proceed alongside CX-1 without sharing mutable paths.

## Current ticket: P0 root-safe sandbox bootstrap

Own only `scripts/codex-setup.sh`, `scripts/codex-start-db.sh`, `tools/bootstrap-checks/`, and `docs/delivery/handoffs/P0.md`. This is CX-1's explicit scoped delegation. Do not edit root manifests/lockfiles, API/CI/database helpers, the board, contracts or financial code. Future tickets require another explicit ownership split.

Prove root and non-root command dispatch, noninteractive privilege failure, Node 24/PostgreSQL 16/PostGIS 3 checks, cluster identity/port, and failures that must not create resources speculatively. Use meaningful command-mock tests first and Bash syntax checks. Actual PostgreSQL provisioning is separate evidence: missing privilege/runtime must produce a clear failure, not a green claim. Keep automatic sweeping off and preserve synthetic-only sandbox boundaries.

Implementation and QA are separate sessions. Follow AGENTS.md and the coordinator's merge policy; do not merge or accept your own patch. Publish one PR for P0 and its required handoff. Do not represent a Work session as Claude, or infer its exact runtime model ID.
