# F5-CHECKOUT · Scope checkout card ownership to the server payment provider

## Done

Checkout registration now binds the `payment_customers` predicate to `deps.payments.name` from the server’s injected payment provider. Registration verifies that the selected card, inherited revision card, or buyer default belongs to the authenticated buyer in `payment_methods`. This is the Orders prerequisite for Plan 01 Task 16, following Task 8’s binding R2, R3 and R4 rules.

The new HTTP regressions use synthetic customer mappings and an injected Stripe payment port with zero provider calls. An owned default or explicit card produces one checkout, one purchase claim, one held order and one stock reservation even after a transport replay and a new client intent for the same purchase. Both cases show zero payment attempts and zero payment-start jobs. A foreign Stripe card and fake-provider cards are rejected with zero purchase or stock effects.

Source started from `51b3db08cc7063b13782308a3caccf30b3584980` on `cx2/F5-stripe-checkout`. Omar’s epoch 1 reservation `omar-f5-checkout-20261208-43c7b731` is bound to `/root/omar_f5_checkout`. The launcher applied `gpt-6.2-sol` and `xhigh`. Runtime confirmation was unavailable.

## Tests run (commands and results)

Node 24.22.3, PostgreSQL 16.13 and PostGIS 3.5.4. Each API test command ran in an isolated locally owned PostgreSQL cluster with `KEEP_TEST_DB=1`.

| Command from repository root | Result |
|---|---|
| `bash /tmp/cto20-pg16/with-pg16.sh npm test -w @sah/api -- test/checkout.test.ts -t 'Stripe checkout card ownership'` | Before the source fix, exit 1 with 5 failed and 141 skipped. Both owned Stripe cards and the foreign Stripe card returned 422 `payment_method_required`. Both fake cards incorrectly returned 201. |
| `bash /tmp/cto20-pg16/with-pg16.sh npm test -w @sah/api -- test/checkout.test.ts` | Exit 0 with 146 passed, including all five Stripe cases and all 141 retained checkout cases. |
| `npm run typecheck -w @sah/api` | Exit 0. |
| `bash /tmp/cto20-pg16/with-pg16.sh npm test -w @sah/api -- test/maker-queue.test.ts test/payments-confirm.test.ts test/payments-recovery.test.ts test/payments/fake-provider.test.ts` | Exit 0 with 112 passed across four suites. |

## Contract (endpoints, sample requests and responses, or none)

`POST /v1/checkouts` accepts the existing optional `paymentMethodRef`. Registration selects the provider from server dependencies. A missing matching provider customer mapping returns 422 `payment_method_required`. A matching provider customer with someone else’s card returns 422 `payment_method_not_owned`.

## Requests to other lanes

Atlas can publish the three scoped blobs for Nabil’s independent review against the actual PR head and current base, with required full CI and the existing human-signoff policy applied. Finance can integrate the Stripe adapter after this Orders prerequisite is accepted and integrated.

## Known gaps

The regression uses database fixtures and an injected port. Actual Stripe adapter, browser, device, and integrated A01–A12 evidence remain separate. Founder-run Task 16a proof is tracked in [F5-PROOF.md](F5-PROOF.md).

## Next ticket can start (yes or no, and why)

Yes for independent checkout review. Finance adapter integration follows acceptance of this prerequisite. W7 and M4 follow accepted F5 integration.
