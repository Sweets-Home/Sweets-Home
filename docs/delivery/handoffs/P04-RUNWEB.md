# P04-RUNWEB · Explicit sandbox payout runs

## Done

### Epoch 2 correction

Atlas assigned Rami `runfix16-01a25dc5` at `b1d01ceddd12f24e784cd0e5915117fd61f02557` for the P1 schedule refusal. Requested xhigh, inherited model and effort unconfirmed. Merged main `e96c106e8429081604690c79ef442d6abf783ec8`, including #206, into the staged branch. Then merged main `9e052661e6c3d3ab91c80b18b1983a7fb5eaf4ab` including #213–215 and mounted the controls in PayoutReview. Earlier epoch 1 evidence below is historical.

A first schedule refusal with HTTP 409 and `outside_payout_window` now restores the previous storage snapshot and explains the scheduling window in English and Arabic. Finance must review again and consent, even for a new date or changed proceeds. A refusal on a retry preserves the original uncertain request. No API change.

### Epoch 1 (historical)

Rami, CX-4, P1. Atlas assigned `runweb15-01a25dc5`, epoch 1, bound at `36297b8ec9c84494411f306cd13a33982152c7e5`. Requested gpt-6.3-astra xhigh for financial authority, uncertain outcomes and duplicate prevention. Runtime settings were inherited and unconfirmed. Local branch `codex/P04-RUNWEB` starts at `bb5bb67d8d80a999a541e225cb8e302acc882242`.

**Staged only.** The branch contains new files under `apps/web/src/components/finance-money/run/` plus this handoff. The tests exercised the reviewed candidate tree `cab0fa425d7e8c381d6b97418a08c58249d6b831` with the two-line mount below. The branch does not include the still-pending parent view, client dependencies or mount. Nothing was activated.

- In the staged Finance payout review, an authorized operator can schedule an eligible preview. Starting requires a separately reviewed scheduled batch and another explicit confirmation. The UI never combines the actions. No read, timer or receipt triggers a write.
- Both actions require a fresh Finance statement. The review compares the maker, market, USD, market timezone, cycle, window, net amount and sorted source IDs and amounts. A start also pins batch ID and schedule time. Held, failed, paid, sent and offset batches cannot start. Schedule eligibility follows the server's available proceeds, cycle minimum and schedule reason.
- The server checks its own cutoff and due times. The browser displays market instants. A first explicit not-due refusal requires a new review and consent. An uncertain command keeps its original key. No alternative command for the same operator and maker replaces an unresolved selection.
- Review and receipt checks use the #213 session and grant deadline checks before and after asynchronous work. Scope includes the backend, operator, market, maker and currency. Tab storage retains the pending action, date, secure key and SHA-256 digest, then only date, receipt state and digest after verification. It holds no payment amounts, source orders, evidence text or credentials. Storage or crypto failure prevents a new dispatch.
- A lost scheduling response can be retried with the original key even after the same allocation appears as a scheduled batch. A subsequent start must match the original receipt and reviewed allocation. A queued receipt suppresses another start on the same date in this tab. Transfer and bank arrival remain unconfirmed.
- English and draft Arabic use native controls, an explicit checkbox, market times, scoped status and error messages, and isolated references.

## Tests run (commands and results)

Run from apps/web on the ticket head with synthetic fixtures.

```powershell
node ../../node_modules/vitest/vitest.mjs run --no-cache --maxWorkers=1 src/components/finance-money/run/run.test.tsx
node ../../node_modules/typescript/bin/tsc --noEmit --incremental false -p tsconfig.json
```

Before the component correction, the EN and AR timing tests failed with the previous-request warning and 28 passed. Afterward all 30 passed and all three unchanged independent triosched probes passed (33/33), including date rollover, changed proceeds and a refused retry. Typecheck exited 0. Tests used a disposable archive with local workspace packages linked. The corrected mounted candidate tree `ce6c9e39464ac8c109fe1d5e8bc20173498c63a8` and the ticket head have identical web and package files. After merging #213–215 and mounting in the ticket, the tracked suite alone passed 30/30 again on those same inputs.

## Contract

The #213 review reads `GET /v1/ops/markets/{marketId}/makers/{makerId}/payouts`. Each #206 typed method supplies an explicit `Idempotency-Key` to `POST /v1/ops/payout-runs`. Example schedule request

```json
{"makerId":"00000000-0000-4000-8000-000000000501","runDate":"2026-12-16","action":"schedule"}
```

Example HTTP 200 response

```json
{"marketId":"00000000-0000-4000-8000-000000000101","makerId":"00000000-0000-4000-8000-000000000501","currency":"USD","batchId":"00000000-0000-4000-8000-000000000907","runDate":"2026-12-16","cutoffAt":"2026-12-16T05:00:00.000Z","runAt":"2026-12-16T14:00:00.000Z","scheduledAt":"2026-12-16T09:15:00.000Z","netMinor":1680,"state":"scheduled"}
```

Start sends only the same maker and date with `"action":"start"` and a separate key. HTTP 202 must preserve the reviewed fields including batch ID and schedule time, replace state with `queued` and add an attempt ID equal to the batch ID and a queue time at or after the run. The synthetic queued example uses `queuedAt="2026-12-16T14:00:00.000Z"`. A 200 response to start is unconfirmed.

The server derives market, amount and batch. The client compares those fields during review and again after the server responds. A mismatch may follow a committed action. An unconfirmed status never asserts failure or successful dispatch.

## Requests to other lanes

Atlas should obtain independent QA, required CI, and rule 6 approval for the final head.

## Known gaps

The UI intentionally omits the API's single-instant combined operation. The payout statement provides no authenticated server clock. Timing is enforced by the sandbox API, which also owns fake-provider eligibility and final authorization. Durable recovery in the browser is limited to the same tab's session storage. If the source can no longer be matched, Finance must reconcile the prior command. Tests used synthetic clients and jsdom. No browser, database, provider, worker or integrated acceptance run is claimed.

## Next ticket can start

Yes for independent review and integrated testing. No live dispatch or real payments.
