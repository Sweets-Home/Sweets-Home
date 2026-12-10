# QA-M1-COMPLETION · repeatable evidence and limits

[Results](RESULTS.md), [acceptance matrix](ACCEPTANCE-MATRIX.md), [verdict](FINAL-VERDICT.md), [provenance](PROVENANCE.json), [defect](DEFECTS.md), [human steps](HUMAN-STEPS.md). Milestone **BLOCKED**; no whole A01–A12 acceptance is inferred from CI or the two earlier P1 fixes.

## Reproduce automated checks

Use fresh shared admission and a clean exact-source checkout. `environment.mts` loads no .env, removes Stripe process-variable names without reading/printing their values, and selects only fake marker-owned fixtures. No sweep is enabled. The scripts preserve owned run databases. Do not point them at the existing sandbox or copy credentials.

`browser-duplicates.mts` uses timestamped output directories, fresh browser contexts, normal application APIs/real UI, exact stock2 and normal claim/repeat behavior. It creates/stops only its own Next/API/browser processes. Set `PLAYWRIGHT_MODULE` to an existing compatible Playwright entry and `AXE_CORE_PATH` to existing axe.min.js. For the real no-Web-Locks fork set `FIREFOX_PLAYWRIGHT_MODULE` to isolated Playwright1.39's entry and `FIREFOX_BIN` to its Firefox118.0.1 executable. Keep these tools outside the application install; the official pinned browser is [Playwright1.39 Firefox118](https://raw.githubusercontent.com/microsoft/playwright/v1.39.0/packages/playwright-core/browsers.json). Do not use a private/default browser profile or visit external sites with that isolated legacy browser.

```powershell
node --import tsx docs/delivery/qa/milestone-1-completion-2026-12-10/qa/firefox-probe.mts
node --import tsx docs/delivery/qa/milestone-1-completion-2026-12-10/qa/browser-duplicates.mts
```

The final run is09:51:11.420Z. Earlier attempts are retained. The last rerun was necessary to finish stale-tab/explicit-repeat after correctly acknowledging the recovered result; it did not repeat completed independent suites merely to increase counts. Both final cases pass, including actual feature availability and server lineage/stock assertions. `element.click()` invokes each real page's native DOM click handler while the outbound checkout transport is held until both invocations return; no controller, cart, identity, card, API response or Web Locks property is injected.

`verify-native.mts` verifies the saved native reports and references without device/provider execution. `write-updates.py` rebuilds the successor matrix/verdict without editing the prior accepted evidence. These two commands are safe report verification/generation, not fresh product tests:

```powershell
node --import tsx docs/delivery/qa/milestone-1-completion-2026-12-10/qa/verify-native.mts
python docs/delivery/qa/milestone-1-completion-2026-12-10/qa/write-updates.py
```

## Repeat native checks only when needed

Use a new evidence directory/checkout and a fresh owned native fixture; retained filenames must not be overwritten. Native automation is partly interactive: the user must start Metro manually because automatic approval review rejected agent startup as “blocked by policy.” `start-metro.ps1` targets only this isolated checkout, sandbox app mode, fake API3301 and Metro8083; no .env, installs, app-data clearing or device-setting edits. Never infer its listener from a copied command; verify port8083 and the actual `completion-<source>` native banner before any order action.

`native-server.mts <unique-absent-stop-file>` uses the repository's owner-checked database helper, normal fake provider/server/jobs, controllable fixture clock and a durable-commit HTTP response barrier. `native-control.mts` allows only this fixture's arm/release/advance/drain operations; never use a clock helper on original port3000. `native/phone.py` uses fresh native UIAutomator XML, exact enabled labels and redacted screenshots; no browser selectors are reported as native. Android17 countdown screens sometimes fail UIAutomator's idle wait. After inspecting a fresh target-app screenshot, bounded ADB coordinates were used for the displayed decline/free-cancel controls; `native/screen.py` is the redacted screenshot fallback for already inspected non-sensitive screens. No install/clear-data/lock bypass, airplane mode or accessibility setting mutation was performed.

The in-flight fixture sequence is arm, native Place request, wait for a saved barrier proving durable registration, `native-crash.mts` force-stop, release, reopen/sign-in/Basket and readback. That fixture used Date stock5, so exact stock2/airplane/auth-expiry forks remain open. `native-readback.mts <new-name>` uses only API/SQL reads against the explicitly fake active fixture (tokens in memory), plus transient synthetic sign-ins; it exports allowlisted order/payment/journal/stock data, never keys, pickup codes or private configuration. Restore only the run's temporary USB mappings and original bundle address/settings. Stop the owned server with its unique stop file, retaining its DB. The run in this PR is already stopped.

## Source and validation

Application diff19eea628→55082e7d is only the standalone contract CLI/test; old runtime evidence is reused only where app paths are identical. Approved7731044 and merged55082e7d have identical full trees. Merged-main CI48500918399 succeeded; new evidence PR still needs its own required CI and separate exact-head/current-base review. Application source/manifests/lock were not edited by this task. `npm ci --offline --no-audit --no-fund` in the isolated checkout repaired cross-drive vendor resolution with1221 locked packages and exit0; original A: dependencies/private files were preserved.

The real Stripe contract was privately executed by the founder after source review/CI/named approval, not by an agent. Preserve its run journal and actual successful references; no re-run is needed. Current-main native/web Stripe UI and the full two-founder portal financial demo remain distinct and pending.

Canonical artifact: [evidence/runs/2026-12-10T09-58-45Z-stripe-contract.txt](../../../../../evidence/runs/2026-12-10T09-58-45Z-stripe-contract.txt). Original author published checkpointbe54349 and surrendered at ce54343f. A fresh normal author reserved the same ticket/branch as epoch1 and bound at0e8ea951 with the additional exact artifact path; no immutable scope/hold was overwritten. Final review starts only after this author's separate surrender. `MANIFEST.sha256` hashes canonical Git blob bytes, including text LF normalization, rather than Windows working-copy CRLF bytes; it excludes itself.

## Independent-review follow-up

[PR140's retrospective review](https://github.com/Sweets-Home/Sweets-Home/pull/140#pullrequestreview-6277926667) accepted D05/P01.07 but rejected full D22 coverage. PR140 merged externally as11f46be5 before that verdict; the source tree is identical to reviewed a06ce5be. [FOLLOWUP.md](FOLLOWUP.md) records the exact scope and distinction. Do not treat the rebuilt-cart duplicate warning as original-stale-draft execution.

`node --import tsx docs/delivery/qa/milestone-1-completion-2026-12-10/qa/browser-stale-original.mts` runs only the genuinely missing fork on fresh marker-owned fixtures: B holds its original preview while A alone completes, then B resumes that original draft. It records the original receipt/stock/request counts before checking the explicit earlier-request notice. A FAIL/exit1 is retained if that notice is absent; the economic no-additional-POST result is reported separately. No assertion is removed to manufacture a full D22 PASS. The matrix generator fails closed to PARTIAL if the complete exact report is absent or fails. New native M00/E08 descriptions acknowledge actual Samsung initiation/EN–AR evidence while leaving same-order web and earned/replayed-payable gaps open.
