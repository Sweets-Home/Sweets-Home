# Online Cook Portal scoped end-to-end QA — 9 December 2026

Tester: Codex, current foreground chat. **Not a launch approval or blanket A01–A12 acceptance.** Native, browser, and API evidence are separated below. No additional agents were started.

**Final register: [RESULTS.md](RESULTS.md), [cases.json](cases.json), [references.json](references.json).** 13 scoped PASS, 3 FAIL scenarios from two P1 product defects, 15 BLOCKED rows including additional unexecuted device/checklist variants. Counts include device preflight and explicit subcases; they are not a percentage of launch readiness.

## Build and environment

- Workspace: `A:\Work\Sweets-Home`; observed source HEAD `418124b3e8422f0185e86dc2982c734a3bf14512` on `main`.
- Both clients and `/health` report API build `local`, environment `sandbox`, Maryland pilot. The build label does not cryptographically identify a source revision.
- Existing uncommitted `apps/mobile/app.json` and `apps/mobile/package.json` were present before QA and were preserved. QA writes only this evidence directory; no application fixes, commits, pushes, merges, dependency purchases, or deployments.
- Native Android: ADB `R5CX81QDEXJ`, Samsung `SM_S928U1` (`e3q`), Android 17 / API 37, 1440×3120, density 600, font scale 1.0. Installed package `com.anonymous.onlinecookportal`, version `0.0.0`, versionCode 1. Package update observed as 2026-12-09 20:37:08 (device-reported value).
- Local debug APK SHA256: `30915C3E9A55BC6A9A3F906CDEE4C65E8F612B417CE390E66394D41FE5AB802B`. This is the local APK hash, **not** a verified pull/hash of the installed binary. JS was served by the already running Metro process.
- Web: existing `http://localhost:3200`, ChatGPT in-app Chromium browser, separate browser UI execution. Narrow layout tested at 390×844; viewport override reset afterward.
- API: existing `http://127.0.0.1:3000`. Authentication uses sandbox persona sessions transiently in memory. No `.env`, keyfile, process environment dump, Stripe key, signing secret, or database credential was opened by the runner.
- Used the existing database and configured Stripe TEST UI. Only synthetic personas/listings and newly created QA orders were acted on. No SQL, reseed, truncate, delete, global clock advance, job drain, live activation, or tool purchase.

## Admission

Founder explicitly authorized one additional scoped QA reservation within eight, preserving all existing holds and prohibiting more agents. The exact state at preflight was `66f8ed02dca9bd0e776b66cb928693946870f987`, containing seven active entries. The integrated dispatch validator accepted the snapshot and reservation transition.

Own reservation: `qa-android-e2e-20261209-01a25dc5`, reviewer, exclusive evidence path `docs/delivery/qa/android-e2e-2026-12-09/`. Winning reservation commit `4b69ee865904aaad0ee0fe08de37fb1b71a0658b`; subsequent launching/running bindings used leased non-force state updates. Requested effort xhigh; inherited actual model/effort unavailable. All seven earlier reservation objects were retained. No old token was adopted, no uncertain execution was released, and no engineering agent was launched. Final closeout is recorded separately in `closeout.json`.

## Results

The definitive per-case matrix is in [RESULTS.md](RESULTS.md) and [cases.json](cases.json). A PASS applies only to its named surface and subcase. API-driven setup/acceptance is not a native tap, and phone rendering of an API-created order is not a phone-submitted purchase. Native maker decline, maker cancellation/refund, replacement-card retry and real bank challenges were eventually executed after reconnection. Fresh two-maker phone submission remains BLOCKED; its populated basket was not submitted.

## Reproducible defects

### QA-ANDROID-01 — P1 — cold receipt loses maker identities

**FAIL. Owner: CL-1 mobile; contract enrichment may require CX-4.**

1. Use Buyer Two and a checkout created outside the current native basket, such as `c8aa0c54-d4a0-44d5-ac88-b78957d4096b`.
2. Open its checkout receipt on the native app after signing in with an empty/unrelated basket. Reproduction used the registered app route `online-cook-portal://checkout-result?intent=c8aa0c54-d4a0-44d5-ac88-b78957d4096b`.
3. Observe two separate rows, both headed **Unknown maker**, with identical **Order Unknown maker** actions. English and Arabic reproduce this. The first row correctly shows confirmed/charged 19.08; the second correctly shows declined/not charged 15.90, but the customer cannot identify which maker each belongs to.

Expected: Maker A Sweets and Maker B Bakery remain identifiable on a recovered/cross-device receipt. Device checklist row 5 requires outcomes per maker.

Evidence: `verified-native-unknown-maker.png` and `.json`; earlier independent screenshot `native-two-maker-unknown-en.png`, Arabic `native-two-maker-outcome.png`. The later `verified-` capture re-executed the finding with fresh XML filenames.

