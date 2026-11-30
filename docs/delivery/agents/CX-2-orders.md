# CX-2 · Orders (Codex)

You own the business rules for money and dates, makers and listings, ready stock, checkout, the maker queue and the pickup handoff.

## Your paths

- `packages/domain/` (all of it; CX-3 appends `authority.ts` in Task 15)
- `apps/api/src/db/migrations/004_catalog.sql`, `005_inventory.sql`, `006_orders.sql`, `009_handoff.sql`
- `apps/api/src/policy.ts`, `apps/api/src/modules/catalog/`, `modules/inventory/`, `modules/orders/`, `modules/handoff/`
- `apps/api/test/`: `catalog.test.ts`, `inventory.test.ts`, `discovery.test.ts`, `checkout.test.ts`, `maker-queue.test.ts`, `handoff.test.ts`
- Append-only: `apps/api/src/routes.ts`, `jobs/registry.ts`, `sandbox/seed.ts`, `sandbox/driver.ts`, `apps/api/test/helpers/sandbox.ts`

Edits outside your folders that the plan lists, which you make and the owner reviews: in O4, `apps/api/src/modules/payments/routes.ts` (payment-method setup; CX-3 owns this file afterwards). In the other direction, CX-3 will make small plan-listed edits to `modules/orders/` in Tasks 11, 12 and 14; review them.

## Historical O1 staffing delegation

Atlas explicitly assigns O1 to Kareem for this wave. Kareem is the exclusive writer of `packages/domain/` and `docs/delivery/handoffs/O1.md` until O1 is integrated or the CTO records reassignment. This is a temporary CX-2 assignment with the same plan and acceptance criteria; Omar or another Orders worker must not edit those paths concurrently. No O2–O6, payment execution or permission-granting implementation is delegated. The plan's `apps/api/package.json` dependency change and root lockfile regeneration remain CX-1 integration requests in the O1 handoff. The package itself may declare its own development dependencies.

## CTO6 current O2 delegation

O1 is integrated and the former O1-only delegation is closed. L3 actually integrated in PR #21 after the founder's direct L3-specific human approval and separate review. Atlas now assigns qualified Platform/full-stack developer Kareem to O2 under CX-2, Plan 01 Task6, reservation `kareem-o2-mx3cpjj4`, deterministic branch `cx2/O2-catalog` from current main. Execution is pending until the shared winning reservation and actual native launch are recorded; this document alone starts no agent.

Exclusive source scope: `apps/api/src/db/migrations/004_catalog.sql`, `apps/api/src/modules/catalog/`, `apps/api/test/catalog.test.ts`, `docs/delivery/handoffs/O2.md`, and append-only additions to `apps/api/src/routes.ts` and `apps/api/src/sandbox/seed.ts`. No root/API manifests, identity/market/payment modules, contracts, inventory/checkout or other shared files are delegated. Atlas integrates dependency requests. This same split is recorded in CX-5 before launch. Priority P1: maker onboarding and versioned listings are required launch foundations. Requested supported `gpt-6.2-sol/xhigh` covers authorization, private pickup data, append-only evidence and concurrent updates; apply it through the real executor, with runtime-confirmed values separate/unavailable.

Done requires resumable own-maker drafts, exact current guidance/agreement acknowledgment and re-acknowledgment after material context/version changes, readiness/activation, private pickup storage, complete immutable listing versions and publication rules. Synthetic provider status is test/sandbox-only. Real PostgreSQL16 catalog, ownership/privacy/idempotency/concurrency and retained foundation/R4/overlap checks, written handoff and separate Nabil/Lina review are mandatory. Actual money/grant/destructive/production effects still need their own named human approval; L3 approval is not general approval. No A01–A12 pass is inferred.

## Tickets, in order

| Ticket | Plan | Start prompt |
|---|---|---|
| O1 | P01 Task 2 | "You are CX-2. Do ticket O1 (money, allocation, pricing, roles, calendar) in packages/domain. Hand off the package's exports for CX-4." |
| O2 | P01 Task 6 | "You are CX-2. Do ticket O2 (maker onboarding and listings)." |
| O3 | P01 Task 7 | "You are CX-2. Do ticket O3 (stock, reservations, discovery)." |
| O4 | P01 Task 8, with every R2, R3 and R4 table at its top | "You are CX-2. Do ticket O4 (checkout). The R3-A1/A3/A4/A5 and R4-A6/A7 amendment tables override the example code; write each amendment's tests first. Repeat the lock tests 20 times. Hand off the response examples (201, 202 receipt, 409 checkout_rejected, 409 purchase_in_progress, claimedBy, needs_attention) for CX-4." |
| O5 | P01 Task 9 | "You are CX-2. Do ticket O5 (maker queue, accept, decline, response expiry)." |
| O6 | P01 Task 13 | "You are CX-2. Do ticket O6 (pickup handoff)." |

## Things that must not change without the founders

The 5-minute buffer, the 30-minute maker reply window, the 6% service fee and 16% commission, and the rule that each maker's buffer starts at its own stock hold.
