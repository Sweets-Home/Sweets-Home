# Plan 03 founder policy decisions · 17 December 2026

Lane CL-1, contributed by Ahmed Salah. Shared admissions `ahmed-p03dec-mxr5hdfb` and, for the follow-ups, `ahmed-p03decb-mxr5pr9f` and `ahmed-p03decc-mxr5so4z`.

**Status: decided by Ahmed Salah, not yet confirmed by Abdulrahman Ibrahim.** These rows answer "Policy decisions to keep explicit" in [Plan 03](../../superpowers/plans/2026-12-16-03-orders-and-fulfillment.md). Until both founders agree, the affected features stay gated. The decisions cover the sandbox only. Nothing here approves live use, and the live-readiness reviews on page 26 of the specification still apply.

## Decisions

The numbers follow the 11-item list Ahmed was sent on 17 December. Items 12 to 14 were missing from that list. "Changed" means the decision differs from the recommendation in it.

| # | Topic | Decision | Against the list | Source |
|---|---|---|---|---|
| 1 | Custom quote validity | 24 hours from when the maker sends the quote, or until the latest time preparation can start, whichever comes first. | As recommended | p.9, p.11, R09.03 |
| 2 | Preorder maker response | 2 receiving-hours, or sooner if preparation must start sooner. | As recommended | p.9, R09.03 |
| 3 | Reservation during manual approval | Lasts until the maker's response deadline. | As recommended | p.9, R09.03 |
| 4 | Unknown payment on an order change | After 15 minutes, alert a person to reconcile. **Keep the extra capacity reserved until the payment result is known.** Paid: the change takes effect. Failed: release the extra capacity. The original agreement stays binding throughout. No second charge. | Changed: 15 minutes triggers the alert, not a release | p.10–11, R11.02, DL-05, P03-06 |
| 5 | Delivery boundary | Inclusive. Exactly 5.00 miles is inside a 10-mile diameter. | As recommended | p.12, R12.04 |
| 6 | Delivery pricing | The maker sets the price. The platform only suggests one. | As recommended | p.12, R12.02, R12.04 |
| 7 | Start Delivery and disputed departures | The maker's tap counts normally. The maker must allow location first. The app records it at the tap and again 5 minutes later, for disputes. **Only support can see it.** If the customer disputes the departure, the delivery fee is held until support reviews the evidence. | Changed: adds the two location records and the fee hold | p.12, R12.03, R12.04 |
| 8 | Free cancellation after a refused reschedule | **Ends when the customer accepts a later window.** The normal cancellation rules then apply. If the customer accepts no window, the right continues. | Changed: the list kept the right until delivery | p.14, R14.03 |
| 9 | Delivery photo retention | 180 days from completion, longer while a case or dispute is open. Subject to the privacy review. | Changed: the list said 90 days | p.13, p.24, R24.03 |
| 10 | Evidence access | See the table below. | Changed: narrower than "order participants" | p.13, p.24, R08.02 |
| 11 | Contact masking | Dates and order references are allowed. External links are restricted, and suspicious attachments are reviewed. | As recommended | p.8, R08.02 |
| 12 | Quote the maker already approved | After the 5-minute buffer, the app charges and confirms by itself. The maker does not tap Accept again. Capacity is still checked at checkout. | Not in the list | p.9, R09.03 |
| 13 | Undelivered food | See the rules below. | Not in the list | p.13, R13.03 |
| 14 | Rush pricing | Off for now. | Not in the list | R05.03 |

### Why 4, 8 and 9 differ

- **4.** Releasing the capacity after 15 minutes could sell the same slot twice if the first payment later succeeds. P03-06 already says never to release pending financial holds on a timeout.
- **8.** Otherwise a customer could accept a new time, let the maker cook and leave, then cancel for a full refund. Page 14 leaves the end point to the founders.
- **9.** Stripe says card networks typically let cardholders dispute a payment for [120 days, and longer in some cases](https://docs.stripe.com/disputes/how-disputes-work). A 90-day limit could delete the proof before the dispute arrives.

### Evidence access (10)

| Evidence | Customer and maker on the order | Support person assigned to the case |
|---|---|---|
| Delivery photo | Yes | Yes |
| Masked messages | Yes | Yes |
| Original unmasked messages | No | Yes, every view logged |
| Maker's precise location | No | Yes, every view logged |

### Undelivered food (13)

1. This applies when the delivery failed because of the customer, such as nobody being home. If the maker was late or went to the wrong address, it goes to support and the customer is not charged for another delivery.
2. The maker keeps the item until the end of their working hours that day. For food that spoils sooner, the maker sets a shorter time.
3. Until then, the customer can ask for the same item again and pays only a new delivery fee. The maker can agree or refuse.
4. After that, the item is marked expired. It cannot be delivered, and it never returns to stock or goes to another customer.

## Effect on Plan 03 tickets

| Ticket | Effect once both founders agree |
|---|---|
| 03, 05 | Use 1, 2, 3 and 12. Automatic routing of an already-approved quote can leave its gate. |
| 04 | Use 11, and the message rows of 10. |
| 06, 07 | Use 4. |
| 09, 10 | Use 5, 6 and 7. |
| 11, 12 | Use 8 as the chosen policy. Keep both test fixtures. |
| 13 | Use 9, and the photo and location rows of 10. |
| 14 | Use 13. |
| 19 | Phone location capture for 7. |

## Follow-up answers (Ahmed Salah, 17 December 2026)

1. **Location is required (7).** If the maker's phone blocks location, they must allow it before Start Delivery works.
2. **The second location record is required (7).** The app takes it automatically 5 minutes after the tap. If it can't, it sends a notification telling the maker to open the app.
3. **Location records are kept 180 days (7),** the same as photos, subject to the privacy review.
4. **A delivery that fails at or after closing time (13)** expires the item at once. This is intended.
5. **If the second location never arrives (7),** it does not count against the maker by itself. The record is marked missing, and support decides from all the evidence.

### Technical check for answer 2

- Feasible on Android. Location that only runs with the app open stops in the background, so the app needs [background location updates](https://docs.expo.dev/versions/latest/sdk/location/). Android shows the maker a visible notification while that runs, and it should start at the tap, [while the app is still open](https://developer.android.com/develop/background-work/services/fgs/service-types).
- The app has no location, background-task or notification package today. Adding them needs a new native build and a test on a real phone with the screen locked.
- Expo's documentation asks for both foreground and background permission for this. Ticket 19 should confirm the smallest permission that works.
- A browser can't be relied on in the background, so makers on the web depend on the open-the-app reminder.
- iPhone asks for stronger permission. iPhone is already deferred to Phase 2.

## Still open

1. **Permission given but no signal.** Suggested: allow Start Delivery and mark the location as unavailable.
2. **The reminder and driving.** The maker may be driving 5 minutes after leaving. Suggested: the notification says to open the app only when safely stopped, and any time before handoff is accepted.
3. **For Abdulrahman Ibrahim:** specification page 12 and R12.03 (Agreed) enable Start Delivery right after confirmation. Requiring location adds a condition to an agreed rule, so both founders need to accept it.
