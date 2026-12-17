# P04-NATIVEQA · Android evidence

## Done

Atlas collected Samsung observations on `6b3d1987925024c97917b779cb9580f36deadecb`. Rami documented them under `natproof16-01a25dc5`, epoch 1, bound at `460dff96162f4e8e42d842247f5f3407a4951b64`. Requested gpt-6.3-astra xhigh for financial evidence. Runtime settings unconfirmed. P1 documentation only. [Results](../qa/plan04-native/RESULTS.md) cover customer and maker views, refund replay, allocation history and appeal status.

## Tests run (commands and results)

The results record the coordinator's native harness command. I reviewed cropped captures, excluded overlays, checked all 24 relative links and decoded 18 retained PNGs. PowerShell checks from the root included the following.

```powershell
$out='docs/delivery/qa/plan04-native'
(Get-Content -Raw "$out/replay.json" | ConvertFrom-Json) | ForEach-Object { $_.count }
Get-Content -Raw "$out/reconciled.json" | ConvertFrom-Json
git diff --cached --check
```

Counts 1, 1, 1, 2. Two distinct unsettled obligations of 1908 cents each, two voters and an active restriction. Diff check clean. No additional device inputs.

## Contract

None. Evidence only.

## Requests to other lanes

Independent QA should compare the integrated build, phone observations and read-only reconciliation before acceptance.

## Known gaps

The second fixture's export failed. The retained database supplied the final observations. Device binary SHA unknown. Temporary fixture scripts and full-screen images excluded. No bank settlement, staff phone, iOS or TalkBack acceptance.

## Next ticket can start

Yes for independent evidence review. No milestone closure implied.
