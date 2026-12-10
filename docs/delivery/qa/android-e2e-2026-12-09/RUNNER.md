# Repeatable QA commands

Run from `A:\Work\Sweets-Home`, after fresh shared QA admission. Use only the already configured sandbox API and Stripe TEST clients. Do not use `.env` dumps, keys, SQL, database setup/cleanup, sweeping, or a global clock advance. The API file intentionally contains observed synthetic order and payment-method references for this run, not credentials.

## Read-only verification

```powershell
adb devices -l
node --import tsx docs/delivery/qa/android-e2e-2026-12-09/api-runner.mts audit
node --import tsx docs/delivery/qa/android-e2e-2026-12-09/api-runner.mts final-audit
python docs/delivery/qa/android-e2e-2026-12-09/phone.py snapshot fresh-screen-name
```

Snapshots fail if the target package is absent or fresh UIAutomator output cannot be obtained. Countdown screens can remain too busy; use a fresh ADB screenshot, inspect it, and act on observed coordinates. Never reuse an old XML file as current evidence. Screenshots must be redacted before delivery.

## UI driver

```powershell
python docs/delivery/qa/android-e2e-2026-12-09/phone.py tap 'Exact visible accessible label'
python docs/delivery/qa/android-e2e-2026-12-09/phone.py key BACK
python docs/delivery/qa/android-e2e-2026-12-09/phone.py launch
```

The device serial is explicit. The driver requires a unique enabled clickable element, never an arbitrary first match. After an action, obtain a fresh observation before choosing another target. Registered `online-cook-portal://` routes were used to reach known test orders; such navigation must be disclosed in evidence.

With an observed native Stripe TEST sheet open, `fill-test-card.py` fills only the known five-input card form. It neither saves the card nor submits an order. Review the current screen and submit separately. Google card-saving prompts must be declined (Not now); no real wallet/account data is used.

**Current limitation:** `fill-test-card.py` is experimental and BLOCKED after two failed repairs on this phone. Do not rerun it in this task. Exact input validation intentionally stops on mismatch. Preserve that guard; use a new admitted task to investigate the input/focus problem. A normal screenshot fallback is `screen.py verified-name` only on an observed target-app screen without sensitive inputs; it verifies focus and masks the top notification area. Card fields require `phone.py` redaction instead.

## API phases

`stage` refuses to overwrite existing results. It is for a separate admitted run directory with freshly reviewed synthetic method references. Current-run stages already exist and must not be replayed. `stage-native` also refuses a second staging. No automatic cleanup occurs.

Recorded phases: `stage`, `finish`, `native-before`, `native-after`, `stage-sca`, `accept-retry`, `stage-native`, `accept-native`, `verify-ui-payments`, `verify-native`, `audit`. Do not use `retry-success` after a UI retry already succeeded. Payment challenges are completed through actual UI; the runner never uses fake approval endpoints or calls Stripe directly.

`verify-ui-payments` and `verify-native` assert the state at that phase and may fail after an intentional later refund or expiry. Historical PASS records remain timestamped; later state changes do not make the original observation fabricated. The definitive user-facing case result includes all deadline and UI assertions, not just the runner's individual same-intent subchecks.

Use normal wall-clock waits. Jobs process through the existing worker. Monitor a running command with its returned session ID; do not start duplicate stage/accept commands. Preserve failing harness output, distinguish fixture mistakes from product defects, and follow the repository two-strike rule.
