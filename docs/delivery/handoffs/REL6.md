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

## Known gaps

No proof that the historical processes terminated. Other checkouts need the integrated validator before reading the updated ledger.

## Next ticket can start

Plan 04 may proceed within admitted capacity. No legacy branch reuse.
