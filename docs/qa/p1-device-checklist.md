# P1 device and assistive-technology checklist

All manual rows remain pending on the target devices until a tester records device, OS, build, name, date, result and retest evidence. Automated browser checks supplement these rows; they do not sign them off.

Existing Android shell startup/persona/EN–AR/TalkBack evidence is in `docs/delivery/qa/M1-device-evidence.md`. It does not establish accessibility of the newer customer/cook screens. iOS/VoiceOver remains pending. The M2-API Android real-API order/pickup run is recorded in `docs/delivery/handoffs/M2-API.md`.

W6's automated real-backend browser run covers EN/AR order views, countdown markup, a two-maker checkout, pickup/earnings and maker cancellation/refund. It writes a separate run report and screenshots under `apps/web/evidence/runs/w6/<run-id>/`. Check report `status`, source revision and independent QA before using evidence. A01–A12 remain pending; no checkbox below is automatically accepted.

Record each execution in this table:

| Device / OS | App or browser | Source/build | Tester/date | Checklist row | Result | Defect/retest evidence |
|---|---|---|---|---|---|---|
| Salah's phone, Android 17 | Mobile app in Expo Go 58.0.5, local sandbox API | `main` `dd1e492` (mobile code unchanged at `a0d04d0`) | Ahmed Salah, 2026-12-03 | 19 (first half) | **Pass**: in Arabic with TalkBack on, Maker A typed ٠٠٠٢٦٩ (code 000269) and it was accepted first try | [A10 record](../delivery/qa/a10-pickup-handoff-2026-12-03.md) §4 |
| Salah's phone, Android 17 | Mobile app in Expo Go 58.0.5, local sandbox API | `main` `a0d04d0` | Ahmed Salah, 2026-12-03 | 19 (second half) | **Pass**: Expo Go storage cleared (in place of a reinstall), project reopened, signed in as Buyer Two; My orders listed the earlier checkouts | [A10 re-check](../delivery/qa/a10-recheck-2026-12-03.md) |
| Salah's phone, Android 17 | Mobile app in Expo Go 58.0.5, local sandbox API | `main` `a0d04d0` | Ahmed Salah, 2026-12-03 | 11 | **Fail**: wrong codes show attempts left, down to 0 after the fifth, but the lock message ("too many attempts. try again later") appears only on a further Submit, with no unlock time, and Submit stays enabled | F-A10-02, owner CL-1; retest after the mobile fix. [A10 re-check](../delivery/qa/a10-recheck-2026-12-03.md) |
| Salah's phone, Android 17 | Mobile app in Expo Go 58.0.5, local sandbox API | M3-FIX `3cc3f1e`, merged to `main` as `0ebf477` | Ahmed Salah, 2026-12-03 | 11 (retest) | **Pass**: on two fresh orders, wrong codes showed attempts left; after the fifth, "Too many attempts. Try again later." appeared at once and Complete pickup was greyed out; changing a digit enabled it again. Server: 5 failed attempts and a 15-minute lock on each order | F-A10-02 fixed by M3-FIX ([handoff](../delivery/handoffs/M3-FIX.md)) |
| Salah's phone, Android 17 | Mobile app in Expo Go 58.0.5, local sandbox API | `main` `07ef8e4` | Ahmed Salah, 2026-12-03 | 5 | **Pass**: one basket with Maker A's Brownie tray and Maker B's Ghorayeba box, submitted once; Maker A accepted, Maker B declined; the result showed Maker A confirmed and charged 21.20 and Maker B declined and not charged. Server: one capture of 2,120 for A, no payment attempt for B. The review showed each maker's total but no combined estimate | F-A07-01 (combined estimate missing, mobile and web). [A07 record](../delivery/qa/a07-two-maker-2026-12-03.md) |
| Salah's phone, Android 17 | Mobile app in Expo Go 58.0.5, local sandbox API | `main` `07ef8e4` | Ahmed Salah, 2026-12-03 | 18 | **Pass** (mobile only): Maker A raised Brownie tray from 20.00 to 22.00 after the buyer's review. Place request was refused with nothing placed or charged, and the screen said "The price of Brownie tray changed from $20.00 to $22.00." with **Review the new offer**; after review, the order was charged 22.32 once (maker payable 18.48) and linked as a revision. Web side not checked | [A07 record](../delivery/qa/a07-two-maker-2026-12-03.md) |
| Salah's phone, Android 17 | Mobile app in Expo Go 58.0.5, local sandbox API | `main` `07ef8e4` | Ahmed Salah, 2026-12-03 | 21 | **Pass** (mobile only): Maker A added peanut at the same price after the buyer's review. Place request created no order and no charge; **Review the new offer** showed the peanut note; the accepted offer was charged 42.40 once. Web side not checked | [A07 record](../delivery/qa/a07-two-maker-2026-12-03.md) |
| Salah's phone, Android 17 | Mobile app in Expo Go 58.0.5, local sandbox API | `main` `07ef8e4` | Ahmed Salah, 2026-12-03 | 26 | **Pass, with a gap**: Maker A moved pickup from Perry Hall, MD to Nottingham, MD before the first review; the review showed Nottingham, MD before Place request, but with no note that it had changed, so it is easy to miss | F-A07-02 (no old/new pickup shown before the first review). [A07 record](../delivery/qa/a07-two-maker-2026-12-03.md) |


