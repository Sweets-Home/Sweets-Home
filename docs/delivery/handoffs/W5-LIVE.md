# W5-LIVE · Local sandbox staff console

## Done

- Connected the existing Plan 02 Task 8 operations console to the integrated F6/F7 routes in real sandbox mode. Eligible staff can reach Operations from sign-in and navigation. Existing panel and command permissions follow the matrix below.
- Selected the Finance inbox explicitly for an in-market OWN, FIN or LEAD grant. Staff who qualify only for the OPS inbox use the default selector. Checkout resolution still depends on a current scoped OPS grant, including on a Finance response that contains checkout-attention rows.
- Enabled the existing Finance reconciliation form, order timeline and scoped money trail. The trail displays the charge, refund, provider transaction, journal, payable and adjustment evidence required by R2-14g. The reconciliation result shows the server's exact UTC window and import status.
- Scoped panel state to backend mode, API client, person, selected market, inbox view and grant snapshot. A scope change discards in-flight results and prior selections. An authorization denial clears the inbox or order evidence from display. Explicit foreign-market or unauthorized global metadata fails closed. Older projections that omit optional metadata remain compatible.
- Matched the fixture inbox selector and permission checks to the integrated routes and retained the synthetic financial assertions. The fixture continues to skip provider import.

## Tests run

Local source base was the detached runtime snapshot `3d8e71d082ca04643ae8fa1d1cf47815da8a434f`. The five changed source and test file preimages match both original main `d371abd4fe9d20b0f4de7ae5d0d6a3f9286d0b95` and current main `b0e8705b00b925c0d43640aad1f93cce7f9724f6` at the submission check. The coordinator will publish the authorized source blobs on the canonical branch from actual main so omitted local non-runtime files do not affect the remote tree.

| Command | Observed result |
| --- | --- |
| `npm test -w @sah/web -- src/components/OpsConsole.test.tsx src/lib/sandbox.test.ts` | Before source changes, 19 failed and 32 passed. The new cases reproduced missing real staff panels, missing live evidence and an unauthorized fixture inbox response. After implementation, 51 passed. |
| `npm test -w @sah/web -w @sah/contracts -w @sah/i18n -w @sah/domain` | Web 143/143, contracts 202/202, i18n 32/32 and domain 101/101. The untouched baseline web suite separately passed 123/123. |
| `NEXT_TELEMETRY_DISABLED=1 npm run typecheck` | All workspace typechecks passed. |
| `NEXT_TELEMETRY_DISABLED=1 npm run build -w @sah/web` | Production build passed, including both localized Operations routes. |
| Local production `next start` | Both Operations pages showed the development-only shell. The fixture Finance inbox GET and reconciliation POST returned 404. |
| Focused Chromium fixture staff run against local `next dev` | Passed sign-in and navigation, default and explicit inbox URLs, operator pause and resume, scoped counts, order timeline and money evidence, Finance DST reconciliation, Support-only timeline access, and denial of an out-of-market grant. |
| Retained `npm run test:browser -w @sah/web` | The candidate and untouched baseline both stopped before the staff section at `journeys.browser.mjs:225`. The existing two-tab customer order history showed two order links where the assertion expected one. |
| `git diff --check` and `git diff --cached --check` | Passed. |

## Contract

| Existing route | Server role scope |
| --- | --- |
| `GET /v1/ops/payment-review?marketId=…` | OPS for the selected market. |
| `GET /v1/ops/payment-review?marketId=…&view=finance` | OWN, FIN or LEAD for the selected market. The server projects checkout-attention rows for scoped OPS, reconciliation exceptions for scoped FIN, global jobs for platform OWN or FIN, and unattributed exceptions for platform FIN. |
| `POST /v1/ops/payment-review/checkout-children/:childId/{admit,reject}` | OPS for the specified market. The existing idempotency key and command body survive ambiguous responses. |
| `POST /v1/ops/reconciliation/runs` | FIN for `{marketId, localDate}`. Only platform FIN may import provider observations or receive unattributed exceptions. One synthetic response window was `2026-03-08T05:00:00.000Z` to `2026-03-09T04:00:00.000Z` for `America/New_York`. |
| `GET /v1/ops/orders/:orderId/timeline` | OWN, OPS, SUP, LEAD, FIN or COMP for the order's market. |
| `GET /v1/ops/orders/:orderId/money-trail` | OWN, OPS or FIN for the order's market. |
| `POST /v1/ops/markets/:id/{pause,resume}` | OWN or OPS for the specified market with a reason. |

## Requests to other lanes

- Finance and functional QA should review the exact candidate head and current main after required PostgreSQL CI. The coordinator must record the prepared reconciliation action risk and applicable named human approval before merge.
- Refer the reproduced fixture order-history assertion to the separately admitted web recovery owner. The failing browser test remains in place.

## Known gaps

- Real-mode component tests exercised the typed client over controlled synthetic responses. The Chromium staff probe used the development fixture. The independent review and actual PostgreSQL CI remain pending for this candidate.
- A diagnostic repeat on the unchanged baseline captured two expected `POST http://127.0.0.1:4333/api/sandbox/v1/checkouts` requests, returning 200 and 201. Both sent the same serialized body below and idempotency key `a60fbaee-9257-4b7e-8d72-4fb6fe274e58`. Both receipts included only the held order `40ddd8ec-0ccc-428c-ae15-5ef3479f0b12`. The two tabs reached the same receipt, API order history listed the order once, and available portions fell from three to two. The rendered page had one checkout-receipt link and two links to the same order.
- There is no claim of device verification, approved Arabic wording, Stripe provider evidence or integrated A01–A12 acceptance.

```json
{"clientIntentId":"1eb03c22-b73c-8300-bc6a-6f827a6972c9","marketId":"m1","basketDigest":"b854081b424e9ae26515af462892f394962a54429e27774a202b67a7deaa1b15","paymentMethodRef":"pm_fake_visa","offers":[{"offerId":"b15ff56d-3574-4121-85fb-fa5146411d7d","digest":"14ecad22f62003179dd3624f83d63023e682a2e7421fb0293dfcadebe131b6ac"}]}
```

## Next ticket can start

Yes for independently admitted web recovery work. This source is ready for review under the existing Finance and functional gates.
