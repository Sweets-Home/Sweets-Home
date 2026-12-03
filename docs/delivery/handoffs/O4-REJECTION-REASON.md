# O4-REJECTION-REASON · Buyer explanation for OPS rejection

## Done

For Q1 A01.5, the market-scoped Reject command accepts a separate optional `customerReason`. The command stores that explanation with the targeted checkout child's `ops_rejected` outcome. The existing owner-scoped checkout history and detail show the same reason on that maker's rejection. The required staff `reason` stays in the audit event. Legacy outcomes and new rejections sent with only the staff reason keep the generic code-only reply.

Independent review [6171491295](https://github.com/Sweets-Home/Sweets-Home/pull/105#pullrequestreview-6171491295) held the initial draft at `ac07ef3ffe54171d797f20dac8f08942b565696b` because the route accepted lone UTF-16 surrogates. The correction validates `customerReason` before opening the OPS transaction. Both lone surrogate halves return 422. Valid paired emoji and Arabic survive storage, detail and history exactly after the existing trim.

Independent review [6171855915](https://github.com/Sweets-Home/Sweets-Home/pull/105#pullrequestreview-6171855915) then held draft head `da054392216c541a881b3549fe5d825dc29b064b` for the remaining length mismatch. Zod's string maximum counts code points, while the declared public-message limit counts JavaScript UTF-16 code units. The complete public-message design was reassessed in proposal `6171956079` and independently accepted in review `6172115570` at frozen commit `0b3f61c1e58d7e7960e44d2f42b6e4cdf6190584`. Both earlier source review holds remain in the PR history.

Epoch 4 added an explicit JavaScript length check after trimming. Both hosted suites then rejected the 501-unit ASCII input with HTTP 422 before any database connection or state change. The public field still inherited the staff schema's maximum, so both length checks added an issue for `customerReason` and the existing single-issue assertion failed. The independent review held this draft and preserved the two earlier holds and the accepted boundary design. [Review 6172749446](https://github.com/Sweets-Home/Sweets-Home/pull/105#pullrequestreview-6172749446)

Epoch 5 gives `customerReason` a dedicated trimmed, nonempty string schema. An input above 500 UTF-16 code units emits one Zod `too_big` issue for a string, with an inclusive maximum of 500 and default message, and returns from the refinement. Within the limit, the refinement rejects NUL and unpaired surrogates. The route validates before it acquires a transaction. The required staff reason uses its original schema and goes to audit. Omitting the public reason yields the generic buyer result.

The source-only epoch 5 worktree starts at closed source `a7b55fc6f64dcb1224260462a3f7e7f8d78e545a`, whose parent is `6ab0fc80eeeebd3739603e51a3b7d05b7f7aed3b`. Its tree `30c36499c31ff5e83c2a9280d80c3564799cd585` matches draft PR #105 head `2eb7a9da3da15a253711b3883ccbbb36d3863f1c`. This correction edits only the public validation schema and this handoff. The existing regression file is retained byte for byte.

The source-only epoch 4 worktree starts from closed local source `6ab0fc80eeeebd3739603e51a3b7d05b7f7aed3b`, whose parent is `8244ccceb6afa6c4e54dfd17c51361b6b0cfbe03`. Its tree `3aa46fa26874e2ca6e49a2ca2c3a17f743a8342b` matches the held draft and contains the four established candidate postimages over the current main tree. The preceding epoch 3 stopped before implementing the length check. Its owner shut down the owned runtime, retained the test database, and surrendered with a partial checkpoint. The fresh owner imported the exact test file from that checkpoint. Its Git blob is `209b97716595f76415f377333aa0c2506971d1b3` and its SHA-256 is `75d17cb788e476dcdf3f3ff818cbe685adf09ad8595f80e371666a8051a1ae84`.

The initial source started from verified main `c8258d71d7285f82236ae4a75ca9ff11019b711d` and used local baseline `8e87a823fc6e95f31b176e08efe2d9e1e83a5224` with the identical tree `e811555ecfc76874535408ecb1f5c90a12eb842c`. The correction uses the closed initial source `8244ccceb6afa6c4e54dfd17c51361b6b0cfbe03` as its local parent. Its full tree `b6af67841c796ae3d6f9781bc3a9fcc0ca0ac61d` matches the reviewed draft.

## Tests run (commands and results)

| Command | Result |
| --- | --- |
| `KEEP_TEST_DB=1 npm run test -w @sah/api -- test/operations.test.ts` before implementation | Expected failure on PostgreSQL 16.16. Four retained tests passed and two new tests returned 422 because the old route rejected a valid `customerReason` field. |
| `KEEP_TEST_DB=1 npm run test -w @sah/api -- test/operations.test.ts test/checkout.test.ts -t 'operations staff views and dead jobs\|binding checkout cases'` after implementation | 35 passed, including all six operations tests and 29 retained binding checkout tests. The local name filter excluded 112 checkout tests. |
| `KEEP_TEST_DB=1 npm run test -w @sah/api -- test/operations.test.ts` with the new regression and the original draft route | Six retained tests passed. Both new cases reached the live database and returned 500 `internal_error`. PostgreSQL 16.16 logged invalid JSON while updating `checkout_children.outcome` for each lone half. |
| `KEEP_TEST_DB=1 npm run test -w @sah/api -- test/operations.test.ts test/checkout.test.ts -t 'operations staff views and dead jobs\|binding checkout cases'` after surrogate validation | 37 passed, including both new regressions and all 35 previously selected tests. The name filter excluded 112 checkout tests. |
| `npm run typecheck -w @sah/api` and `git diff --check` on the surrogate correction | Both passed. |
| Retained epoch 3 run of `KEEP_TEST_DB=1 npm run test -w @sah/api -- test/operations.test.ts test/checkout.test.ts -t 'operations staff views and dead jobs\|binding checkout cases'` against the unchanged `6ab0fc80` route | PostgreSQL 16.16 RED. 51 passed, three expected length cases failed, and the name filter excluded 112 cases. The 501-, 502-, and 1,000-code-unit messages reached the command and returned 200 instead of 422. Retained log SHA-256 `d6d702e911d8710295ca636fd70bc3f37d6c5719418acd23577c012d493c47cc`. |
| `npm run typecheck -w @sah/api` and `git diff --check` on the epoch 4 source | Both passed. Epoch 4 used the retained RED evidence and ran only the type compiler and source diff checks. |
| Both hosted PostgreSQL 16 suites on draft head `2eb7a9da3da15a253711b3883ccbbb36d3863f1c` and base `c8258d71d7285f82236ae4a75ca9ff11019b711d` | Each recorded 488 API passes and one failure, with 24 of 25 operations cases passing. The 501-unit ASCII case at `operations.test.ts:77` and `:113` got two issues for `customerReason`. The other width, malformed-input, privacy, replay, valid Arabic and CRLF cases passed. Later gates were skipped. [Run 47135369404, job 144355892006](https://github.com/Sweets-Home/Sweets-Home/actions/runs/47135369404/job/144355892006) · [Run 47135387511, job 144355950416](https://github.com/Sweets-Home/Sweets-Home/actions/runs/47135387511/job/144355950416) |
| `npm run typecheck -w @sah/api` and `git diff --check` on the epoch 5 source | Both passed. The local checks cover compilation with Zod 4.6.7, whitespace and source scope. Application tests and scenarios were not run locally for this correction. |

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

`customerReason` is optional. When supplied, it must be a well-formed Unicode string with 1 to 500 UTF-16 code units after trimming and contain no NUL. The command returns 422 for invalid input. A message above the limit produces a single `customerReason` issue. An exact replay of the normalized body returns the original HTTP 200 reply with `idempotent-replayed: true` if the actor still has current OPS authority. Adding, removing or changing the explanation with the same successful key returns 409 `idempotency_key_reused` for an authorized actor.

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
- Atlas and independent QA need both new full hosted PostgreSQL 16 runs and a fresh review of the buyer and OPS regressions on the exact published head and current base.

## Known gaps

Browser presentation, mobile parity and integrated A01.5 acceptance require their separate client and QA evidence. Both new full hosted PostgreSQL 16 CI runs and independent QA on the exact published epoch 5 head and current main remain pending. The retained RED run predates the length check, and the hosted failure above predates the single-issue correction.

## Next ticket can start (yes or no, and why)

Yes. CX-4 can use the frozen additive field contract while independent API review and integration proceed.
