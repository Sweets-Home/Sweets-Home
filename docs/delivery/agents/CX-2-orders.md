# CX-2 · Orders (Codex)

You own the business rules for money and dates, makers and listings, ready stock, checkout, the maker queue and the pickup handoff.

## Your paths

- `packages/domain/` (all of it; CX-3 appends `authority.ts` in Task 15)
- `apps/api/src/db/migrations/004_catalog.sql`, `005_inventory.sql`, `006_orders.sql`, `009_handoff.sql`
- `apps/api/src/policy.ts`, `apps/api/src/modules/catalog/`, `modules/inventory/`, `modules/orders/`, `modules/handoff/`
- `apps/api/test/`: `catalog.test.ts`, `inventory.test.ts`, `discovery.test.ts`, `checkout.test.ts`, `maker-queue.test.ts`, `handoff.test.ts`
- Append-only: `apps/api/src/routes.ts`, `jobs/registry.ts`, `sandbox/seed.ts`, `sandbox/driver.ts`, `apps/api/test/helpers/sandbox.ts`

Edits outside your folders that the plan lists, which you make and the owner reviews: in O4, `apps/api/src/modules/payments/routes.ts` (payment-method setup; CX-3 owns this file afterwards). In the other direction, CX-3 will make small plan-listed edits to `modules/orders/` in Tasks 11, 12 and 14; review them.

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
