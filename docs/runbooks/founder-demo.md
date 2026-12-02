# Founder rehearsal: ready-stock pickup

These rehearsals use synthetic people and test payments. Real payments and production activation remain disabled. Stripe is a separate founder-owned prerequisite; fake-provider results cannot sign off the day-30 Stripe milestone.

## Automated W6 browser rehearsal

Use Node 24 and the existing installed workspace (`npm ci`). PostgreSQL 16 with PostGIS must be available locally, for example through the repository's existing `npm run db:up`. The runner requires an explicit maintenance connection to the local `postgres` database. It creates a fresh marker-owned `sah_test_<run-id>` database, migrates and seeds it, starts its own real API and Next development server on loopback, then closes them and drops only its own database. It never resets a shared development database, adopts an existing run, enables sweeping, or uses Stripe.

The existing browser test convention supplies Playwright externally. If tools are not already installed, prepare a disposable tools directory outside the repository:

```bash
w6_tools=$(mktemp -d)
npm install --prefix "$w6_tools" --no-save --no-package-lock playwright axe-core
node "$w6_tools/node_modules/playwright/cli.js" install chromium
export PLAYWRIGHT_MODULE="$w6_tools/node_modules/playwright/index.mjs"
export AXE_CORE_PATH="$w6_tools/node_modules/axe-core/axe.min.js"
export DATABASE_URL_TEST_ADMIN=postgres://sah:sah_local_only@127.0.0.1:5432/postgres
export W6_SOURCE_REVISION=$(git rev-parse HEAD)
npm run e2e -w @sah/web
```

Use the installed Chromium by default. An existing local browser can be selected with `CHROMIUM_BIN`; optional `W6_CHROMIUM_ARGS` is a JSON string array. Those are runner settings, not application settings. No rule is disabled in the axe scan; serious or critical WCAG A/AA violations fail the run.

Expected: three PASS lines and a report path. The run verifies:

1. A real browser places a $20 brownie order. The same server order is shown in English and Arabic; countdown markup stays quiet for assistive technology. The cook accepts from the web UI, the server captures $21.20 once, the buyer displays the pickup code, and the cook completes pickup through the UI. The statement and Earnings page show $16.80 earned. English/Arabic order pages pass the serious/critical axe gate, with a narrow Arabic viewport checked for horizontal overflow.
2. A two-cook basket is placed through the UI. Authenticated cook API actions accept one order and decline the other. The browser shows each cook's actual outcome and only $19.08 captured. The declined order has no payment attempt.
3. A cook cancels a confirmed web order using the reason, stock selection and confirmation UI. The server settles one full $15.90 return, refuses a second cancellation, and preserves one refund. The customer sees the settled refund and the cook's cancel action disappears.

Each execution has a unique directory beneath `apps/web/evidence/runs/w6/`, containing `results.json`, screenshots and `next.log`. `status: passed` requires both journeys and cleanup to finish. A failed cleanup must not be treated as a green run. `KEEP_TEST_DB=1` explicitly retains only the owned run database; its report states retention. Keep ownership credentials private and never paste session headers or tokens into evidence.

## Manual day-12 rehearsal

Start a fresh owned sandbox with the existing `npm run seed -w @sah/api` command and use the retained database name it prints to configure the local API. Use `APP_ENV=sandbox`, `PAYMENT_PROVIDER=fake`, the existing synthetic session/handoff settings and a reproducible `SANDBOX_CLOCK_START=2026-12-07T15:00:00.000Z`. The API's embedded fake worker and controls share one clock. Configure the web development server with `SAH_WEB_BACKEND=real`, `SAH_WEB_API_URL=http://127.0.0.1:3000` and `SAH_WEB_MARKET_ID=00000000-0000-4000-8000-000000000101`. Configure mobile using its documented loopback connection; Android physical devices require the existing USB `adb reverse` setup.

Use two buyers on phones (or a phone and browser), the cook on web, and Founder A as the operator. The operator performs global clock advancement and job draining; buyers and cooks do not receive operator authority.

1. Buyer One and Buyer Two open the last Brownie tray and submit concurrently. Record one winning hold and the losing stock response, with no duplicate charge.
2. At 4:59 after that request, the cook queue remains empty. The winning buyer cancels, is not charged, and stock returns. Operator drains jobs; the canceled order never appears for acceptance.
3. Place a fresh request. Advance 5:00 from that new request and drain. The cook receives it with its reply deadline. These are separate orders proving separate boundaries.
4. Complete acceptance, pickup and earnings. Follow every relevant row in `docs/qa/p1-device-checklist.md`, including forced app restart, two-tab recovery, Arabic digits, screen-reader-only completion and cross-device history. A successful browser rehearsal does not clear those manual rows.
5. Run the existing L6 scenarios and L5 restore drill using their owned database lifecycle. Preserve their actual reports; do not relabel them as integrated A01–A12 acceptance.

## Day-30 financial sign-off: waiting for Stripe

The founders first supply and review authentic F5 sandbox evidence. The complete Stripe adapter and W7/M4 test payment collection must then be integrated and independently tested. No agent enters or receives founder keys.

After those prerequisites, repeat one $20 phone order visible on web ($21.20 captured, $16.80 earned after verified pickup), then a second $20 web order canceled from the cook's screen with exactly one $21.20 refund. Confirm the actual Stripe fee adjustment in the cook's statement, reconcile both charges and the refund with the same provider references, and attach the signed-event/proof, scenario and restore reports. No approximate fee, fake reference, offline fixture or this W6 run can replace Stripe evidence.

## Outstanding sign-offs

The remaining mobile persistence/restart and R3/R4 cases, full staff approvals/reconciliation UI and API contract promotions, iOS/VoiceOver and new-screen TalkBack checks, Arabic wording approval, founder Stripe proof, and independent integrated A01–A12 acceptance stay open until their own evidence is recorded.

