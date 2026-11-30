# F0 — Payment preparation questions and risks

## Done

Reviewed the CX-3 preparation assignment against remote `main` at `cd5ee35dfd933d7a78df588879019e99864b4d1a`: `AGENTS.md`, the delivery README, CX-3 lane file, delivery board, Codex walkthrough, Plan 01 global constraints, Tasks 3, 10 and 11, and their applicable R2/R3 rulings. R2-14b and the R3 fee-correction clarification in Task 14 were also checked because the F1 lane explicitly consumes them. No application code, plan, board, permissions or payment configuration changed.

F0 is a documentation preflight. The source baseline contains the plans and setup scripts; the API, domain package and ledger are not implemented there. The findings below concern the delivery schedule and examples that future tickets must implement, rather than defects observed in a running marketplace.

### Rules already settled by amendments

These are implementation and review obligations, not new product-policy questions. The amendment tables override the older code examples.

| Rule | Binding outcome | Proof still required in its implementation ticket |
|---|---|---|
| R2-11a + R3 | Retrieve a known payment object; replay the identical create request with the original key only inside a known provider idempotency window. Outside that window, or when identity/retention is uncertain, reconcile by `attempt_id` before creating anything. | Restart after dispatch with a known object, lost reply before an object is stored, and an unknown outcome beyond the replay window: exactly one provider charge and no speculative replacement. |
| R2-11b + R3 | A late success belongs to its original attempt. An already-canceled or unfulfillable order receives one full refund. | Deliver the late verified success twice; one original attempt, one full refund, no second confirmation or charge. |
| R2-11c | Lock the verified capture first, then read reserved money in a fresh statement. Validate order, currency and successful capture before reserving. | On PostgreSQL 16, reserve 1,200 of a 2,120 capture, then race two 920 requests: one succeeds and the other is refused. Wrong-order, wrong-currency and uncaptured requests fail. |
| R2-11d + R3 | Keep one cash reservation per refund obligation. Retry an unknown outcome under the same provider attempt/key; only a verified failure permits a new provider attempt/key. | A 1,200 refund fails and is resent twice: one reservation, one new send, one settlement journal, 920 still available. |
| R2-11e + R3 | Match the scoped refund/operation identity first, then validate charge, currency and amount. Equal amounts alone are insufficient. | Two equal refunds on one charge remain distinct; another charge, currency or provider scope cannot be matched accidentally. |
| R2-14b + R3 fee correction | Fee corrections update fee and net coherently. Repeated or delayed observations cannot suppress the final correction. | `amount = fee + net` for valid observations; reject an incoherent import; 91 → 70 → 91 posts the final 21 exactly once and ends at 91. Keep deliberate mismatch injection as an invalid-input test, separate from a valid fee-correction fixture. |
| T01 R4 | Run-database cleanup requires positive ownership proof; automatic sweeping stays off. | Platform's six PostgreSQL 16 race proofs and `test:overlap`; finance tests use the published owned-run helper rather than their own reset path. |

## Tests run (commands and results)

Read-only source checks located the dependencies and contract differences:

```sh
rg -n 'divRoundHalfUp|^CREATE TABLE seller_orders|^`apps/api/src/modules/orders/repo.ts`|^### Task (3|10|11):|retrievePayment|replayCreate|cancelPayment|completePaymentSetup' docs/superpowers/plans/2026-11-19-01-server-core-ready-pickup.md
```

Observed references include Task 3's domain import at line 1478, the `seller_orders` table at line 4240, Orders' repository module at line 4885, Task 10's consumed `OrderRow` at line 5993, and Task 11's R3 provider operations at line 6371. The fake's `completePaymentSetup()` example at line 1532 does not take or check the setup/customer identity required by the port comment at lines 1456–1457.

The following integer arithmetic check ran with Python 3.12.14. It verifies the written fixtures only; it does not execute future TypeScript code or prove concurrency, provider behavior or accounting persistence.

```sh
python3 - <<'PY'
import json
net = 2000
half_up = lambda n, d: (n + d // 2) // d
service = half_up(net * 600, 10000)
commission = half_up(net * 1600, 10000)
charge = net + service
maker = net - commission
fee = half_up(charge * 290, 10000) + 30
postings = [charge, -maker, -commission, -service]
assert (service, commission, charge, maker, fee) == (120, 320, 2120, 1680, 91)
assert sum(postings) == 0
assert charge - fee == 2029
reserved = 1200
assert charge - reserved == 920
fees = [91, 70, 91]
deltas = [fees[0]] + [b-a for a,b in zip(fees, fees[1:])]
assert deltas == [91, -21, 21]
assert sum(deltas) == 91
print(json.dumps({'serviceMinor': service, 'commissionMinor': commission, 'chargeMinor': charge, 'makerMinor': maker, 'processorFeeMinor': fee, 'processorNetMinor': charge-fee, 'captureJournalSum': sum(postings), 'refundableAfter1200': charge-reserved, 'feeDeltasMinor': deltas}, sort_keys=True))
print('PASS: arithmetic review only; no provider, database, application, race or acceptance tests executed.')
PY
```

