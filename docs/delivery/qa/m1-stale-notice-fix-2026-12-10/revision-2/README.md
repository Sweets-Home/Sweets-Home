# Independent-review correction, revision2

**Candidate source regressions: PASS. Independent final review and integrated/native/full milestone acceptance remain pending.** Prior source `2ee6a1796cb09ca880ac8ee5482e4d383ba0e7d8` received [CHANGES REQUIRED](https://github.com/Sweets-Home/Sweets-Home/pull/152#pullrequestreview-6288871144): a first HTTP409 rejection incorrectly claimed an earlier request, and a saved HTTP202 processing receipt claimed completion. Prior bounded completed-stale browser evidence and all prior hashes remain intact.

Tested product source: `745a28d7ca5180c9ccec767d53a6437deb9b042d`, based on main `11f46be570f2fcf77d5401664f914b9b05f71faa`. Windows/PowerShell, Node24.21, the existing locked C: checkout dependencies. Subsequent evidence/handoff commits have identical apps/packages blobs. The previous source and reviewer both positively closed before a new canonical source owner/token, epoch2, was admitted serially in the eighth slot. All seven old reservations/uncertain holds and immutable release history remain unchanged.

The client now reports its actual durable claim kind to its flow through optional call-local SubmitInput.onClaim. New claim → alreadySent=false on the first definitive rejection; saved/pending claim → true. The existing outcome shape is unchanged. The callback and its metadata are never put into a request or durable record; a contract regression asserts the exact wire keys. Existing error object identity, identity validation, idempotency, recovery, consent, acknowledgement and repeat behavior are retained. Only completed receipts can use the existing “finished your earlier request” status text; processing/needs-attention and distinct claimed-device feedback remain truthful. No server, money movement, permission, migration, private configuration, language catalog or production configuration change.

| Case | Expected / actual observed | Result / evidence |
| --- | --- | --- |
| First HTTP409 rejection, zero earlier requests, EN/AR | One POST, all-rejected receipt, basket retained, alreadySent=false, no earlier-request message | PASS, [web tests](../../../../../apps/web/src/components/stale-notice.test.tsx), [green](green-web.txt) |
| Actual later replay of the same all-rejected original draft, EN/AR | Original receipt, one total POST/zero extra, alreadySent=true, earlier-request status visible | PASS, [same tests](../../../../../apps/web/src/components/stale-notice.test.tsx) |
| Cached HTTP202 processing receipt, EN/AR | Original receipt, truthful automatically updating processing status, no “finished” message | PASS, [same tests](../../../../../apps/web/src/components/stale-notice.test.tsx) |
| Cached needs-attention receipt, EN/AR | Original receipt and attention details; no “finished” message | PASS, [same tests](../../../../../apps/web/src/components/stale-notice.test.tsx) |
| First201 and saved201/409/202 claim provenance | First result false, saved replay true; same result identity, one POST, unchanged durable cart, no pending attempt, exact request keys | PASS, [contract test](../../../../../packages/contracts/test/checkout-origin.test.ts), [green](green-origin.txt) |
| Fresh first submission and claimed-device receipt controls, EN/AR | No invented earlier message; specific other-device notice retained | PASS, original six cases retained |
| Real IndexedDB original stale draft, Chromium159 with Web Locks | Original receipt/order, two original previews, one total POST/zero extra, notice visible, stock2/held1/available1, zero payment attempts | PASS, [results](browser-stale-original/2026-12-10T21-52-40-156Z/results.json), [screen](browser-stale-original/2026-12-10T21-52-40-156Z/chromium-with-locks/b-earlier-result-no-post.png) |
| Real IndexedDB original stale draft, Firefox118 without Web Locks | Same assertions; genuine absent navigator.locks on a secure loopback origin, no API-property injection | PASS, [results](browser-stale-original/2026-12-10T21-52-40-156Z/results.json), [screen](browser-stale-original/2026-12-10T21-52-40-156Z/firefox-without-locks/b-earlier-result-no-post.png) |
| Native Samsung / integrated D22 / full milestone | Not executed or accepted by these source checks | PENDING; do not promote acceptance |

Test first: [red-web.txt](red-web.txt) exit1, six reviewed display failures/eight controls passed; [red-contracts.txt](red-contracts.txt) exit1, first409 origin failed/201+202 controls passed. After the correction:

```text
npm test --workspace @sah/web -- src/components/stale-notice.test.tsx src/components/tracked-receipt.test.tsx src/components/claimed-repeat.test.tsx src/components/receipt-refresh.test.tsx src/components/checkout-navigation.test.tsx src/components/purchase.test.tsx
exit0;62/62 in6 suites (green-web.txt)
npm test --workspace @sah/web
exit0;255/255 in19 suites (full-web.txt)
npm test --workspace @sah/contracts
exit0;220/220 in13 suites (green-contracts.txt)
npm test --workspace @sah/contracts -- test/checkout-origin.test.ts
exit0;3/3 at committed745a28d (green-origin.txt)
node node_modules/jest/bin/jest.js --config apps/mobile/package.json --runInBand
exit0;209/209 in20 suites (full-mobile.txt)
npm run typecheck --workspace @sah/contracts
npm run typecheck --workspace @sah/web
node node_modules/typescript/bin/tsc -p apps/mobile/tsconfig.json --noEmit
all exit0 (typechecks.txt)
npm run build --workspace @sah/web
exit0 (build.txt)
```

The initial contract typecheck found a missing required makerName in the new synthetic fixture ([excerpt](typecheck-initial.txt)). Adding its display label corrected the test's static type; no production type or assertion was weakened. The focused origin suite was rerun afterward at745a28d. The full contract suite passed before that label-only test change; all product source was identical. This branch does not include separate PR142's five pickup refund tests, hence209 mobile tests here and214 in PR142. Console files have terminal trailing spaces/redundant blank lines normalized, with assertions/results unchanged. Both intentional red logs remain preserved.

The [repeatable browser runner](browser-stale-original.mts) retains every original assertion. Its imports/output location are adjusted only for this new directory. It was rerun because receipt source/claim metadata changed after independent review, with apps/packages clean at the committed source. Use the four local PLAYWRIGHT_MODULE, AXE_CORE_PATH, FIREFOX_PLAYWRIGHT_MODULE and FIREFOX_BIN values from the [initial run instructions](../README.md), then:

```powershell
node --import tsx docs/delivery/qa/m1-stale-notice-fix-2026-12-10/revision-2/browser-stale-original.mts
$LASTEXITCODE
```

Actual exit0, both engines PASS. Chromium build `w6-2e2cc81c-60b2-4c61-8838-ac4e4ba3ef16`, database `sah_test_e38c3d910d7a`, intent `2983f854-c61f-875c-93b8-4f616faadd97`, order `1f866183-45b8-4eab-9e30-2183afbf913f`. Firefox build `w6-b30d3edd-b4df-4796-9041-cd22834d4a5a`, database `sah_test_3b8efa0e74c1`, intent `29075238-1daf-86c7-a183-800491fdb932`, order `46618340-7b0a-426d-b112-0c73c77624ee`. Both retained fresh marker-owned databases contain synthetic held orders with no payment attempts/references. All six new screenshots were inspected and contain only controlled synthetic/fake-card data, no personal data, credentials or secret payment fields. No existing sandbox order/stock/config/device setting or Stripe TEST configuration was changed, and no agent handled provider keys or called Stripe. Harness cleanup returned successfully and KEEP_TEST_DB=1 retains only owned fixtures.

The revision2 manifest hashes canonical Git-index blobs, excluding itself. The original17 hashes remain unchanged and cover their historical scope only. Final QA must assess the updated PR head/current base, actual product risk, required CI and these bounded results before integration. No old unexecuted acceptance row is marked passed.
