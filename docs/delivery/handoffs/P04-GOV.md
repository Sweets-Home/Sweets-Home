## Done

P04-GOV implements the R23 sandbox controls on `691e3b80f85cade8851ce04056e3ca020cd51c64`. Zain, CX-1, reservation `gov14-01a25dc5`, branch `codex/P04-GOV`, session `/root/pay`. P1 permissions and launch governance. L3, T12/T14 and the F7 scoped command helper are integrated. Requested gpt-6.3-astra / xhigh. Runtime confirmation unavailable. Independent QA and named human signoff pending.

- The legacy grant and revoke paths now reject both FIN and OWN. Other role rules remain as before. The fake sandbox workflow requires both named founders with current platform OWN grants. Adding an Owner never adds a founder. Each founder explicitly signs the same request and terms. Proposal creation supplies no vote. No signer can be the subject.
- Every vote uses the existing grant administration lock, the relevant scope and target, the original grant ID, signed expiry and a fresh authority check after waits. A replacement grant cannot revive a vote. Changed terms and superseded settings conflict. Split decisions remain pending with the current setting unchanged.
- Migration 019 preserves proposals, maker statements, votes and service outcomes as append-only records. Separate audit events link the actor, phase, request, grant and digest. Maker notices omit staff evidence. Founder review notices carry only the request ID.
- A suspension requires a scoped active maker, evidence reference, reason and a future response deadline. Review waits until the maker responds or the deadline passes. Silence alone changes nothing. Two approvals restrict new orders. The maker can appeal within seven days from in-account notice. A timely appeal opens a distinct joint reconsideration with new terms. Only matching lift decisions release this request's restriction.
- The existing checkout admission locks and rechecks maker status. PostgreSQL tests verified old offers and new quotes are refused while suspended. A previously confirmed sale still supported handoff, an earned payable and a settled synthetic missing-item refund.

### First correction after review 6342870004

Epoch 2, `gvfix-01a25dc5`, same session and branch, original head `a273be616205ea22c70b360e2e9cab538dc2ca8e`. The reviewed proposal and appeal waits reproduced on isolated PostgreSQL. A lock on command receipt storage also consumed both windows.

- The suspension workflow takes the normal notification and audit write locks and protects the recipient references before sampling notice time. For a deciding vote, it acquires the command write lock before the deadline calculation too.
- A new proposal checks the response deadline again after saving its command receipt, before returning from the transaction. If the window closed, the request, audit, notifications and command roll back together. An exact historical replay retains the committed result.
- The seven-day clock uses the in-account notification timestamp sampled after the maker update. The execution record and receipt use that same timestamp. Failure to insert the maker notice aborts execution. The exclusive deadline and both original signing-grant checks remain.
- Notice means an in-account record, independent of when a maker opens the client. No device delivery, email or external action is inferred.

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

### First correction tests

The same isolated harness used prefix `ocp-gvfix-`. A second client held a PostgreSQL SHARE lock on notifications, command receipts or audit events. Each case confirmed the actual wait via `pg_blocking_pids` before advancing the fake clock.

```text
# From apps/api in the harness, before the correction
node ../../node_modules/vitest/vitest.mjs run --no-cache test/platform/governance -t 'consumes its response window|seven days from notice availability|during the audit wait'
Test Files  1 failed (1)
Tests  4 failed | 1 passed | 10 skipped (15)
# The filter selected the five new cases. The audit expiry control already passed.

# After correction, no filter
node ../../node_modules/vitest/vitest.mjs run --no-cache test/platform/governance test/identity.test.ts
Test Files  2 passed (2)
Tests  29 passed (29)

# From the repository root
node node_modules/typescript/bin/tsc --noEmit -p apps/api
exit 0
git diff --cached --check
exit 0
```

The tested one-second delay now rejects an expired proposal with 422 and leaves no records. A simulated minute of delay still leaves seven full days to appeal. The maker successfully appealed 30 seconds before that deadline. Exact replay after the deadline and after appeal retained the original responses. First-signer expiry during the decisive audit wait rolled back the second vote and left the store active.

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