Output:

```text
{"captureJournalSum": 0, "chargeMinor": 2120, "commissionMinor": 320, "feeDeltasMinor": [91, -21, 21], "makerMinor": 1680, "processorFeeMinor": 91, "processorNetMinor": 2029, "refundableAfter1200": 920, "serviceMinor": 120}
PASS: arithmetic review only; no provider, database, application, race or acceptance tests executed.
```

`node --version` returned `v24.22.3`. `git diff --check` passed before commit. No API, provider, database or A01–A12 acceptance tests were run for F0.

## Contract (endpoints, sample requests and responses, or none)

No endpoint or published contract changed. Before the F1/F3 handoffs, CX-3 must publish the concrete provider port, including the binding R3 recovery/cancellation operations and scoped refund-attempt identity. The older `retrieveCharge`/`createRefund(remedyKey)` examples are not sufficient evidence that the amended contract is implemented.

The 2,120 / 1,680 fixture assumes 2,000 discounted product value, zero delivery/tax, 600 bps customer service fee and 1,600 bps marketplace commission. It is a sandbox fixture, not approval of a live payment arrangement or a provider price quotation.

## Requests to other lanes

| ID | Question or required coordination | Owner | Evidence that closes it |
|---|---|---|---|
| F0-D1 | **F1 has an undeclared O1 dependency.** The board says F1 depends on L1, but Task 3 imports `divRoundHalfUp` from `@sah/domain`, created by O1. Please record O1 as a prerequisite, or explicitly split F1 so it does not claim its fake-provider tests pass before the shared domain export exists. Preserve one owner for the root lockfile and API workspace manifest; request any dependency declaration from CX-1 rather than editing shared files from CX-3. | CX-1 schedule/manifest; CX-2 domain export; CX-3 consumer | On the actual merged dependency set: resolve `@sah/domain`, run the Task 3 fake-provider tests plus R2-14b, and typecheck the API. Do not duplicate money arithmetic in Finance to bypass O1. |
| F0-D2 | **F2's order dependency is absent from the board.** The board lists L2 and O1, but Task 10 consumes Task 8's `OrderRow`/`getOrder`; migration 007 references `seller_orders`, and its ledger test creates an order through checkout. Please add the O4 integration dependency, or split isolated journal work from the order-linked payable/statement proof. There is no need to wait for real payments to build the ledger after Orders' contract is available. | CX-1 schedule; CX-2 order contract; CX-3 ledger | Migrations run against the real schema containing `seller_orders`; Task 10's ledger tests pass with a real checkout fixture. A stubbed order or a prose example does not close this integration dependency. |
| F0-D3 | **Freeze the amended provider signatures before consumers integrate.** Task 3 calls the lookup `retrieveCharge`, while the binding R3 text adds `retrievePayment`, `replayCreate` and `cancelPayment`; recovery also needs a way to reconcile an identity-uncertain attempt by scoped metadata. CX-3 can settle the exact typed API within its lane, but F3/F4 and the fake/Stripe/restore-fenced implementations must use the same published port. This is an engineering handoff question, not a request for a new business rule. | CX-3; CX-1 reviews worker/restore consumers; QA reviews behavior | Port/implementation typechecks and tests for known-object retrieval, same-request replay, expired-window reconciliation, `canceled` / `already_captured` / `uncertain`, and the restore fence's handling of every provider operation. No adapter is allowed to silently create a replacement when reconciliation is uncertain. |
| F0-D4 | **Make the fake enforce setup ownership.** The Task 3 port requires `setupId` to belong to `customerRef`, but its fake example simply returns a payment method and ignores both. Implement the ownership rule in F1's fake so sandbox tests can detect cross-customer setup reuse; do not reproduce this permissive example as the accepted contract. | CX-3; QA | Complete one's own synthetic setup successfully; completing another synthetic customer's or an unknown setup is refused and cannot change the caller's payment method. |

## Known gaps

- F1, F2 and F3 are not implemented or integrated by this preparation ticket. The existing amendment tests are requirements, not test results.
- The named human engineering owner, spending envelope and founder-run Stripe test access remain unfilled in the baseline board. F0 does not choose these values, request a key or activate any external payment capability.
- No test-mode or live key was read, supplied, stored or used. No provider request, database sweep, reset, migration or repository permission change was performed.
- The lane's PR-label rule and founder-only merge rule remain in effect. This note does not constitute human sign-off or independent A01–A12 acceptance.

## Next ticket can start (yes or no, and why)

**F1: no, on this baseline.** L1 is not merged, and the fake also needs O1's domain export as described in F0-D1. Once those dependencies are merged and the shared manifest is wired by its owner, CX-3 can start F1 test-first using the binding amendments. Founder-run Stripe access is not required for F1's deterministic fake. F2 must also honor the order-linked dependency in F0-D2. F0 itself is complete and ready for review.
