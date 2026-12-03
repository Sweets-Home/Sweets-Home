# M2-REPEAT-GUARD — mobile receipt repeat integrity

## Done

- Repaired the five failures in the independent mobile recheck recorded in PR #84 comment `7365823042`. Worked from local source `efab70796dae7bddc40233d7cdaca0918c47bc6a`, which represents the runtime of main `993600c0dd42ea60d87bb30183298fb842b1154f`, tree `b644b5cbd322c656bc75db0a70f4aab8688ca361`. Verified the four modified source preimages and all six integrated web-recovery postimages against that main.
- A receipt can start a new request only for the selected market, the displayed nonempty cart and a matching complete, fully rejected base purchase. A canonical contents digest takes precedence. Receipts without it must match the exact listing-version digest. Orders, pending makers, needs attention and known revisions suppress the action. A tracked own rejection still uses the shared Send again controller.
- The repeat action carries the displayed cart and full receipt into one buyer transaction. The transaction checks for pending consent, matches the saved cart identity and version through the shared repeat method, checks current view and buyer scope up to the staging boundary, then writes the generation and `repeatOf` link. A separate request still requires fresh review and an explicit placement tap.
- The result view resets with the authenticated session, client, market, backend or intent. Receipt reads require the requested intent and market. Deferred results and actions from a previous view cannot render there or navigate the newer view. A write already submitted to the native adapter may commit to its original buyer, and its completion cannot route or update a different buyer's view.

## Tests run (commands and results)

- Before the fix, `npm test -w @sah/mobile -- repeat-guard` reported the five expected failures reproduced by the copied independent checks. The matching repeat control and all 87 retained mobile tests passed.
- After the fix, `npm test -w @sah/mobile` passed 116 tests across 15 suites, including all 87 retained tests and 29 new repeat checks. The checks cover both serial orderings with pending consent, exact preservation of the pending body and key, stale persisted carts, wrong markets and intents, canonical and legacy binding, ineligible receipt states, storage failures, rapid taps, buyer/client/market/backend/intent changes and unmount. The protected default-client tests give the old buyer access and return 404 for the new buyer, including when the prior response arrives late. The valid repeat tests use a fresh native store instance and require review and explicit placement. The own rejection test preserves the shared Send again path.
- `npm test -w @sah/web -w @sah/contracts -w @sah/i18n -w @sah/domain` passed 169 web, 202 contracts, 32 i18n and 101 domain tests.
- `npm run typecheck`, `npm run typecheck -w @sah/mobile`, `npm run build -w @sah/web` and `git diff --check` passed.

## Contract

The change uses the existing transaction, receipt, canonical digest, checkout controller and `repeatOf` contracts. The two retained tests that directly construct a repeat now use matching synthetic receipt metadata and keep their prior assertions.

## Requests to other lanes

- Atlas, publish the six scoped postimages and obtain independent Finance QA of the current PR head and base with the required hosted checks.

## Known gaps

Local regressions use mocked native storage and synthetic server responses, including token-scoped receipt access through the actual default mobile client. Physical-device restart and accessibility, bilingual approval, Stripe proof and A01–A12 acceptance remain separate. The existing web browser/API rehearsal was outside this mobile repair.

## Next ticket can start (yes or no, and why)

Yes, independent source review can start once the candidate is published. Whole W8 acceptance also requires the current hosted and independent integration evidence.
