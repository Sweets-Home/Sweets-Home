# Stripe sandbox device rehearsal · 9 December 2026

Lane CL-1 (QA), contributed by Ahmed Salah. Shared admission `ahmed-q3stripe-mxfx55ik`. The founder ran each test on the phone; the agent set up the environment and read results from the sandbox database. No agent handled a Stripe key, signing secret or pickup code.

## Build and environment

| Item | Value |
|---|---|
| Source | `main` at `418124b` (includes M4 PR #116 and W7), with only local, uncommitted native-build files |
| Mobile | Local Android development build (`npx expo run:android`), package `com.anonymous.onlinecookportal` set by Expo prebuild; Expo 58.1.1, React Native 0.88.1, `@stripe/stripe-react-native` 0.81.0 |
| Device | Samsung SM-S938B, Android 17, USB with `adb reverse` for ports 3000 and 8081 |
| PC | Windows 11 on ARM64 (Snapdragon 8cx Gen 2, 7.8 GB RAM); Java 17.0.21 ARM64; Android SDK 37, build-tools 37.0.0, NDK 27.1.12297006, CMake 3.31.6 |
| API | `npm run dev -w @sah/api` plus a separate `npm run worker -w @sah/api`, `PAYMENT_PROVIDER=stripe`, fresh seeded database `sah_test_97bb357ced16`, local PostgreSQL 16 |
| Stripe | Founder's sandbox (the same one as the F5 proof); Stripe CLI 1.56.1 listener forwarding to `/v1/provider-events/stripe`; the founder entered all keys |

## Results

| # | Test | Tester | Result | Observed |
|---|---|---|---|---|
| 1 | Phone purchase → maker acceptance → pickup | Founder (Ahmed Salah) | **Pass** | Buyer One paid with test card 4242. Order went held → maker_pending → confirmed → completed. Exactly one Stripe payment attempt (`succeeded`, 2,120¢, fee 91¢). Two signed provider events processed. One payable of 1,680¢ (`earned`). |

### Not run in this session

| # | Test | Status |
|---|---|---|
| 2 | Second order → maker cancellation → exactly one full refund | Not run. The 10 December completion run covered maker-cancel economics and the refund screen on the **fake** provider only. A real Stripe refund through the app, and the native recheck of the F-M1-REFUND-01 fix (#142), are still open. |
| 3 | Declined card → deliberate retry with another card | Not run |
| 4 | Bank authentication returns to the app on the original payment | Not run |
| 5 | Force-close/reopen and disconnect/reconnect without duplicates | Not run |
| 6 | Arabic and TalkBack on the Stripe flow | Not run |
| — | Web comparison of the same order at `localhost:3200` | Not run |

Test 1 is bounded evidence toward A08, P02.05 and the day-30 demo (E14, P02.06). It is not the founders' two-order demo, and it doesn't replace the money-trail or reconciliation views. Source `418124b` predates later merges, including #118 (customer accounts and delivery), #142, #154 and #155, so a rerun on current main is needed before acceptance.

## Findings

- **F-STRIPE-01 (setup steps, Atlas):** the job worker must run as a separate process when `PAYMENT_PROVIDER=stripe`. `main-api.ts` embeds the worker only for the fake provider. Without `npm run worker -w @sah/api`, the first order stayed `held` with `checkout.admit` and `order.release_buffer` overdue and never processed. The founder's setup steps omit this.
- **F-STRIPE-02 (API, CX-5/CX-1):** an idle PostgreSQL connection reset (`ECONNRESET`) crashed the API process. The `pg` pool has no `error` listener, so Node treats the event as unhandled.
- **F-STRIPE-03 (setup steps):** Stripe CLI 1.56 requires `--events` with `stripe listen`. In PowerShell, `@self` must be quoted (`--events-from '@self'`).
- **F-STRIPE-04 (Windows native build, CL-1/CX-1):** a native build on Windows needs long paths enabled and CMake 3.31.6 or newer (ninja 1.12). React Native's default CMake 3.22.1 bundles ninja 1.10.2, which fails on a 332-character object path. On this 7.8 GB machine Gradle ran out of memory until parallelism was reduced.
- **Environment note:** USB reconnects and adb server restarts repeatedly cleared `adb reverse`. A keeper loop restored it during the session.
