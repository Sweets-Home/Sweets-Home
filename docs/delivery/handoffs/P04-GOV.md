## Done

P04-GOV implements the R23 sandbox controls on `691e3b80f85cade8851ce04056e3ca020cd51c64`. Zain, CX-1, reservation `gov14-01a25dc5`, branch `codex/P04-GOV`, session `/root/pay`. P1 permissions and launch governance. L3, T12/T14 and the F7 scoped command helper are integrated. Requested gpt-6.3-astra / xhigh. Runtime confirmation unavailable. Independent QA and named human signoff pending.

- The legacy grant and revoke paths now reject both FIN and OWN. Other role rules remain as before. The fake sandbox workflow requires both named founders with current platform OWN grants. Adding an Owner never adds a founder. Each founder explicitly signs the same request and terms. Proposal creation supplies no vote. No signer can be the subject.
- Every vote uses the existing grant administration lock, the relevant scope and target, the original grant ID, signed expiry and a fresh authority check after waits. A replacement grant cannot revive a vote. Changed terms and superseded settings conflict. Split decisions remain pending with the current setting unchanged.
- Migration 019 preserves proposals, maker statements, votes and service outcomes as append-only records. Separate audit events link the actor, phase, request, grant and digest. Maker notices omit staff evidence. Founder review notices carry only the request ID.
- A suspension requires a scoped active maker, evidence reference, reason and a future response deadline. Review waits until the maker responds or the deadline passes. Silence alone changes nothing. Two approvals restrict new orders. The maker can appeal within seven days from in-account notice. A timely appeal opens a distinct joint reconsideration with new terms. Only matching lift decisions release this request's restriction.
- The existing checkout admission locks and rechecks maker status. PostgreSQL tests verified old offers and new quotes are refused while suspended. A previously confirmed sale still supported handoff, an earned payable and a settled synthetic missing-item refund.

## Tests run

Used the repository PowerShell harness `docs/delivery/qa/m1-gw13/test.ps1` in memory with the container prefix `ocp-gov14-` and the arguments below. Each invocation started a separate loopback-only local PostGIS 16 container with `--pull=never`, `APP_ENV=test`, `PAYMENT_PROVIDER=fake`, `KEEP_TEST_DB=1` and stopped its container in `finally`. Sweeping stayed off.

```text
# From apps/api in the harness
node ../../node_modules/vitest/vitest.mjs run test/platform/governance test/identity.test.ts
Test Files  2 failed (2)
Tests  8 failed | 13 passed (21)
# Direct FIN grant returned 201. New endpoints returned 404.
# After initial implementation
Test Files  2 passed (2)
Tests  21 passed (21)

node ../../node_modules/vitest/vitest.mjs run test/platform/governance
Test Files  1 failed (1)
Tests  1 failed | 9 passed (10)
# Expanded race test exposed first-signer expiry during the second vote write.
# Rechecked both grants after that wait and before returning the command receipt.

node ../../node_modules/vitest/vitest.mjs run test/platform/governance test/identity.test.ts
Test Files  2 passed (2)
Tests  24 passed (24)

node ../../node_modules/vitest/vitest.mjs run test/platform/governance test/identity.test.ts test/catalog.test.ts test/discovery.test.ts test/approvals.test.ts test/mobile-real.test.ts
Test Files  6 passed (6)
Tests  80 passed (80)

# From repository root
node node_modules/typescript/bin/tsc --noEmit -p apps/api
exit 0
git diff --cached --check
exit 0
```

## Contract

Only the fake sandbox registers these routes. Every write requires a bearer, an idempotency key and a strict body. Both founder votes are separate POSTs. Match the latest GET digest after any response or appeal.

- `POST /v1/ops/governance` accepts a proposal. `grant` and `revoke` require a person, FIN or OWN, market (null for OWN), nullable expiry and reason. Revocation also names the grant. `platform_bank` accepts an opaque provider change UUID and reason. `refund_limit` requires market, currency, role, minor amount and reason. `suspend` requires market, maker, evidence UUID, response deadline and reason.
- `GET /v1/ops/governance/:id` returns the founder review, current setting, history and digest. `POST /v1/ops/governance/:id/decisions` takes `termsHash`, `decision` and `reason`. Initial decisions use `approve` or `reject`. Joint reconsideration uses `lift` or `uphold`.
- `GET /v1/makers/me/suspensions/:id` shows the affected maker the reason, effect, deadlines, status and response and appeal paths. POST `{"statement":"Please review the new information."}` to its `/responses` or `/appeals` path. Only the linked maker can read or write here.

Example synthetic proposal and initial response shape, with generated identifiers abbreviated.

```json
{"action":"grant","role":"FIN","personId":"00000000-0000-4000-8000-000000000003","marketId":"00000000-0000-4000-8000-000000000101","expiresAt":null,"reason":"Pilot reconciliation coverage"}
{"requestId":"<uuid>","termsHash":"<digest>","phase":"initial","status":"pending","disagreement":false,"appealBy":null}
```

## Requests to other lanes

Atlas should mark `needs-human-signoff` and obtain independent review of the exact head and current base, CI and named permission signoff before merge. CX-4 owns client schemas, notifications and review interfaces. A separate CX-3 ticket must validate and bind approved policy revisions to any future provider or refund engine changes.

Any independent restriction writer must lock the maker row and preserve the strongest applicable hold. If taking over a restriction, clear `suspension_request_id` while keeping status restricted in the same transaction, record the new authority and adjudicate outstanding restrictions before reinstatement. This workflow fails closed when its own restriction marker no longer matches.

## Known gaps

The two-founder requirement can leave a change pending if a founder is the subject or no longer holds valid authority. This workflow has no substitute reviewer or override. Split decisions have no automatic resolution. The response deadline is supplied explicitly. The appeal window is seven elapsed days, exclusive at equality. Evidence and bank references are opaque UUIDs. No evidence storage or provider operation is included. Bank and refund decisions record accepted sandbox policy terms only. Existing payment rules, provider settings, production, ledger and real funds remain untouched. No A-case or live acceptance claimed.

## Next ticket can start

Yes for independent QA after fresh admission. Merge needs the human permissions gate. No financial activation follows.
