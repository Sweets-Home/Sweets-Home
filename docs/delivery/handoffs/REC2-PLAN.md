# REC2-PLAN — reviewable coordinator restart

## Done

Prepared the exact incumbent/scope/ref/PR/effects record and bounded one-time founder decision in docs/runbooks/REC2-restart-proposal.md. Preserves the old execution hold and all existing work; no recovery has run. The current Work session never adopts CTO14's token.

## Tests run (commands and results)

Proposal source is documentation only. `python -m unittest discover -s tools/dispatch-checks -p 'test_*.py'`: all40existing validator tests pass. `python /workspace/scratch/83dc72fb834f/probe_rec2.py`:18scratch in-memory structural/negative checks pass, covering separate unknown/fence transitions, retained holds/history/otherowners, denied old coordinator, denied duplicate coordinator, wrong predecessor/branch/missing-or-conflated approval/QA, unresolved effects and immutable-marker/scope refusal. The first structural experiment correctly rejected a combined running-to-unknown/fence change; the proposal now requires two separate transitions. These probes use clearly synthetic approval/review strings and are not an operational candidate or evidence of authorization. `git diff --check` passes. Independent exact-pair review and required hosted checks remain pending. No application behavior changed.

## Contract

None. A proposed immutable authorityRevocation must conform to the existing integrated validator; validation proves structure and preserved ownership, not founder authorization or termination.

## Requests to other lanes

Founder: review the independently accepted exact proposal before approving REC2. Approval is needed because the existing one-time REC1 exception does not authorize a different coordinator takeover. Atlas/operational QA: follow every post-approval gate; do not treat this PR as an executed fence or source acceptance.

## Known gaps

Founder decision and separate operational fence review remain pending. The unreachable coordinator may still execute, so its slot remains held and cooperative state checks are mandatory; no process/GitHub access isolation is claimed. PR74's root-lock delegation and source integration, live Stripe, human/device evidence and formal A01–A12 remain separate.

## Next ticket can start (yes or no, and why)

Independent proposal review can start under its own fresh admission. Recovery execution and replacement coordinator admission cannot start until the exact founder decision and required reviews/gates are satisfied.
