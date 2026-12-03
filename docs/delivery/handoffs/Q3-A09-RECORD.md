# Q3-A09-RECORD · Record accepted Part 1 backend evidence

CL-1 (QA), Noor. Reservation `noor-q3a09-record-84babde6`, Q3-A09-RECORD epoch 1, branch `cl1/Q3-A09-record-strict-evidence`. Source base `07ef8e41c130165150a00d8cc13edf40bd9869cb`.

## Done

- Updated the [A09 evidence record](../qa/evidence/A09.md) with the accepted automated Part 1 backend evidence. The earlier default mode had one raw `pm_fake_visa` label across separately owned records. The later opt-in fake fixture verified 100 distinct raw references per trial before checkout claims and 300 across all three trials, and records each winner, stock outcome, capture, pending payable and the contention samples.
- Preserved the case's **Not passed** status and the existing timing and client evidence.
- The [default-fixture report](Q3-A09-PART1.md) integrated as `8a5fd05b56e1e8b274d6818f545ec076f07f0288` after [independent review of the supporting evidence](https://github.com/Sweets-Home/Sweets-Home/pull/87#pullrequestreview-6163336343). The [strict-fixture report](F1-A09-IDENTITIES.md) integrated as `6aecf52ed75ad1ca25d0454c96f4beef0a196d19` after [independent acceptance of the automated Part 1 backend evidence](https://github.com/Sweets-Home/Sweets-Home/pull/88#pullrequestreview-6163567772).

## Tests run (commands and results)

- `git diff --cached --check` and `git apply --check` passed for the two-document patch.
- Checked that the report blobs on the source base match the merged records, the relative links and anchors resolve, and all existing scenario, timing and client evidence rows are byte-identical. Checked the strict report's embedded original trial data against its published hash and the summarized outcomes. The trial results come from the linked source reports and independent runs.

## Contract

Documentation only. No contract changes.

## Requests to other lanes

- Atlas and independent QA, review the exact follow-up PR head against current `main`.
- CX-2 and the founders retain the F-Q3-02 decision on fully rejected checkout claims.

## Known gaps

- The automated Part 1 evidence used synthetic buyers and the fake provider. Formal A09 acceptance still requires the remaining bilingual, screen-reader and other assistive-technology client checks, and the founder's day-12 device record in Arabic.

## Next ticket can start (yes or no, and why)

Yes. Independent review of this evidence-record update can begin after publication. A09 remains open for the outstanding client and founder checks and the separate claim-policy decision.
