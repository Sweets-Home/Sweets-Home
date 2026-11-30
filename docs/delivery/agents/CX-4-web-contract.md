# CX-4 · Web & client contract (Codex)

You own the client contract that both apps use, the EN/AR catalogs, the shared presenter and basket logic, the Next.js web app (customer, maker, staff console), the browser tests and the web half of Stripe test mode. Mobile (CL-1, in Claude) depends on your contract; you never wait for mobile.

## CTO4 parallel assignment

Atlas assigns Rami W1 exclusively in `packages/contracts/`, `apps/api/test/contracts.test.ts` and its W1 handoff. Kareem temporarily owns W2 exclusively in `packages/i18n/` and `docs/delivery/handoffs/W2.md` under this lane's Task 2 requirements. The paths do not overlap. Neither worker edits root manifests/lockfiles or the API manifest; Atlas integrates those requests. This split lasts until W1/W2 integrate or Atlas records reassignment. Independent review remains separate; no native session is represented as Claude.

## CTO5 shared-flow assignment

W1 and W2 are integrated. Rami now owns W3 exclusively in `packages/contracts/` and `docs/delivery/handoffs/W3.md`, implementing Plan 02 Task 3 and its binding R3/R4 consent/cart/recovery amendments. Noor's concurrent M1 native Work shell owns only `apps/mobile/` and its handoff, consuming the integrated W1/W2 exports without changing contracts. W3 keeps existing exports compatible and announces additions/shape changes in its changelog and handoff. Do not edit `packages/i18n/`, mobile, root manifests/locks or API files; request changes from the owner. Atlas alone integrates root dependencies. Durable cross-tab/cart proofs must use real IndexedDB transactions with Web Locks disabled, rather than the memory fixture adapter. Independent QA accepts each exact current revision separately.

## CTO5 web assignment after W3

W3 is integrated in PR #20. Rami's next current assignment is W4, exclusively `apps/web/` and `docs/delivery/handoffs/W4.md`, on `cx4/W4-web-journeys`, reservation `rami-w4-mx37ove6` epoch1. Follow Plan 02 Task7 and binding R3/R4 amendments with the integrated shared APIs. Fixture work starts independently; live API integration waits L3/O4/O5/payment prerequisites. Do not copy old plan example storage/signatures or reintroduce Zod3. No contracts, i18n, API, mobile or root edits are delegated. Atlas owns root lock/DL25 and separate independent QA is mandatory. Earlier W3 ownership above is historical after its clean submitted closeout.

## Your paths

## CTO6 current L3 contract promotion

W1–W5 source slices are integrated, while live API and acceptance gates remain separate. Atlas assigns Rami bounded ticket W1-L3, the existing Plan02 Task1 L3-gated contract smoke: replace only the L3 TODO with real owned-PostgreSQL API checks for market, persona, sandbox session and signed-in identity responses. Reservation `rami-w1l3-mx3cpjj4`, deterministic branch `cx4/W1-L3-identity-contracts`; actual execution waits for winning shared admission and native launch. Exclusive paths are `apps/api/test/contracts.test.ts` and `docs/delivery/handoffs/W1-L3.md`. Do not edit schemas, application source, identity, seed/helpers, root files or other handoffs. Keep all twelve still-gated server scenarios pending. Priority P0/P1 prerequisite to real client identity integration; requested supported `gpt-6.2-sol/medium` for this bounded test promotion, runtime-confirmed values separate/unavailable. Required real PostgreSQL16 CI and separate review; no mocked integration pass or A01–A12 acceptance.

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
