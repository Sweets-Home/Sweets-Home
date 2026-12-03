# O4-REJECTION-REASON · Buyer explanation for OPS rejection

## Done

For Q1 A01.5, the market-scoped Reject command accepts a separate optional `customerReason`. The command stores that explanation with the targeted checkout child's `ops_rejected` outcome. The existing owner-scoped checkout history and detail show the same reason on that maker's rejection. The required staff `reason` stays in the audit event. Legacy outcomes and new rejections sent with only the staff reason keep the generic code-only reply.

Independent review [6171491295](https://github.com/Sweets-Home/Sweets-Home/pull/105#pullrequestreview-6171491295) held the initial draft at `ac07ef3ffe54171d797f20dac8f08942b565696b` because the route accepted lone UTF-16 surrogates. The correction validates `customerReason` before opening the OPS transaction. Both lone surrogate halves return 422. Valid paired emoji and Arabic survive storage, detail and history exactly after the existing trim.

The initial source started from verified main `c8258d71d7285f82236ae4a75ca9ff11019b711d` and used local baseline `8e87a823fc6e95f31b176e08efe2d9e1e83a5224` with the identical tree `e811555ecfc76874535408ecb1f5c90a12eb842c`. The correction uses the closed initial source `8244ccceb6afa6c4e54dfd17c51361b6b0cfbe03` as its local parent. Its full tree `b6af67841c796ae3d6f9781bc3a9fcc0ca0ac61d` matches the reviewed draft.

## Tests run (commands and results)

| Command | Result |
| --- | --- |
| `KEEP_TEST_DB=1 npm run test -w @sah/api -- test/operations.test.ts` before implementation | Expected failure on PostgreSQL 16.16. Four retained tests passed and two new tests returned 422 because the old route rejected a valid `customerReason` field. |
| `KEEP_TEST_DB=1 npm run test -w @sah/api -- test/operations.test.ts test/checkout.test.ts -t 'operations staff views and dead jobs\|binding checkout cases'` after implementation | 35 passed, including all six operations tests and 29 retained binding checkout tests. The local name filter excluded 112 checkout tests. |
| `KEEP_TEST_DB=1 npm run test -w @sah/api -- test/operations.test.ts` with the new regression and the original draft route | Six retained tests passed. Both new cases reached the live database and returned 500 `internal_error`. PostgreSQL 16.16 logged invalid JSON while updating `checkout_children.outcome` for each lone half. |
| `KEEP_TEST_DB=1 npm run test -w @sah/api -- test/operations.test.ts test/checkout.test.ts -t 'operations staff views and dead jobs\|binding checkout cases'` after surrogate validation | 37 passed, including both new regressions and all 35 previously selected tests. The name filter excluded 112 checkout tests. |
| `npm run typecheck -w @sah/api` and `git diff --check` | Both passed. |

The mixed checkout fixture runs canonical admission, worker, acceptance and fake capture code. It verifies A's confirmed 2,120-minor-unit charge is unchanged, B has no order or stock movement, only B carries the trimmed message, the internal reason stays out of the owner response, and a foreign buyer receives 404 with empty history. Coverage includes invalid customer messages, legacy audit-only bodies, exact replay, changed replay bodies and revocation while a replay waits on a PostgreSQL advisory lock.

The surrogate regression asserts 422 with a `customerReason` validation issue and zero connections acquired by the route. Its before and after PostgreSQL snapshots match for checkout sessions and children, command and idempotency records, audit, jobs, outbox, orders, stock and payment and ledger records. The fake provider records zero charges.

The initial draft and the correction ran in separate, dedicated PostgreSQL 16.16 clusters. The correction retained red run `sah_test_2afb0c6f0e4e` and green run `sah_test_9729ec8c74ae` in its newly initialized cluster. Both listeners shut down cleanly.

## Contract (endpoints, sample requests and responses, or none)

`POST /v1/ops/payment-review/checkout-children/:childId/reject` uses the existing `Idempotency-Key` header and this body.

```json
{
  "marketId": "00000000-0000-4000-8000-000000000101",
  "reason": "Synthetic internal staffing note",
  "customerReason": "We could not confirm availability for your order."
}
```

`customerReason` is optional. When supplied, it must be a well-formed Unicode string with 1 to 500 UTF-16 code units after trimming and contain no NUL. The command returns 422 for invalid input. An exact replay of the normalized body returns the original HTTP 200 reply with `idempotent-replayed: true` if the actor still has current OPS authority. Adding, removing or changing the explanation with the same successful key returns 409 `idempotency_key_reused` for an authorized actor.

```json
{
  "childId": "4ac296ea-4f59-4fca-9bca-8ab5bb837551",
  "status": "rejected"
}
```

The affected entry in `rejected` from `GET /v1/checkout-intents/:clientIntentId` and each matching intent in `GET /v1/checkout-intents` has this shape.

```json
{
  "makerId": "00000000-0000-4000-8000-000000000502",
  "code": "ops_rejected",
  "customerReason": "We could not confirm availability for your order."
}
```

Legacy and audit-only rejection entries omit `customerReason`.

## Requests to other lanes

- CX-4 can use this wire contract for separately owned API schemas, the staff form and the buyer result and history views.
- Atlas and independent QA should verify the exact published head and current base through real PostgreSQL 16 CI and buyer/OPS regression review.

## Known gaps

Browser presentation, mobile parity and integrated A01.5 acceptance require their separate client and QA evidence. The corrected draft requires both full hosted PostgreSQL 16 CI runs and independent QA on its exact published head and current main.

## Next ticket can start (yes or no, and why)

Yes. CX-4 can use the frozen additive field contract while independent API review and integration proceed.