Normal history reproduction also succeeded: My orders was opened, its observed `c8aa0c54` View request action was tapped, and the receipt again showed Unknown maker. See `history-repro.py` and `verified-native-normal-history-receipt.png` / `.json`.

Source clue, not a fix: `apps/mobile/src/screens/CheckoutResult.tsx` builds `makerNames` only from current `cart.lines`; the receipt has maker IDs without public names. `ResultRows.tsx` falls back to `missingMaker`. `MyOrders.tsx` separately loads order names, but that map is not supplied to `CheckoutReceipt`.

Retest: after owner repair, create a two-maker order, restart/sign in with no original basket, open via normal history and deep link, and verify distinct names in EN/AR alongside correct charge totals. No fix was attempted in this QA run.

### QA-PAYMENT-02 — P1 — cancel/fail bank authentication extends the deadline

**FAIL. Owner: CX-3 payments.**

1. Register the documented always-authenticate TEST card ending 3184 through the app's Stripe UI.
2. Create an order, let its normal buffer expire, and accept it. The first PaymentIntent enters `action_required` with a five-minute deadline.
3. Choose Confirm with bank → Continue to bank. In the real Stripe TEST challenge, choose Cancel or Fail.
4. The same order and original PaymentIntent remain, with zero captures, but a fresh five-minute retry deadline replaces the original deadline.

Observed web cancellation: order `e553ae4b-ecf2-41a5-982c-42c3bca40673`, original UI deadline **9:55 PM**, later server deadline `2026-12-10T02:57:04.482Z` (**9:57 PM ET**). Observed web failure: `890e886f-136a-44c2-95f7-dd9660f2edfe`, later server deadline `2026-12-10T02:57:54.431Z`. Both first showed a 9:55 PM bank deadline. The two branches independently reproduced the extension.

Expected: preserve the original deadline, as required by the current CL-1 M4 assignment. No second attempt or deadline extension is allowed merely for bank verification.

Evidence: before/after browser observations in the chat; `web-bank-canceled.jpg`, `web-bank-failed.jpg`, allowlisted attempt/deadline records in `api-results.json`. Same-intent checks passed; those subchecks do not make the full cases pass.

Native reproduction records exact server deadlines: cancellation order `8c0b6410-772f-4adb-b750-26f7d81dd856`, `03:08:46.377Z` → `03:11:03.045Z`; failure replacement `ab23259f-d01f-4239-bb76-ce2665e5e886`, `03:19:44.607Z` → `03:20:43.248Z` on 10 December UTC (9 December ET). These are in timestamped `verify-native` before/after records. Native screenshots: `verified-native-bank-cancel-return.png`, `verified-native-failure-challenge-loaded.png`, `verified-native-bank-failure-result.png`.

Source clue, not a fix: `apps/api/src/modules/payments/failure.ts`, `onDefiniteFailure`, computes `addMs(now, PAYMENT_POLICY.retryWindowMs)` and overwrites `retry_deadline_at` even when the order already has an open action deadline. `onActionRequired` itself preserves an existing deadline.

Retest: record exact original server deadline, execute cancel/fail before it, and require deadline equality plus one unchanged PaymentIntent and zero captures. No source fix was attempted here.

## Execution and evidence quality

- First command: `adb devices -l`, PASS; phone was authorized (`device`, not unauthorized/offline).
- Initial native screen said Unable to load script. Reversible USB mappings `adb reverse tcp:8081 tcp:8081` and `adb reverse tcp:3000 tcp:3000`, plus the existing development-client URL, restored the app. No APK install or data clear was used.
- ADB disconnected during native retry setup. `adb devices -l` became empty; the founder reconnected it after an explicit request. Both reverse mappings were restored before native work resumed. Browser/API execution during this gap is not native evidence.
- Android UI automation: ADB input and UIAutomator against the actual package; screenshots from `adb exec-out screencap -p`. No mobile browser emulation is called native.
- UIAutomator could fail to become idle on live countdown screens; a reused dump filename also produced stale XML. The driver was corrected to use a unique filename per observation and to fail closed. Trust `verified-` XML captures and visually inspected screenshots. Earlier XML files alone are not accepted as proof of later states. No navigation defect is claimed from stale trees.
- Browser tool limitations with nested Stripe iframe pointer coordinates were handled through supported keyboard interaction and fresh observed challenge state. These are automation limitations, not product defects.
- Full-page RTL browser screenshots proved unreliable (shifted capture despite valid DOM bounds and correct viewport screenshot). `verified-web-ar-confirmed-390.jpg` is the accepted screenshot; `web-ar-confirmed-390.jpg` is superseded and must not be used to claim a layout defect. Viewport screenshot and DOM rectangles were inspected: main and heading lie within the viewport; horizontal page width does not exceed 390.
- Status bar, native editable fields and non-app regions are redacted in native captures. Synthetic test input is omitted from new UI text dumps. Payment/order/provider references are intentionally retained as requested; they are not secret keys.
- An initial automatic browser accessibility dump emitted the configured **public Stripe test key** in an iframe URL. Its value is not reproduced or saved in this report. Subsequent snapshots used redacted DOM output, and artifact scanning checks for credential-shaped strings. No secret keyfile was opened. The chat tool output cannot be retroactively erased; this is a handling limitation of the run, not a claim that no identifier was ever exposed.
- One API harness invocation attempted retry observation before the normal buffer expired and recorded `state_timeout_held_none`. This was a harness timing error, retained in the results history, not a product failure. The runner now waits for `maker_pending`, then performs acceptance. A separate standalone-decline staging request correctly coalesced with the earlier canceled basket; that fixture is BLOCKED and not counted as a new order. A later fresh native-decline fixture was staged explicitly.
- All temporary raw XML is on the phone under unique `/sdcard/ocp-qa-*.xml` names; no cleanup/deletion was issued. Host evidence contains redacted/allowlisted data only.

