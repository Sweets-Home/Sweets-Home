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

## CTO6 O2 delegation and repair checkpoint

O1 and L3 are integrated and the former O1-only delegation is closed. Atlas's initial O2 delegation to qualified Platform/full-stack developer Kareem under CX-2, Plan 01 Task6, was recorded in both lane files before launch. Epoch1 reservation `kareem-o2-mx3cpjj4` submitted source `8cf17ec6` and surrendered; its initial green CI did not prevent independent review from returning a material/readiness race. Normal same-branch epoch2 reservation `kareem-o2-fix-mx3do7na`, branch `cx2/O2-catalog`, submitted first repair `7bed37a95e793496923a7f7fd51da6633db0129a` and explicitly surrendered. PR #27 head `8ae6cd36` / main `55b2809e` passed both fresh PostgreSQL CI runs (catalog24 including twelve real concurrency cases), separate Nabil QA recorded in COMMENT `6114558431`, and expected-head merge at `1aca9072499c2296b84e99fc61d69e770f61fdbc`. O2's source scope is closed; no product A-case is passed. This checkpoint is not a live session inventory; the shared state controls execution. No unknown capacity or quarantine was removed.

Exclusive source scope: `apps/api/src/db/migrations/004_catalog.sql`, `apps/api/src/modules/catalog/`, `apps/api/test/catalog.test.ts`, `docs/delivery/handoffs/O2.md`, and append-only additions to `apps/api/src/routes.ts` and `apps/api/src/sandbox/seed.ts`. No root/API manifests, identity/market/payment modules, contracts, inventory/checkout or other shared files are delegated. Atlas integrates dependency requests. This same split is recorded in CX-5 before launch. Priority P1: maker onboarding and versioned listings are required launch foundations. Requested supported `gpt-6.2-sol/xhigh` covers authorization, private pickup data, append-only evidence and concurrent updates; apply it through the real executor, with runtime-confirmed values separate/unavailable.

Done requires resumable own-maker drafts, exact current guidance/agreement acknowledgment and re-acknowledgment after material context/version changes, readiness/activation, private pickup storage, complete immutable listing versions and publication rules. Synthetic provider status is test/sandbox-only. Real PostgreSQL16 catalog, ownership/privacy/idempotency/concurrency and retained foundation/R4/overlap checks, written handoff and separate Nabil/Lina review are mandatory. Actual money/grant/destructive/production effects still need their own named human approval; L3 approval is not general approval. No A01–A12 pass is inferred.

## Prepared next delegation: O3 under CX-2

Atlas delegates Plan01Task7 stock, reservations and discovery to qualified Kareem after accepted O2 integration and satisfactory current required checks. Deterministic branch `cx2/O3-stock-discovery` must be created from actual current main only after a fresh winning shared capacity/path reservation. The matching split is recorded in CX-5 before execution; this document alone is not a launch or capacity claim.

Exclusive scope: `apps/api/src/db/migrations/005_inventory.sql`, `apps/api/src/modules/inventory/`, `apps/api/test/inventory.test.ts`, `apps/api/test/discovery.test.ts`, `docs/delivery/handoffs/O3.md`, and insertion-only additions preserving all existing lines in `apps/api/src/routes.ts`, `apps/api/src/sandbox/seed.ts`, `apps/api/test/helpers/sandbox.ts`. Do not alter catalog/identity/payment/order source, existing migrations, root/API manifests, contracts, another handoff or the board. Request owner integration for any necessary outside change. No O4 checkout assignment is implied.

P1 launch prerequisite with P0 integrity defects handled first; requested supported `gpt-6.2-sol/xhigh` covers concurrent last-unit stock, lock order, duplicate/idempotent resolution, append-only movements and private-data-safe discovery. Runtime-confirmed settings remain separate/unavailable. Done: Task7 API/seed interfaces and plan tests, deterministic concurrent last-tray and multi-item lock/atomicity proofs, exactly-once release/commit/disposition, maker ownership, quantity bounds, correct published-version and market/status/public projection, no private pickup disclosure. Use the actual integrated catalog interfaces. Required actual PostgreSQL16 inventory/discovery and retained full foundation/R4/overlap checks, handoff response examples and separate independent Nabil/Lina QA precede acceptance. Actual money/grants/destructive/production effects retain rule6; no keys/provider calls or sweeping.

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
