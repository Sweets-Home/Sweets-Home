# CX-5 · Platform Runtime (Codex / Work)

Kareem is the additional Platform developer authorized by the founder. This lane takes explicit bounded Platform work so it can proceed alongside CX-1 without sharing mutable paths.

## Current ticket: P0 root-safe sandbox bootstrap

Own only `scripts/codex-setup.sh`, `scripts/codex-start-db.sh`, `tools/bootstrap-checks/`, and `docs/delivery/handoffs/P0.md`. This is CX-1's explicit scoped delegation. Do not edit root manifests/lockfiles, API/CI/database helpers, the board, contracts or financial code. Additional tickets require an explicit ownership split such as the O1 assignment below.

Prove root and non-root command dispatch, noninteractive privilege failure, Node 24/PostgreSQL 16/PostGIS 3 checks, cluster identity/port, and failures that must not create resources speculatively. Use meaningful command-mock tests first and Bash syntax checks. Actual PostgreSQL provisioning is separate evidence: missing privilege/runtime must produce a clear failure, not a green claim. Keep automatic sweeping off and preserve synthetic-only sandbox boundaries.

Implementation and QA are separate sessions. Follow AGENTS.md and the coordinator's merge policy; do not merge or accept your own patch. Publish one PR for P0 and its required handoff. Do not represent a Work session as Claude, or infer its exact runtime model ID.

## Current next assignment: O1 domain primitives

Atlas assigns Kareem O1 under CX-2 for this wave: own only `packages/domain/` and `docs/delivery/handoffs/O1.md`, following P01 Task 2 and `CX-2-orders.md`. P0 is already integrated; do not amend its bootstrap scripts during O1. Do not edit root manifests/lockfiles, API files, contracts, the board or another handoff. Request the API workspace dependency and root lockfile update from CX-1. Use synthetic money/calendar examples; do not execute payments or grant permissions. Test first, including deterministic allocation, the $20/2120/1680 pricing example and both DST day lengths. Submit one O1 PR and return to the runtime queue when the CTO releases the assignment. Independent QA is required.
