# A01 recoverable, single purchase · 3 December 2026

Q3-A01 run by CL-1 with founder Ahmed Salah on the founder's PC and Salah's phone. Synthetic personas and the fake payment provider only; no keys, provider calls or real payments.

## Build and environment

| Item | Value |
|---|---|
| Source | `main` at `4ac30b2`. Application code is identical to `07ef8e4`, where the checkout API tests ran |
| Database | Local PostgreSQL 16.16 with PostGIS 3.4.2 |
| Tests | Checkout API tests on an owned run database; contracts, mobile and web suites |
| Live driver | The original [A01 recovery driver](../../qa/a01-live-recovery.mts) targeted a seeded database and an API on `127.0.0.1:3100` with the shared checkout client from `@sah/contracts`. It rejected redirects and non-loopback requests. Independent review later found gaps in proving the child and seed owned those endpoints. |
| Device run | Mobile app (Expo Go 58.0.5) on Salah's phone, Android 17, as Buyer One; web (`SAH_WEB_BACKEND=real`) in Chrome as Buyer One; local sandbox API on `127.0.0.1:3000` |

The local API restarted once earlier in the day (during a dependency install), which reset its sandbox clock to 18:00. Some earlier rehearsal rows are therefore stamped later than the clock used here. This doesn't affect the checks below.

## 1. Tests

| Suite | Result |
|---|---|
| `apps/api` `test/checkout.test.ts` (owned PostgreSQL) | **141 passed** |
| `packages/contracts` | **202 passed** (11 files, including checkout-once, claim binding, storage and the flow) |
| `apps/mobile` | **116 passed** |
| `apps/web` | **169 passed** |

The A01 API cases among the 141:
- the same intent sent again (even under a new key and with spare stock) returns the original;
- a different basket under the same intent, or a different body under the same key, is refused;
- the signed-in buyer finds every checkout from any device, and nobody else can;
- a half-admitted checkout shows as processing on another device and finishes once;
- a busy maker gets a bounded 202 and a lookup, then each maker finishes once;
- two tabs sending the same purchase with their own previews make one checkout;
- a recent identical basket is found in one server lookup, even behind more than five pages, and a 200-line purchase by its 64-hex digest;
- one purchase is claimed across separate client IDs, `repeatOf` is limited to the owner, market and family, and one deliberate repeat is allowed;
- settled claims expire at 30 minutes in each final status, while a maker-pending purchase stays claimed past the window;
- a repeated offer ID is refused before anything is stored;
- known rejections are stored in the receipt, and the response needs no extra connection when admissions can't connect;
- attention continuations and OPS admission survive lock waits and revoked authority;
- a mixed charged and unadmitted result after a timeout is exposed and kept across reads, and an expired recovery requires fresh consent.

## 2. Contributor-reported live API run

The contributor reported **14/14 checks** with a fresh seed and the shared checkout client driving each simulated device. The busy-maker case was added after the first reported 11/11 run. These are observations from the original helper. Later corrections have regression coverage for effective PostgreSQL settings, the owned database proof, IPC shutdown and the private parent HTTP transport. An independently observed run of the repaired helper against the live synthetic sandbox is pending. [Correction and test record](../handoffs/Q3-A01.md).

| Fork | Observed |
|---|---|
| Reply lost after the server registered the purchase | The phone got a network error and no result. The server had 1 checkout and 1 order. Another session of the same buyer with empty storage found it in history (`complete`) and by ID before any resend. The phone recovered the same ID (`alreadySent: true`); still 1 checkout, 1 order. Buyer Two reading that ID: 404 |
| 401 before the server registered it | The contributor observed no stored checkout, lookup 404, then 1 checkout and 1 order under the original ID. The original helper reused the existing token and did not count forwarded checkout POSTs. |
| Same ID, different contents (with that basket's own correct digest) | 409 `intent_body_changed`, `differs: ["contents"]`; no new checkout or orders |
| Two devices, independent IDs and storage, the same basket with lines reversed, sent at once | One checkout and one order per maker; the other device got `claimed` with `claimedBy`. Its **Send a new request** (linking the basket with `repeatOf`, as the app does) made exactly one new purchase (one order per maker), linked by `repeatOf` |
| Two tabs sharing storage, sent at once | One purchase ID sent, one order |
| Busy maker: Maker B's stock row locked, two trays + one box sent | Answered `processing` in **2,034 ms** (inline budget 2 s; test threshold 2.5 s) with a lookup; another session saw `processing` with one maker pending. The API was stopped while B waited (health then down) and restarted with the sandbox clock carried over; after the lock was released, the backstop admitted B **exactly once**: 1 checkout, 1 order per maker, nothing rejected |

## 3. Device run

Sandbox times on 2026-12-07; each result was checked against the server's checkouts and orders.

| Row | What happened | Server record |
|---|---|---|
| 12 | Phone, Brownie tray: **Place request**, airplane mode on straight away, then off and Place request again | 1 checkout (19:49:21), 1 order |
| 12 | Phone, Ghorayeba box: Place request, app force-closed straight away, reopened | 1 checkout (19:50:54), 1 order |
| 12 | Phone, a further Date maamoul box attempt | 1 checkout (19:52:23), 1 order |
| 22 | Web, two tabs of one Chrome profile sharing one basket, each with its own review, **Place request** fired in both within 1 ms; once with Web Locks present (Buyer Two, one Ghorayeba box) and once with `navigator.locks` removed in both tabs (two Brownie trays) | Each run: 1 checkout, 1 order; both tabs then showed the same purchase |
| 16 | Web as Buyer One, the same one-tray basket within 30 minutes of the phone: the review warned **"You already sent this request at 2:49 PM."** with **View it** (linking to the phone's purchase `ea034ee5…`) and **Send a new request**. Nothing was sent; the basket was then cleared | No new checkout |

## Not covered

- Holding all four admission permits at once (API tests only), a force-close with controlled in-flight reply timing, and sign-in expiry on a device. The original API run injected a 401 before the checkout request reached the API.
- A delayed acknowledgment with a basket edit, network loss plus cleared browser data then finding it on the phone (row 20), and a fresh browser profile (API and contract tests only).
- Card, allergen, pickup or price differences against a claimed purchase on a device (API tests only).
- B held past the 30-minute admission budget, `needs_attention`, and OPS **Admit now** / **Reject with reason** (API tests only).
- The installed mobile build without `crypto.randomUUID` (row 23) and the lookup outage proxy (row 24).
- Arabic on web and switching locales; iPhone.
- Checklist rows 12, 16 and 22 are recorded in the device checklist by Q3-A07B.
