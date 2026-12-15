## Done

Implement the founder's December 14 instruction to free the six historical reservations only. Preserve the original records and deny old branch publication and reuse. A separate post-merge administrative update is required.

## Tests run

```
python -B -m unittest discover -s tools/dispatch-checks
Ran 48 tests before implementation. FAILED (errors=1)
Ran 49 tests after implementation. OK
python tools/dispatch-checks/dispatch_state.py <candidate> --previous <snapshot> --previous-head 977805008b170434217a4b1f5212d9601e115f3a
Dispatch state validated.
```

Also verified exact six-record transition offline, preserving active REL6. No live retirement during development.

## Contract

One new release kind, founder-retired, limited to six exact historical records as a group. No product changes.

## Requests to other lanes

Independent reviewer to check original ledger hashes, whole-set requirement, history, refusal of old branch reuse and CI. Merge through normal protections before applying the isolated transition.

## December 14 review reconciliation

The [second review](https://github.com/Sweets-Home/Sweets-Home/pull/175#pullrequestreview-6342079400) identified missing policy text and signoff labeling. The new AGENTS.md section quotes the founder and lists the pinned identities. PR #175 now carries needs-human-signoff. Re-review the updated head before merge.

At b95bfa5, six historical reservations plus author and reviewer filled all eight shared slots under the founder exception. Two current roles were below the four-slot local runtime. Reviewer surrendered at 76c99cd. The seven-slot historical checkpoint is not a standing eight-slot authorization.

MOBILE-REAL-INTEGRATE has a recorded foreground handle but no matching accessible executor in the runtime agent inventory or desktop thread IDs, titles, worktrees or hosts checked December 14. [PR #118](https://github.com/Sweets-Home/Sweets-Home/pull/118) merged December 9 as 5a84def4. Its integration branch still pointed to 418124b3, the #117 merge. Neither observation proves shutdown. Recheck immediately before retirement. If reachable, stop work and reconcile instead of forcing a mismatched transition. Preserve the historical running status as part of the pinned digest.

## Known gaps

No proof that the historical processes terminated. Other checkouts need the integrated validator before reading the updated ledger.

## Next ticket can start

Plan 04 may proceed within admitted capacity. No legacy branch reuse.
