# QA-M1-STRIPE-CONTRACT · founder execution pending

This supplies the missing executable prerequisite for [H08 / P01.07](../../milestone-1-2026-12-10/HUMAN-CHECKS.md#h08--separate-founder-account-integrated-stripe-adapter-contract-p0107-before-h04). It does not pass that requirement, repeat Task16a, execute the portal day-30 demo, or close the milestone. The accepted milestone verdict remains **BLOCKED**.

## Scope and provenance

- Base: integrated main `97e4d785b772bcf7045cb630f6ade3976522e9d9`, documentation merge with application source unchanged from `19eea628`.
- Owner: admitted foreground root, ticket QA-M1-STRIPE-CONTRACT, reservation `m1-stripe-contract-01a25dc5-20261210`, branch `codex/QA-M1-STRIPE-CONTRACT-20261210`. Requested xhigh for payment identity, refund and retention safety; runtime-confirmed model/effort unavailable.
- Founder-authorized serial eighth-slot scope; all seven existing reservations and uncertain holds preserved. Independent review follows source submission and surrender, never in parallel with this implementation.
- Source: [standalone runner](../../../../../apps/api/src/modules/payments/stripe-contract.ts), [offline tests](../../../../../apps/api/test/payments/stripe-contract.test.ts). Real CLI constructs the normal `createPaymentProvider` factory and default `StripeTransport`, without an injected HTTP client or fake fallback. Fixture customer/payment-method setup and supplementary Charge reads use the same pinned integrated transport/account. No application database is opened; existing app orders, stock, private configuration and device settings are untouched.
- New synthetic Stripe TEST customer/card/payment/refund objects are retained as audit records; the owned successful 2120USD charge is fully refunded. An unknown outcome never authorizes a fresh run/key. No live credentials, paid services, production change or automatic sweeping.

## Required human execution after review

Do not run the network command until this exact source has separate qualified review, green required CI and named human engineering-owner sign-off under AGENTS rule6. Use the reviewed commit/merged revision, not an unreviewed working tree. The runner rejects dirty/untracked API source and execution outside the repository root.

1. In a private local terminal at that checkout, have the founder supply the existing approved sandbox environment privately: `APP_ENV=sandbox` or `test`, `PAYMENT_PROVIDER=stripe`, `STRIPE_SECRET_KEY` (TEST only), `STRIPE_WEBHOOK_SECRET`, and the non-secret expected account ID in `STRIPE_CONTRACT_ACCOUNT`. Keep the existing file unchanged; use its established environment-loading procedure. Do not paste values into chat, a command transcript or a report. This runner does not consume webhook events, so a listener is not required for these two cases; the normal factory still requires its TEST webhook configuration.
2. From the repository root, record the exact reviewed full source SHA and create **one** new non-secret UUID. With the environment already loaded privately, run:

   ```powershell
   node --import tsx apps/api/src/modules/payments/stripe-contract.ts --execute-test-only --run <UUID>
   ```

   If the founder normally uses a private `.env` file, Node's `--env-file=<private-file>` may be supplied by the founder before `--import`; omit its contents/secret values from all evidence. Do not change or copy the sandbox's configuration for an agent.
3. Record tester/date, full source SHA, command above with actual non-secret run UUID, start/end time, exit code and the runner's JSON output as `evidence/runs/<UTC>-stripe-contract.txt`. It emits only allowlisted references/amounts/cases, never raw SDK bodies or exception text. Review/redact before sharing. Preserve `evidence/runs/stripe-contract-journals/<UUID>.json` privately for continuation; no credential/client-secret values are stored there.
4. Expected output: `provenance: stripe-sdk-default-network`, overall `PASS`, exit0 and **both** `chargeReplayRefund` and `declinedCharge` PASS. It must show the original PaymentIntent, one captured Charge, identical-key replay, actual positive fee/net and capture transaction; definitive full2120 refund plus its balance transaction; and a separate500USD declined PaymentIntent with zero captured amount. A fixture result or a missing/pending case cannot pass H08.
5. If the command returns FAIL/BLOCKED, retain the same journal/run UUID. Do not start a new run to bypass uncertainty. Rerunning the identical command at the identical source/account retrieves recorded objects and reuses original keys only within the integrated adapter's23-hour replay window. After retention, or with unknown ownership/source/lock, it refuses new dispatch. A hard process crash retains a `.lock` directory; have the human reconcile the original run before any deliberate lock recovery. Never delete a journal to start over. Pending refund/fee observations remain unaccepted until definitively observed and separately reviewed.
6. Correlate the safe payment/Charge/refund/balance IDs in the Stripe TEST dashboard. A separate qualified reviewer must inspect the actual network artifact against the exact integrated source. Only then can QA accept P01.07 and proceed to H04's distinct full portal/two-founder financial demo. Existing Task16a evidence remains unchanged and complete.

## Offline validation

The checked-in suite has22 new safety tests using an injected offline SDK HTTP fixture through the actual adapter. Their provenance is explicitly `offline-fixture`. They establish runner behavior, **not** network execution. They cover command/configuration gates; foreign account refusal before writes; replay identity; captured Charge count; fee/refund observations; unknown charge/refund recovery; retention expiry; source changes; inconsistent replay/fee/pending refund; concurrent launch; no additional POSTs on a completed-run recheck; and redacted output/journals.

An initial test-first execution failed because the module did not exist. Initial implementation then exposed3 fixture failures: its balance transaction incorrectly lacked the captured Charge source. Diagnostic runs retained all assertions; correcting that synthetic source made10/10 pass. Additional configuration/refund/concurrency regressions brought the suite to22/22. API typecheck passed. Full required hosted CI and independent review remain required; their exact links belong in the PR review record.

Official references used when implementing synthetic fixtures and replay safety: [Stripe testing](https://docs.stripe.com/testing?testing-method=payment-methods) (including the decline-after-attach fixture) and [Stripe v1 idempotency](https://docs.stripe.com/api/idempotent_requests). The current integrated adapter uses a more conservative23-hour replay window.
