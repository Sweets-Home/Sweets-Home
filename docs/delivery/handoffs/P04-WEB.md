# P04-WEB · Order support, refunds and founder review

## Done

CX-4, Rami. Built from `3f877ef28033008fb67755f908a078c27e63bf27` with the merged #186 client. All new panels use the authenticated local sandbox API mode. The existing fixture-only demo remains unchanged.

- On an order, **Get order help** opens scoped case history, affected lines, reporting windows, decision, refund settlement, evidence and the actions available to that viewer. A completed buyer order supports all five issue types. Safety reporting is available before completion and to makers. An open appeal preserves the maker objection option and deadline. Dates use market time with a zone and calendar date.
- On a completed maker order, **Report missing items** confirms a line or a quantity, then shows the obligation and refund references. Partial receipts also show quantity, tax and fee. The receipt distinguishes recording from settlement. Edited values invalidate confirmation. Ambiguous responses can be retried with the original key and payload. A tab-scoped, account-, market-, API- and order-bound refund key survives closing the panel or reloading. A different line or quantity cannot overwrite a pending claim.
- **View queue** in Operations loads the market queue. Role-specific actions cover statements, safety assessments, reasoned decisions, Finance review, withdrawal, release review, reopening, appeals and closure. The server checks status, grant, deadline, independent signatures, allocation and execution rules. No timer issues a decision or initiates a payment.
- Named sandbox founders have **New proposal** and **Review request** in Operations. Review shows the supplied terms, current setting, history, response, appeal, disagreement and digest. Every vote binds the displayed digest. Changing the lookup ID clears the loaded review. The maker workspace has a separate **Review suspension notice** lookup, response and appeal.
- English and draft Arabic use the same controls and layout with direction-aware text, isolated identifiers, labeled fields, native form constraints, status and alert regions, and keyboard controls. Server errors use local messages. Statements and evidence stay out of the refund recovery record.

## Tests run (commands and results)

Commands ran in separate PowerShell processes at repository root on Node v26.15.0. The checkout uses linked dependencies. Ignored checkout-local junctions in `apps/web/node_modules/@sah` point to this checkout's contracts, domain and i18n packages. No dependency or lockfile changes.

```powershell
Push-Location apps/web; try { node ../../node_modules/vitest/vitest.mjs run src/components/resolution; $code=$LASTEXITCODE } finally { Pop-Location }; exit $code
```

Observed before implementation, then after adding edge cases and fixing them, in order.

```text
Failed to resolve import "./Governance"
Test Files  1 failed (1)
Tests  no tests

Test Files  1 passed (1)
Tests  6 passed (6)

Test Files  1 failed (1)
Tests  5 failed | 6 passed (11)

Test Files  1 passed (1)
Tests  11 passed (11)

Test Files  1 failed (1)
Tests  2 failed | 12 passed (14)

Test Files  1 passed (1)
Tests  14 passed (14)
Start at  02:01:14
Duration  8.39s (transform 1.03s, setup 1.05s, import 1.74s, tests 1.13s, environment 4.05s)
```

The five failures reproduced ambiguous deadline display, edited quantity and proposal confirmations, whole-line replay labeling and stale lookup. The final two reproduced a lost recovery key after closing the panel during a request and a missing objection date during an appeal.

```powershell
Push-Location apps/web; try { node ../../node_modules/vitest/vitest.mjs run; $code=$LASTEXITCODE } finally { Pop-Location }; exit $code
```

Initial suite on this Node version reported 43 failed, 220 passed, 17 errors. Existing Stripe tests encountered `TypeError: Cannot read properties of undefined (reading 'clear')` at `stripe-payments.test.tsx:132`. Reran with Node's native web storage disabled so jsdom supplies storage. Existing tests were unchanged.

```powershell
$env:NODE_OPTIONS='--no-experimental-webstorage'; Push-Location apps/web; try { node ../../node_modules/vitest/vitest.mjs run; $code=$LASTEXITCODE } finally { Pop-Location }; exit $code
```

```text
Test Files  21 passed (21)
Tests  271 passed (271)
Start at  02:01:37
Duration  22.36s (transform 10.42s, setup 19.90s, import 34.98s, tests 30.40s, environment 120.29s)
```

```powershell
node node_modules/typescript/bin/tsc --noEmit --incremental false -p apps/web/tsconfig.json
```

Exit 0, no diagnostics.

Chromium ran against a private loopback Next server with intercepted synthetic responses. The initial buyer selector matched more than one control in development mode. Scoping to the exact labeled combobox resolved it. Set `PLAYWRIGHT_MODULE` and `CHROMIUM_BIN` to the existing local Playwright Core entry point and Chromium headless shell 1255 respectively.

```powershell
node --import tsx docs/delivery/qa/plan04-web/browser.mjs
```

```text
PASS buyer-en
PASS refund-ar
PASS appeal-ar
PASS founder-en
```

[Buyer intake](../qa/plan04-web/buyer-en.jpg) · [Maker partial receipt](../qa/plan04-web/refund-ar.jpg) · [Maker appeal](../qa/plan04-web/appeal-ar.jpg) · [Founder review](../qa/plan04-web/founder-en.jpg). The script also opens staff case detail and checks horizontal overflow, including a 320 px founder panel. No unexpected API path or page exception.

```powershell
$env:NEXT_TELEMETRY_DISABLED='1'; Push-Location apps/web; try { node ../../node_modules/next/dist/bin/next build --webpack; $code=$LASTEXITCODE } finally { Pop-Location }; exit $code
```

```text
▲ Next.js 16.4.6 (webpack)
✓ Compiled successfully in 13.4s
  Finished TypeScript in 19.3s ...
✓ Generating static pages using 11 workers (18/18) in 2.1s
  Finalizing page optimization ...
  Collecting build traces ...
```

