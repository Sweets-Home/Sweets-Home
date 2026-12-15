# Plan 04 · Integrated verification

## Integrated source

All nine heads are second parents on the first-parent history of main at `3f877ef28033008fb67755f908a078c27e63bf27`. The tree is `1a19f18ffb8fc447712dd9c94236e9088396aab5`, identical to the final local merge simulation. [Hosted CI](https://github.com/Sweets-Home/Sweets-Home/actions/runs/49479450214) passed. Earlier independent reviews used base 6ece6cc7. The founder merged this sequence. There is no claim that each intermediate base received a separate review.

| PR | Source head | Merge |
|---|---|---|
| [#178](https://github.com/Sweets-Home/Sweets-Home/pull/178) | `c5fcf018ae2b04a07a49d27ef1d612bbcfdae468` | `1de56a74f85a` |
| [#179](https://github.com/Sweets-Home/Sweets-Home/pull/179) | `6422b36b32e779b015e25ca72b53ef81b6885304` | `108cdd4805fe` |
| [#180](https://github.com/Sweets-Home/Sweets-Home/pull/180) | `9cf3e4854a93e4a9e7c4177b29e32aa3fcb3fd3e` | `98f79fd0d997` |
| [#181](https://github.com/Sweets-Home/Sweets-Home/pull/181) | `67c79833cb6b60cf6886888f6775fc44a7d60c6e` | `02425361595a` |
| [#182](https://github.com/Sweets-Home/Sweets-Home/pull/182) | `8a3a3163b9b74d81ff4302652e85ae76836b7fd3` | `837152a54401` |
| [#183](https://github.com/Sweets-Home/Sweets-Home/pull/183) | `b3e70d5014090d3ed500a409274ddd0b91cd0a84` | `51d05c0ed2c7` |
| [#184](https://github.com/Sweets-Home/Sweets-Home/pull/184) | `198993b02a25aff5f65c49eab50f983762264e5f` | `a8fe54ba8ec9` |
| [#185](https://github.com/Sweets-Home/Sweets-Home/pull/185) | `f931584f4218b375486345cfd8dc65af641fd3db` | `e8286e6a1c97` |
| [#186](https://github.com/Sweets-Home/Sweets-Home/pull/186) | `95d7cdc9c81a20952983181e9791f71152be96fc` | `3f877ef28033` |

Abdulrahman Ibrahim approved the #182, #183 and #186 implementations above at these exact revisions in the December 15 conversation. The prior approval for #178 was renewed at c5fcf01, and #181 was also approved at 67c7983. These approvals cover the specified sandbox revisions only.

The [222-test rehearsal](https://github.com/Sweets-Home/Sweets-Home/pull/185#issuecomment-7721295095) used the same API source as main. Comparing f33f42ba0a5c751cbb147caf036fb0b0d7fb1acc with this checkout under apps and packages shows only #186 contract changes. [Client QA](https://github.com/Sweets-Home/Sweets-Home/pull/186#pullrequestreview-6343352287) used temporary registration. The new journey runs the normal server and worker registries without injecting any handler.

## Before registration

PowerShell 7 with Node, local workspace dependencies and cached PostGIS 16. Run commands from the root in a dedicated shell. The runner creates a private archive and loopback-only test database. It stops its own container, retains its test data, and reports the temporary evidence directory.

```powershell
$base = '3f877ef28033008fb67755f908a078c27e63bf27'
& ./docs/delivery/qa/plan04-integrated/check.ps1 -Mode baseline -Base $base -Heads $base
```

The baseline check reproduced a gap. Synthetic order ba67bd33-bfd3-4ea9-b748-7fd7a4d139f1 in sah_test_f99eab785128 reached completed through buyer and maker confirmations. GET of the buyer case list returned 404. The shared case plugin, deadline handler and payout exclusion from fenced jobs were all missing. The command exits successfully when it reproduces this baseline. Customer support access on that build failed.

### Case registration on the proposed build

```powershell
$wire = '4f4f5b92c1264903033b7aae1ae1bbde7fc4e46c'
& ./docs/delivery/qa/plan04-integrated/check.ps1 -Mode registered -Base $base -Heads $wire
```

[Baseline](baseline.json) and [registered run](registered.json) both exited 0 against their distinct expectations. [#187](https://github.com/Sweets-Home/Sweets-Home/pull/187) returned 200 for the buyer's list, accepted the report once on replay and returned 404 to unrelated accounts. Neither party saw the other's private statement. Two deadline jobs finished after 73 synthetic hours. The case remained open without a verdict or refund. The runner checks the payout fence declaration. The separate worker tests exercise claim behavior. These are API checks on staged source and require independent acceptance.

### F04 · Returned payout with independent holds

```powershell
$bridge = 'd9a61d2a504cce276131f0cb1c611f14a8cc3f84'
& ./docs/delivery/qa/plan04-integrated/check.ps1 -Mode finance -Base $base -Heads $wire,$bridge
```

One test passed on staged #187 and [#188](https://github.com/Sweets-Home/Sweets-Home/pull/188) in `sah_test_dc9c1e38f4f9`. [Synthetic references and ledger result](finance.json) link the original sale, payable, allocation, failed attempt and replacement.

1. A buyer could not schedule a payout. The Finance fixture scheduled $41.60 against a verified fake destination.
2. The worker lost its response. A premature retry failed. A reported failure alone also left retry blocked. Finance must reconcile the original provider reference until it can match both the failure and exact return.
3. The provider reported the $41.60 return and verified a replacement destination. Releasing one of two holds still prevented retry.
4. With both holds released, two requests competed. Only one succeeded. Only its paid event produced a journal. Net outflow was $41.60, outstanding maker liability was zero and another retry was rejected.

The fixture supplies the payout handlers to the worker and calls Finance services directly. HTTP controls, unattended job registration, actual bank arrival, live capability and independent acceptance remain separate.

### Founder policy for mixed payments

On December 15 Abdulrahman Ibrahim selected card-first refunds for the sandbox. Return at most the remaining original card contribution, then restore only the order's remaining goodwill contribution as nonwithdrawable, nonexpiring platform credit. A $20 purchase funded with $15 card and $5 goodwill returns $12 to card for a first $12 refund. A subsequent $6 refund returns $3 to card and $3 to goodwill. The last $2 can only restore goodwill. Independent implementation review and rule 6 signoff still apply.

### Integrated web case report

```powershell
$web = '8c72be557f8476a0db289ccebbf303164142ac21'
# Set PLAYWRIGHT_MODULE and CHROMIUM_BIN to installed playwright-core/index.mjs and Chromium executable paths.
& ./docs/delivery/qa/plan04-integrated/check.ps1 -Mode browser -Base $base -Heads $wire,$web
```

The [browser record](browser.json) uses #187 plus [#189](https://github.com/Sweets-Home/Sweets-Home/pull/189), Next on loopback, a real local API, isolated PostGIS and fake payment. Chromium 159 created one report after pickup. Maker A saw a scoped case without the buyer's private statement in both the API projection and the browser. The buyer could read that same report at 390 CSS pixels in [English](en-case.png) and [Arabic](ar-case.png). Both document directions matched and no horizontal overflow occurred. The synthetic customer statement remains in its original language. These captures establish web rendering only.

### Independent review hold on #188

The first financial rehearsal did not exercise two conditions that independent QA reproduced on `d9a61d2` despite both hosted jobs succeeding.

- A $10 dispute against a $41.60 sale was discovered only after scheduling, blocking a different $20 sale in the same batch. The unaffected sale must be eligible on its own.
- A temporary scheduler grant expired after dispatch but before a paid receipt. Even a currently authorized Finance actor was unable to record the payment. The original actor must remain attributable while a valid reconciler records verified evidence.

This revision is on HOLD. The successful single-sale run cannot clear those findings.

### Regression and isolated permission retest

```powershell
& ./docs/delivery/qa/plan04-integrated/check.ps1 -Mode regression -Base $base -Heads $wire,$bridge
& ./docs/delivery/qa/plan04-integrated/check.ps1 -Mode approvals -Base $base -Heads $wire,$bridge
```

The first run on tree `99d3c2773683c7dec2ead6a203c70f90cbcb64a2` passed 227/228 tests across 19 suites in `sah_test_65eb297468bf`. In `test/approvals.test.ts:556` the revoked-authority test could not create its fixture order before checking the order lock. The entire unmodified approvals file then passed 22/22 against the same tree in fresh database `sah_test_28cfa2950ea3`. Cause of the first fixture failure remains unconfirmed. This retest does not address the two [independent payout findings](https://github.com/Sweets-Home/Sweets-Home/pull/188#pullrequestreview-6346197740).

### Mobile candidate

[PR #190](https://github.com/Sweets-Home/Sweets-Home/pull/190) at `79ee08261bc6c96a33de3a9f8dbefdd407220177` passed 235 existing tests and 19 new tests in separate runs. The Android developer export bundled 1,593 modules. All 87 tracked files under mobile, contracts, domain and i18n source directories matched the isolated export workspace by SHA-256. No device pass follows from a bundle.

To rehearse on an installed Samsung development client, run `check.ps1 -Mode native -Base $base -Heads $wire` in the same dedicated PowerShell 7 setup. Use the emitted loopback port and fresh isolated Metro workspace from the mobile handoff. Verify the QA build banner, choose Buyer One, open the completed Brownie order and submit one missing-item case. Verify history, order, affected line, deadline and next action in English and Arabic. As Maker A, check that the buyer statement stays private. As Buyer Two, verify the first buyer's case is inaccessible. Record the Android app version, build, case reference and redacted captures. Restore any temporary routes and settings. Create a file named `stop` in the emitted evidence directory to finish, or the harness exits after one hour.

### Payout correction

```powershell
$corrected = 'a01ed5439312871ba40042ca3d00d93d274e84f1'
& ./docs/delivery/qa/plan04-integrated/check.ps1 -Mode finance -Base $base -Heads $wire,$corrected
```

Both independent reproductions went from red to green in the implementation worktree. Together with the scheduler checks, 33/33 passed. The [repeated F04 payout rehearsal](finance-corrected.json) passed in `sah_test_3b66fef2528a` on the revised source. One of two competing requests succeeded and a single $41.60 settlement cleared the balance. This replaces the candidate for review only. See the PR for the separate review of this revision.

### Current main and mixed payments

Abdulrahman Ibrahim approved #187 at `4f4f5b92c1264903033b7aae1ae1bbde7fc4e46c`. [Independent review](https://github.com/Sweets-Home/Sweets-Home/pull/187#pullrequestreview-6346215127) accepted the same revision. Main advanced to `16913afa81a4941d7e2077ca2363ba8e4f22e331`. Its tree equals the approved head. Remaining reviews must use the new base.

```powershell
$tender = '43884f74c98a9c13ec5ecdc9fc391d45cd003be8'
& ./docs/delivery/qa/plan04-integrated/check.ps1 -Mode mixed -Base $base -Heads $wire,$corrected,$tender
```

All 50 tests in four suites passed in `sah_test_5f6c94f4e1aa` on tree `60d50a22849f5c957126c0a5415a1bad5267dbb6`. The run covers approvals, job registration, payout settlement and mixed payments. The [tender proposal](https://github.com/Sweets-Home/Sweets-Home/pull/191) requires buyer election, Finance application and a positive test-card component. Mixed payout eligibility and recovery still require integration. Passing the suites together does not prove a mixed sale has been paid out.

### Installed Samsung · customer and maker

December 15, 2026. Physical Samsung SM-S928U1, Android 17, installed `com.anonymous.onlinecookportal` 0.0.0 (version code 1). Development JavaScript from #190 `93bf03c989da1bd95d9ec87588f8be538915ed25`, isolated Metro 8099, registered API `qa-c35a8e5b68` with [synthetic database, order and case references](native.json). The dev binary's original source revision is unknown. The sandbox starts its own clock on December 7. The server fixture completed the purchase and both handoffs before phone testing began.

| Native observation | Result | Evidence |
|---|---|---|
| Buyer One created one missing-item case with an affected line, synthetic statement and order record reference. The API returned one case ID on exit. | PASS | [English status](case-native-en.png), [history](case-native-history.png) |
| Reopening the same case in Arabic retained the reference and displayed localized deadlines and the no-automatic-fault message. | PASS | [Arabic status](case-native-ar.png) |
| Buyer Two saw no orders under the other account. The separate registered API exercise checks direct case access. | PASS | [Buyer Two](case-native-other.png) |
| Maker A saw $20 products, $3.20 commission, $16.80 earnings and eligibility without confirmed bank arrival. | PASS | [Earnings and fake payment reference](case-native-earnings.png) |
| Maker A saw the filing event without the buyer's private statement or record reference. Buyer One saw the maker's reply event without the private reply text. | PASS | [Maker projection](case-native-maker.png), [maker reply](case-native-reply.png), [buyer projection](case-native-return.png) |

ADB UI Automator and input operated the installed app. Crops exclude status, notifications, pickup data and unrelated overlays. The run ended on the original English persona selector with no reverse mappings, matching the starting route list. No device financial action was submitted. This does not establish refund retry safety, independent acceptance, TalkBack, iPhone or live behavior.

### Decision log and remaining checks

- [Web acceptance](https://github.com/Sweets-Home/Sweets-Home/pull/189#pullrequestreview-6346570453) covers `7a523d1a640214930057fe5961f612dc6e57c627` on main `16913afa`. Seven new red tests drove the replay correction. All 279 web tests and 24 independent checks passed. The [integrated retest](browser-corrected.json) repeated the English/Arabic case run on that revision. Reproduce using the browser command above with `$base='16913afa81a4941d7e2077ca2363ba8e4f22e331'` and `$web='7a523d1a640214930057fe5961f612dc6e57c627'`. A same-tab replay uses the existing key after unverified failures. Closing the tab still discards session storage.
- [Mobile review](https://github.com/Sweets-Home/Sweets-Home/pull/190#pullrequestreview-6346546978) confirmed correction after an explicit amount refusal. The tested head still needs a fix for a lost success followed by an ambiguous validation response. The phone observations above are limited to the case and statement surfaces.
- [Payout review](https://github.com/Sweets-Home/Sweets-Home/pull/188#pullrequestreview-6346544188) verified the original two fixes on `a01ed543`. Two new failures involving a zero-net sale and a cancellation adjustment can still bind unrelated payables to an unsendable batch. Keep this revision on hold.
- [Mixed payment review](https://github.com/Sweets-Home/Sweets-Home/pull/191#pullrequestreview-6346544571) accepted `43884f74` on main `16913afa` with independent lifecycle checks. No mixed payout or provider readiness follows.
- Independent approval of the proposed source on its current base, rule 6 signoff and repository protections precede integration. Recheck combined results after further revisions. Complete scoped payout controls, maker-debit execution, pre-dispatch safeguards, credit and finance client surfaces, and integrated F04 reconciliation before closure. No A01–A12 status change.
