# CX-4 · Web & client contract (Codex)

You own the client contract that both apps use, the EN/AR catalogs, the shared presenter and basket logic, the Next.js web app (customer, maker, staff console), the browser tests and the web half of Stripe test mode. Mobile (CL-1, in Claude) depends on your contract; you never wait for mobile.

## Historical integrated CTO4 parallel assignment

Atlas assigns Rami W1 exclusively in `packages/contracts/`, `apps/api/test/contracts.test.ts` and its W1 handoff. Kareem temporarily owns W2 exclusively in `packages/i18n/` and `docs/delivery/handoffs/W2.md` under this lane's Task 2 requirements. The paths do not overlap. Neither worker edits root manifests/lockfiles or the API manifest; Atlas integrates those requests. This split lasts until W1/W2 integrate or Atlas records reassignment. Independent review remains separate; no native session is represented as Claude.

## Historical integrated CTO5 shared-flow assignment

W1 and W2 are integrated. Rami now owns W3 exclusively in `packages/contracts/` and `docs/delivery/handoffs/W3.md`, implementing Plan 02 Task 3 and its binding R3/R4 consent/cart/recovery amendments. Noor's concurrent M1 native Work shell owns only `apps/mobile/` and its handoff, consuming the integrated W1/W2 exports without changing contracts. W3 keeps existing exports compatible and announces additions/shape changes in its changelog and handoff. Do not edit `packages/i18n/`, mobile, root manifests/locks or API files; request changes from the owner. Atlas alone integrates root dependencies. Durable cross-tab/cart proofs must use real IndexedDB transactions with Web Locks disabled, rather than the memory fixture adapter. Independent QA accepts each exact current revision separately.

## Historical integrated CTO5 web assignment after W3

After W3 PR #20 integrated, Rami implemented W4 exclusively in `apps/web/` and `docs/delivery/handoffs/W4.md` on `cx4/W4-web-journeys`. Initial reservation `rami-w4-mx37ove6` epoch1 is historical; the final epoch3 source `ce1d909d` integrated in PR #24 at `d5f8e260` after separate exact-head/base QA `6113023043` and required CI. The fixture slice is integrated and its source/review owners surrendered. Live API integration remains dependent on the real O3/O4/O5/payment prerequisites; L3 has integrated. Binding Plan02Task7/R3/R4 requirements and shared contract ownership remain. Any new work needs its own current shared reservation and exclusive scope; this historical assignment does not authorize another launch.

## Integrated CTO6 L3 contract promotion

W1–W5 source slices are integrated, while live API and acceptance gates remain separate. Rami completed bounded W1-L3, the existing Plan02Task1 L3-gated contract smoke, in the two exclusive paths `apps/api/test/contracts.test.ts` and `docs/delivery/handoffs/W1-L3.md`. Reservation `rami-w1l3-mx3cpjj4` / actual `/root/rami_l3_contracts` submitted `3a9dcb3e` and surrendered. PR #26 head `b4eb6e18` / base `b6ddc4ae` integrated at `55b2809e` after separate Lina COMMENT `6114032016` and real PostgreSQL16 CI: markets/personas/sessions/Me and 401 assertions actually ran, API90 passed with twelve other TODOs unchanged and pending. Source and reviewer used explicitly applied `gpt-6.2-sol/medium`; runtime-confirmed values remain unavailable. This historical closed assignment authorizes no further edits or launch. No A01–A12 acceptance is inferred.

## CTO7 existing O2/O3 real contract gate

After accepted O3 integration and satisfactory current checks, Atlas assigns Rami bounded `W1-O3`, promoting only the existing O2/O3 public listing/discovery TODO in `apps/api/test/contracts.test.ts`, with own handoff `docs/delivery/handoffs/W1-O3.md`. Use the real owned `freshWorld` fixture, real routes and published `PublicListing`/`Discovery` schemas; exercise availability after an actual reservation, pinned versions/allergens and private-safe market browsing. Keep health, the integrated L3 test and all eleven other gated TODOs byte-identical/in order. No application, seed/helper, schema/client, root/manifest or other handoff edits are delegated. Source and separate QA use supported requested `gpt-6.2-sol/medium`, with runtime-confirmed values unavailable. Require real PostgreSQL16 CI; no mocked integration or A-case pass. Fresh shared capacity/path reservation and `cx4/W1-O3-discovery-contract` claim precede one actual launch.