Exit 0.

### PR #189 independent review follow-up

Epoch 2 starts from `8c72be557f8476a0db289ccebbf303164142ac21`. The original error path removed the refund key on most HTTP client errors before checking whether the session still owned the request. A lost success followed by a denied retry could create a second event on return.

The current maker's verified receipt releases the saved key. A recognized allocation refusal after the server's event lookup also allows correction, as does a local validation failure before a fresh request leaves the browser. A denial, stale session, inaccessible order, conflicting event or unknown response preserves the original claim identity, event ID and idempotency key. Storage remains scoped to the account, market, API, order and browser tab. A different maker has a separate claim. This change adds no API, storage fields or permission.

Adapted the independent UIQA15 reproduction in the existing resolution suite with synthetic fetch responses through the sandbox transport. The first request loses its reply. The second encounters HTTP 401, 403, 404, 409 (event mismatch), 422 (generic invalid request) or 429. A same-maker return must retain the original request body and header. Additional probes check a stale refusal during an account switch, a distinct actor's independent key, local invalid quantity, and changing quantity after an authoritative `exceeds_remaining_quantity` refusal.

```powershell
Push-Location apps/web; try { node ../../node_modules/vitest/vitest.mjs run src/components/resolution; $code=$LASTEXITCODE } finally { Pop-Location }; exit $code
```

On the original code the returned request had a different event ID and idempotency key in seven cases. The corrected result follows.

```text
Test Files  1 failed (1)
Tests  7 failed | 15 passed (22)
Start at  02:30:26
Duration  6.41s (transform 812ms, setup 453ms, import 1.07s, tests 2.24s, environment 2.13s)

Test Files  1 passed (1)
Tests  22 passed (22)
Start at  02:30:52
Duration  8.02s (transform 1.48s, setup 623ms, import 1.86s, tests 3.39s, environment 1.77s)
```

```powershell
$env:NODE_OPTIONS='--no-experimental-webstorage'; Push-Location apps/web; try { node ../../node_modules/vitest/vitest.mjs run; $code=$LASTEXITCODE } finally { Pop-Location }; exit $code
```

```text
Test Files  21 passed (21)
Tests  279 passed (279)
Start at  02:31:19
Duration  18.65s (transform 28.04s, setup 12.20s, import 59.50s, tests 38.69s, environment 62.68s)
```

```powershell
node node_modules/typescript/bin/tsc --noEmit --incremental false -p apps/web/tsconfig.json
```

Exit 0, no diagnostics.

```powershell
$env:NEXT_TELEMETRY_DISABLED='1'; Push-Location apps/web; try { node ../../node_modules/next/dist/bin/next build --webpack; $code=$LASTEXITCODE } finally { Pop-Location }; exit $code
```

```text
▲ Next.js 16.4.6 (webpack)
✓ Compiled successfully in 7.0s
  Finished TypeScript in 6.0s ...
✓ Generating static pages using 11 workers (18/18) in 1882ms
  Finalizing page optimization ...
  Collecting build traces ...
```

Exit 0. Existing screenshot evidence above comes from epoch 1. This follow-up exercised the web transport with synthetic response loss and denials. Independent review must check the new commit.

## Contract

No server or shared contract changes. All commands use the existing #186 client and a new UUID idempotency key per logical operation. The examples below use synthetic fixture identifiers.

| Screen | Existing requests |
| --- | --- |
| Order support | GET and POST `/v1/orders/:orderId/cases`, GET `/v1/cases/:caseId`, POST `/v1/cases/:caseId/actions` |
| Maker refund | POST `/v1/orders/:orderId/missing-items` |
| Operations | GET `/v1/ops/cases?marketId=…`, the same case detail and action endpoints |
| Founder desk | POST `/v1/ops/governance`, GET `/v1/ops/governance/:requestId`, POST `/v1/ops/governance/:requestId/decisions` |
| Maker notices | GET `/v1/makers/me/suspensions/:requestId` and POST to its `/responses` and `/appeals` paths |

A versioned objection and the matching receipt from the case fixture

```json
{"type":"object","expectedVersion":2,"reason":"A second packing slip needs review."}
```

```json
{"caseId":"00000000-0000-4000-8000-000000000211","version":3,"status":"under_review","late":false}
```

A partial quantity and the matching synthetic refund receipt

```json
{"lineId":"00000000-0000-4000-8000-000000000412","quantity":1,"eventId":"00000000-0000-4000-8000-000000000413"}
```

```json
{"owedRemedyId":"00000000-0000-4000-8000-000000000414","refundId":"00000000-0000-4000-8000-000000000415","alreadyConfirmed":false,"amountMinor":1120,"allocation":{"quantity":1,"productMinor":1000,"discountMinor":0,"serviceFeeMinor":60,"commissionMinor":160,"taxMinor":60}}
```

## Requests to other lanes

Atlas to publish and coordinate independent review, integrated API checks and the required CI. Apply `needs-human-signoff` and obtain named human engineering approval under rule 6 for the exposed money and permission commands. Independent QA owns acceptance.

## Known gaps

- Chromium used mocked synthetic API responses. The coordinator's integrated run, mobile validation, Arabic copy review and F04 acceptance remain separate.
- The maker and founder lookups require the supplied request ID. The staff inbox API only returns active cases. Existing order links lead back to party history. The UI supports one opaque evidence reference per submission, with additional statements available on active cases.
- Only refund key recovery survives reopening in the same tab. A different tab or a cleared storage context requires checking the order receipt first. Server business limits and settlement remain authoritative. No provider, bank, grant, account or production changes were performed.

## Next ticket can start

Yes for independent QA and integrated sandbox validation of this commit. Merge and acceptance still depend on those results and required approvals.