Run on: one small iPhone (SE size), one recent iPhone, one small Android, one recent Android, desktop Chrome, desktop Safari or Firefox. Record device, OS, app build (from the sandbox banner), tester, date and pass/fail for each row. A failure needs an owner and a retest date.

| # | Check | Spec / ticket |
|---|---|---|
| 1 | Persona sign-in; banner shows API build and "Maryland pilot (sandbox)" on mobile and web | T01 |
| 2 | Discover shows available, sold-out and paused states; guest sees no exact pickup address | T04, p.7 |
| 3 | Declared allergens, possible cross-contact and "none declared" read as separate items with VoiceOver and TalkBack | p.7 |
| 4 | Submit; countdown shows remaining time **and** an absolute time; the screen reader does not re-read every second | T06, req. client conventions |
| 5 | **From the phone**, put items from two makers in one basket and submit once. One maker accepts, the other declines. The result screen shows, per maker, what was confirmed, what was declined, and the amount charged ("Not charged yet" until that maker accepts) | T07, p.8 |
| 6 | Close the app while "Payment being verified"; open web; then reopen mobile. All three show the same state | T10, p.10 |
| 7 | Arabic on a small phone: totals, deadlines and the pickup code stay legible, focusable and correctly announced; codes are not reversed | T10, D13 |
| 8 | Text size at maximum (iOS Larger Text / Android font scale 2.0): no clipped buttons; all actions reachable | R02.02 |
| 9 | Keyboard only on web: every action reachable in a logical order with a visible focus indicator | R02.02 |
| 10 | Status is never shown by color alone (each tone has a text title) | req. journeys |
| 11 | Wrong pickup code shows attempts left; after five, the lock message appears | T11 |
| 12 | On a listing with 2 in stock, switch on airplane mode right after tapping Submit, then reconnect and tap Submit again; also force-close the app mid-submit and reopen the basket. Each time exactly one order exists | p.10, idempotency |
| 13 | A second tester completes the full purchase and pickup with a screen reader alone | T10 acceptance |
| 14 | After a declined payment, Retry lets the customer choose a different card | p.10 |
| 15 | With the Stripe test card that always asks for authentication (`4000 0027 6000 3184`), "Confirm with bank" completes on the same charge with no second charge. Failing the check offers a retry with another card | p.10, DL-07 |
| 16 | Submit a basket on the phone, then the same basket on web within 30 minutes: web warns "You already sent this request at …" and offers "View it" or "Send a new request". Sign-in expiry during Submit keeps the same attempt after signing in again | p.8, DL-31 |
| 17 | On the maker's phone and on web, a confirmed order shows "Cancel this order"; it asks for a stock choice and a confirmation, then the customer sees one refund of the full total and the maker's statement shows the card fee | p.14, T13 |
| 18 | A maker changes a price after the buyer opened the basket: Submit shows the old and new price side by side and sends nothing until "Accept new price"; the other maker's order is unaffected | p.8, A07 |
| 19 | In Arabic, the maker types the pickup code with Arabic digits (٠–٩), including a code that starts with ٠; it is accepted. Reinstall the app (or clear the browser), sign in again and find the earlier checkout under My orders | p.13, A01, A10 |
| 20 | Open the basket in two browser tabs and tap Submit in both at once: one checkout and one order per maker appear. Turn off the network right after Submit, clear the browser's data, sign in on the phone and find the checkout under My orders, even while it says "Still being placed" | A01 |
| 21 | A maker adds peanut (same price) after the buyer opened the basket: both apps show "Brownie tray now lists: peanut." and nothing is sent until the buyer accepts | A07, R2 |
| 22 | Two web tabs, each with its own preview, stock for two: press Submit in both, once with Web Locks and once in a browser without them. One seller order per maker. Tab B, opened earlier, shows "already sent" when used again. Only "Send a new request" makes a second order | A01, R2 |
| 23 | The installed mobile build (not Expo Go) on a device or emulator image where `crypto.randomUUID` is missing: a checkout completes and the purchase ID in the request is a valid UUID | A01, R2 |
| 24 | Turn the network off only for the duplicate lookup (proxy rule): the app says "We couldn't check for an earlier request" and sends nothing until Try again or Send anyway | DL-31, R2 |
| 25 | R3: open the shop in two fresh tabs of a new browser profile with Web Locks disabled (a browser flag or an older browser), add the same tray in both and place it: one cart, one order. Remove a maker while a duplicate or outage prompt is shown: the prompt disappears and only the remaining maker is sent after a new review | A01, A07, R3 |
| 26 | R3: before the first review, the maker moves pickup to another town at the same price: the review shows the new town before the buyer taps Place request | A07, R3 |
