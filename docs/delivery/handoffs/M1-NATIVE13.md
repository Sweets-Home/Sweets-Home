# M1-NATIVE13

## Done

[Integrated evidence, reproducible defect and limitations](../qa/m1-native13/RESULTS.md). Two previously blocked Edge paths passed within stated scope. Samsung expiry wording failed. No product change.

## Tests run

From root with local Playwright and Edge paths configured. Commands and observed results, with output excerpts.

```powershell
node --import tsx docs/delivery/qa/m1-native13/browser.mts probe edit parallel
# edit PASS, parallel BLOCKED at preserved basket (exit 1)
node --import tsx docs/delivery/qa/m1-native13/browser.mts repeat parallel
# parallel PASS (exit 0)
node --import tsx docs/delivery/qa/m1-native13/server.mts "$env:TEMP/ocp-nat13-01a25dc5.stop"
# owned fixture sah_test_e2cb1535d358, exit 0
node --import tsx docs/delivery/qa/m1-native13/worlds.mts worlds deliver before after unknown retry bank window lock
# deliver 3 completed, before 5 canceled, after 7 canceled, unknown 9 confirmed,
# retry 11 confirmed, bank 14 confirmed, window 17 expired, lock 20 completed (exit 0)
node --import tsx docs/delivery/qa/m1-native13/worlds.mts failure bank
# bank 3 canceled (exit 0)
```

After review, `python -B docs/delivery/qa/m1-native13/native/test_guard.py` initially failed with `Valid sandbox checkout rejected`. After correcting the checkout guard it printed `5 guard cases PASS`. Updated USB and empty chooser instructions. Main 40423db6 adds #164 with no change in apps, packages or lockfile.

Manual inspection of redacted ADB captures, paired UI dumps where available and fixture records. Original probe used full reload. Final runner uses in-app navigation. Formatted scripts after execution and trimmed unused phone CLI. Stopped owned APIs and containers, returned English chooser and removed only temporary 8083 and 33817 routes.

## Contract

None.

## Requests to other lanes

CL-1 fix expired maker detail in both languages. Reproduce via window fixture. Independent review of evidence required.

## Known gaps

See results. No assurance of real provider, human accessibility or full milestone acceptance.

## Next ticket can start

Yes for separately admitted receipt correction. Phase 1 remains open.
