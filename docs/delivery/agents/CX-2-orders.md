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

## Historical integrated O3 delegation under CX-2

O3 PR #29 actually integrated at `8bae9631` after separate exact-head/current-main Nabil QA recorded as COMMENT `6115013431`, both real PostgreSQL CI runs, inventory11/discovery4 and API129 with twelve existing TODOs. Its source and reviewer each surrendered. The following scope is historical and authorizes no restart.

Atlas delegates Plan01Task7 stock, reservations and discovery to qualified Kareem after accepted O2 integration and satisfactory current required checks. Deterministic branch `cx2/O3-stock-discovery` must be created from actual current main only after a fresh winning shared capacity/path reservation. The matching split is recorded in CX-5 before execution; this document alone is not a launch or capacity claim.

Exclusive scope: `apps/api/src/db/migrations/005_inventory.sql`, `apps/api/src/modules/inventory/`, `apps/api/test/inventory.test.ts`, `apps/api/test/discovery.test.ts`, `docs/delivery/handoffs/O3.md`, and insertion-only additions preserving all existing lines in `apps/api/src/routes.ts`, `apps/api/src/sandbox/seed.ts`, `apps/api/test/helpers/sandbox.ts`. Do not alter catalog/identity/payment/order source, existing migrations, root/API manifests, contracts, another handoff or the board. Request owner integration for any necessary outside change. No O4 checkout assignment is implied.

P1 launch prerequisite with P0 integrity defects handled first; requested supported `gpt-6.2-sol/xhigh` covers concurrent last-unit stock, lock order, duplicate/idempotent resolution, append-only movements and private-data-safe discovery. Runtime-confirmed settings remain separate/unavailable. Done: Task7 API/seed interfaces and plan tests, deterministic concurrent last-tray and multi-item lock/atomicity proofs, exactly-once release/commit/disposition, maker ownership, quantity bounds, correct published-version and market/status/public projection, no private pickup disclosure. Use the actual integrated catalog interfaces. Required actual PostgreSQL16 inventory/discovery and retained full foundation/R4/overlap checks, handoff response examples and separate independent Nabil/Lina QA precede acceptance. Actual money/grants/destructive/production effects retain rule6; no keys/provider calls or sweeping.

## CTO7 R4-A6 prerequisite: O1C shared logical basket digest

The independent O4 prerequisite review found a concrete cross-version claim gap: O2 publication creates a new listing-version ID, so two devices reviewing the same product quantities before and after a price/allergen publication have different version-based basket digests. R4-A6 still requires one existing purchase or a typed fresh-consent conflict. Atlas adds bounded technical prerequisite O1C to that approved requirement, with no new product policy. Qualified canonical Orders developer Omar owns only `packages/domain/src/fingerprint.ts`, new `packages/domain/test/contents-digest.test.ts`, and `docs/delivery/handoffs/O1C.md`, on `cx2/O1C-claim-contents-digest` after fresh shared admission and deterministic current-main branch creation.

Publish browser/native-compatible `basketContentsDigest` over canonical maker IDs, stable listing IDs and summed positive safe-integer quantities. Reorder, split-line and listing-version changes preserve this logical digest; different maker/listing/quantity changes it. Validate empty/malformed identity and invalid/overflowing quantities consistently with the existing domain digest. Keep `basketDigest` and `basketFingerprint` outputs and all existing tests unchanged. The function is not a purchase ID, authorization or consent check; the server scopes a claim family to the authenticated buyer and market and derives inputs from owned immutable offers. CX-4 later computes expected metadata from actually reviewed offers. No POST bucket supplied by the buyer may select authority.

Priority P0 foundation prerequisite for duplicate-purchase integrity. Requested supported `gpt-6.2-sol/xhigh`; exact runtime confirmation separate/unavailable. Require existing domain60 plus meaningful new normalization/distinction/cross-version/overflow/UTF-8 fallback and browser-compatible vectors, package typechecks, retained CI and separate Nabil/Lina/Rami QA. No other domain, root, API, client or policy edits are delegated. This prepared scope is not a launch.

## CTO7 conditional O4 implementation scope

O4 starts only after O3 and O1C are actually independently accepted and integrated, current required checks are satisfactory, and a fresh exclusive admission/branch claim succeeds. Atlas assigns qualified Kareem under the matching CX-2/CX-5 split; CX-3 separately records the bounded payment/setup/OPS delegation. Own `apps/api/src/db/migrations/006_orders.sql`, `apps/api/src/policy.ts`, `apps/api/src/modules/orders/`, `apps/api/test/checkout.test.ts`, `docs/delivery/handoffs/O4.md`, new `apps/api/src/modules/payments/routes.ts`, and the minimal checkout-only `apps/api/src/modules/operations/checkout-recovery.ts` and `routes.ts`. Shared `apps/api/src/routes.ts`, `apps/api/src/jobs/registry.ts` and `apps/api/src/sandbox/driver.ts` are insertion-only. Do not edit domain, inventory/catalog/identity, existing migrations, contracts, API/root manifests or another handoff. CX-4 exclusively owns the parallel API contract test.

Follow every binding R2/R3/R4 Task8 table over obsolete examples. Use O1C's logical digest for buyer/market-scoped claim-family serialization while retaining the version digest for consent/material-body checks and recent lookup; expose additive canonical `basketContentsDigest` in views. Keep equivalent previews, changed-card/contents/terms, explicit repeats and unique parent/maker revision successors distinct. Derive all claim material from owned immutable offer records. The matching W8 typed-conflict/client-restoration changes remain required before integrated acceptance; never weaken general `claimedBy` binding to accept a different basket.

Implement real market-scoped OPS attention projection and idempotent audited Admit now/Reject with reason through the same per-maker locks/checks as normal admission, with existing OPS authority rechecked after waits and before disclosing/replaying a result. The canonical `/v1/ops/payment-review` route has one owner; F7 later composes its financial sections into this route. Minimal checkout recovery is not full Finance functionality. Under the paired CX-3 delegation, bring the approved `payment_attempts` table and one-live-attempt index from Task11 forward into additive006 for actual succeeded-amount reads and synthetic PostgreSQL test rows. No charge writer/provider call is included; F3 owns those and must not recreate the moved DDL in008. Unadmitted portions have no hold and zero charge; never infer a charge from an order's total.

Preserve 15-minute offers and 30-minute recovery. The reachable timeout/manual/backstop race rejects expired terms once with a fresh offer and then permits one freshly consented successor; separately label a seeded unexpired-attention case to exercise successful manual admission under contention. Do not extend deadlines or introduce earlier OPS visibility. O4 preserves the 30-minute maker-response deadline; O5 introduces `order.response_expiry` enqueue and its real handler together, avoiding missing/no-op jobs. O4 implements its own checkout recovery handlers fully.

Priority P1 with integrity blockers P0; supported requested `gpt-6.2-sol/xhigh`, runtime values separate/unavailable. Done includes every Task8/amendment test, real two-transaction lock observations with the four lock cases each executed20times, post-registration two-second receipt without another connection under saturation, process-wide four-permit admission before connection acquisition with pool headroom, bounded backoff/durable per-maker recovery, ownership/privacy/idempotency and exact wire examples. Use O3's new-order admission versus established-order advisory/reservation/ascending-stock resolution order; never prelock stock before established-order resolution. Require real PostgreSQL16/full CI and separate exact-head/current-main technical/security QA. Actual money execution, grants, destructive or production effects require separate named human signoff; fake setup/read substrate do not authorize live effects. A01–A12 remain unverified.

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