## CTO7 R4-A6/W8 contract coordination

O1C is a bounded domain prerequisite to the existing R4-A6 requirement: stable maker/listing/quantity logical contents shared by server and client, alongside the unchanged version digest. O4 derives buyer/market-scoped claim families from owned immutable offers and adds canonical optional `basketContentsDigest` to purchase views. Subsequent CX-4 W8 implementation must compute/persist expected logical metadata from the actually reviewed offers and make the three typed `purchase_in_progress` conflict checks agree on receipt, restoration and review. Permit a cross-version logical match only with the required nonempty matching metadata, correct market/distinct purchase and material terms conflict; retain strict success/claimedBy/version/card/revision and legacy stored-record checks. Do not drop claim safety checks. Validate explicit repeat against buyer/market/family; revisions retain the parent/maker successor constraint.

O4 also provides the minimal real checkout attention inbox and OPS actions before F7. W8 must add the compatible typed checkout section/action contract and ensure it is not silently stripped by the existing payment-review schema. F7 later composes full Finance sections into the same canonical route. Fixture-only precursors, if separately scoped, do not complete W8; its real integrated gate and A01–A12 remain dependent on accepted server work and actual evidence. This coordination text authorizes no concurrent contracts writer during the bounded W1-O3 assignment.

## Canonical paths

- `packages/contracts/` (schemas, client, ids, checkout-once, checkout-flow, basket, presenter, fixtures; all of it)
- `packages/i18n/`
- `apps/web/`
- `apps/api/test/contracts.test.ts`, `apps/api/scripts/e2e-reset.ts`
- `docs/qa/p1-device-checklist.md`, `docs/runbooks/founder-demo.md` (together with CL-1)

## The contract is a published interface

- **Version it.** Every change to `packages/contracts/src/schemas.ts` or `fixtures.ts` updates `packages/contracts/CHANGELOG.md` with what changed and which screens are affected.
- **Grow it compatibly.** Prefer adding an optional field; never remove or rename one without a migration note.
- **Feed it from the server.** Turn the response examples in the server lanes' handoff notes into schemas and fixtures. Fixtures must pass the consistency test (seller, listing, changed value and sums agree).
- **Announce it.** The first publication (W1) is gate G2: write `docs/delivery/handoffs/W1.md` listing every export and fixture, so CL-1 can start mobile.

## Tickets, in order

| Ticket | Plan | Start prompt |
|---|---|---|
| W2 | P02 Task 2 | "You are CX-4. Do ticket W2 (EN/AR catalogs, formatting, bidi isolation)." |
| W1 | P02 Task 1 | "You are CX-4. Do ticket W1 (contract v0 and fixtures). Include the corrected fixtures and their consistency test. Contract tests against the real API switch on as each server ticket merges; until then they are marked pending with the ticket that enables them." |
| W3 | P02 Task 3 | "You are CX-4. Do ticket W3 (presenter, countdown, basket, checkout flow)." |
| W4 | P02 Task 7 | "You are CX-4. Do ticket W4 (web customer and maker pages) against the fixtures, then switch to the real API once L3 and O4 are merged. CORS and serverNow are owned by the server plan: do not edit apps/api." |
| W5 | P02 Task 8 + R2-14g (client) | "You are CX-4. Do ticket W5 (staff console), including the money-trail fields of R2-14g." |
| W8 | The R3 and R4 client amendment tables (P02 Task 1) | "You are CX-4. Do ticket W8: build the shared and web parts of R3-A1–A5 and R4-A6/A7 test-first. In the handoff note, ask CL-1 to confirm the three R3 probes in tools/plan-checks/scenarios.test.mts now pass." |
| W6 | P02 Task 9 | "You are CX-4. Do ticket W6 (browser E2E, accessibility, founder demo runbook). Browser tests use their own run database with an owner token." |
| W7 | P02 Task 10 (web) | "You are CX-4. Do ticket W7 (web Stripe test mode). Publishable test keys only, entered by a founder." |

Review every mobile pull request from CL-1 that touches the contract's use.
