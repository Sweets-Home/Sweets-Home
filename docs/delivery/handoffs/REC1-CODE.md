# REC1-CODE — Dispatch authority revocation

## Done

The v1 dispatch validator accepts an immutable, reviewed authority record for a previously unknown coordinator with an observed session or a mapped implementation launch with an unknown session. The original reservation keeps its identity, branch, scope and execution hold. A later observed terminal or surrender release retains the authority record and its permanent branch denial.

The transition requires the exact prior state SHA and a separate state update before any new reservation. A new coordinator must reserve an exclusive scope on a distinct branch and pass the ordinary lifecycle before claiming running authority. A replacement implementation owner must reserve a distinct token and branch at a greater epoch. PR validation denies a revoked actual branch before matching ticket claims. The earlier F1 quarantine rules and original 30 tests are preserved.

Source is based on the exact validator and test blobs from main `fa47ded9ca6479978e9df30a64c7e305638f6553`. The local Git parent is an isolated snapshot of the fetched scope. Runtime-confirmed model and reasoning were unavailable.

## Tests run (commands and results)

- `PYTHONDONTWRITEBYTECODE=1 python -m unittest discover -s tools/dispatch-checks` at base — 30 passed.
- `PYTHONDONTWRITEBYTECODE=1 python -m unittest discover -s tools/dispatch-checks -k AuthorityRevocationTest` with the new tests and base source — rejected the unsupported marker, previous-head argument and coordinator checks. The bundled admission cases also failed before adding the separate-transition guard.
- `PYTHONDONTWRITEBYTECODE=1 python -m unittest discover -s tools/dispatch-checks` at candidate — 40 passed. The complete original test file remains a byte-identical prefix.
- `git diff --check` — passed.
- An offline rehearsal used the state fetched at `9f204dc4a82d962e8b3d0ba08988e20d4f51402b` and the two observed branch heads. Hypothetical unknown and authority-only transitions kept seven holds, 117 releases and the original F1 record. Both old branches were denied, wrong predecessor SHA and lifecycle transitions were rejected, and the base validator failed closed on the marker. The rehearsal made no GitHub writes.

## Contract (endpoints, sample requests and responses, or none)

No network endpoint. For a new marker, pass the exact fetched prior snapshot as `previous_state` and its independently observed SHA as `previous_head`. CLI equivalents are `--previous PATH --previous-head SHA`.

The exact marker keys are `incident`, `policyCommit`, `branch`, `observedHead`, `observedStateHead`, `authorizationEvidence`, `reviewEvidence`, `scopeEvidence`, `revokedAt` and `ticketEpoch`. The epoch is null for a coordinator and the exact prior mapped epoch for an ambiguous implementation launch. The existing publication command checks actual PR head metadata. Coordinator mode uses `--coordinator-session SESSION` with the actual repository and branch, reservation and owner token.

## Requests to other lanes

Independent QA should review the exact published candidate and current base. The recovery integrator should verify the actual authorization, independent review, recorded scope and effects, and observed refs before attempting an operational transition.

## Known gaps

The offline checker verifies evidence shape and consistency. The caller verifies GitHub ref and state provenance, corroborates the review and authorization, and applies the leased state update. This cooperative check does not control GitHub permissions or stop a process. The coordinator applies the current lower executor ceiling alongside the repository's eight-session ceiling. This worker made no operational change.

## Next ticket can start (yes or no, and why)

Yes for independent code review. Operational recovery still requires the exact review, integration and founder decision recorded in the separate REC1 proposal.