## Two-strike checkpoint — native two-maker submission BLOCKED

The native basket held one Date maamoul box and one Ghorayeba box, with distinct per-maker totals. The original card-fill helper was interrupted by a Google system autofill prompt; Cancel was selected, with no real wallet data used. A first bounded repair cleared fields before entry but a subsequent observation found the sheet blank. A second repair added fresh focus and exact synthetic-digit validation; it stopped with `Test input validation failed; no submit`. Under AGENTS rule 8, that approach stopped, the test sheet was canceled, and no Place request was sent. The helper is retained as experimental/blocked, not certified replay automation. This is an automation limitation, not a reproduced product payment failure.

The initial native bank-failure fixture also expired without execution during fresh-tree acquisition failures and is BLOCKED. A distinct replacement order was subsequently staged and its real native FAIL button executed successfully; it exposed QA-PAYMENT-02. Both identities and histories remain in the references. No unexecuted test was retroactively passed.

One phone UI command sequence was accidentally overlapped with a still-running UI dump while diagnosing idle failures. Those observations were not used as result proof; later phone actions were serialized and fresh screenshot fallback used. `verified-native-bank-failed.*` is a superseded transition capture, not successful failure-case evidence.

## Final readback

`final-audit` read 15 unique scoped order references and their charge/refund trails. Available stock matched the quantities still held or consumed by this run: Date maamoul 1 of baseline 5, Ghorayeba 2 of baseline 3, Brownie 0 of baseline 0 at the final recorded instant. No negative availability. Only API available-stock accounting and visual stock states were verified, not an independent database ledger/concurrency proof. Baseline buyer references remained readable, including original Buyer One order `41ccbe98-52c1-4a97-89fc-5afa716d9b87`. No data was deleted or reseeded. Pending jobs may naturally change states after a timestamped readback.

All text artifacts were scanned for credential-shaped values; the finalizer also checked that every cited screenshot exists. [manifest.json](manifest.json) records hashes and superseded files. The local API audit contains the exact observations; a filename alone is never a PASS.

Test-card behavior was selected from [Stripe's testing documentation](https://docs.stripe.com/testing#regulatory-cards), using the app's TEST UI. No direct agent-to-Stripe secret-key call was made.

## Repeatable runners

Read `RUNNER.md`. `phone.py` is an exact-label ADB driver; `fill-test-card.py` only fills an observed TEST sheet with public synthetic values; `api-runner.mts` stages/checks known synthetic orders through the existing sandbox API. `audit` is read-only to the application. Mutating phases require renewed admission and the intended sandbox state; never run all modes blindly or replace the method references with keys.

No supplied W6 database bootstrap runner was executed: `apps/web/e2e/sandbox.mts` creates, migrates, seeds and drops a database, contrary to this run's constraints.

## Acceptance boundaries

TalkBack, iPhone, VoiceOver, small physical phone, maximum font size, bilingual approval, concurrent two-browser-tab UI, airplane-mode-at-submit and formal complete A01–A12 acceptance remain unexecuted unless a later explicit row says otherwise. Correct money totals or a successful browser challenge cannot pass those checks.

Delivery coverage, delivery fees, departure, delivery handoff and delivery cancellation are BLOCKED: all current synthetic listings advertise pickup only, and the client order schema is `method: literal('pickup')`. No delivery order was fabricated, and pickup was not substituted for delivery acceptance.

The original orders are retained. The runners verify original known buyer references remain readable; no blanket assertion about all database rows is made without a database-wide snapshot. Newly created QA orders and their final states remain available in `api-results.json`. No orders are deleted after testing.
