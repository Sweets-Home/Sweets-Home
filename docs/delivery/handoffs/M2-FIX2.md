# M2-FIX2 · Combined estimate on the mobile review

Lane CL-1, contributed by Ahmed Salah. Shared admission: reservation `ahmed-m2fix2-mx7a8a2n`, branch `cl1/M2-FIX2-combined-total`, exclusive paths `apps/mobile/` and this handoff. Fixes the mobile half of A07 finding F-A07-01 from [`docs/delivery/qa/a07-two-maker-2026-12-03.md`](../qa/a07-two-maker-2026-12-03.md).

## Done

- The checkout review (`apps/mobile/src/components/CheckoutReview.tsx`) shows **Estimated total** under the makers when the review has more than one maker. It's the sum of the server-priced maker totals, per currency, using the existing `estimatedTotal` string ("الإجمالي التقديري" in Arabic).
- Each maker still accepts and charges separately; the estimate is never a combined charge. With one maker the line isn't shown, since it would repeat that maker's total.

## Tests run (commands and results)

```sh
npx -w @sah/mobile jest --runInBand __tests__/checkout.test.tsx -t "estimate"   # before the fix: 1 failed, 1 passed; after: 2 passed
npx -w @sah/mobile jest --runInBand                                            # 15 suites, 118 tests passed
cd apps/mobile && npx tsc --noEmit                                             # no errors
```

New tests in `apps/mobile/__tests__/checkout.test.tsx`:
- a two-maker review shows "Estimated total" with 37.10 (21.20 + 15.90) before anything is sent;
- a one-maker review doesn't.

Checked on Salah's phone (Android 17, Expo Go) as Buyer One against the local sandbox API: Brownie tray (Maker A) and Ghorayeba box (Maker B) reviewed with **Estimated total $37.10**.

## Contract

None changed.

## Requests to other lanes

- **CX-4:** the web half of F-A07-01. The web review also needs the combined estimate.
- **QA (CL-1 / Q3):** update the A07 evidence and checklist row 5 note once this merges.

## Known gaps

- The Arabic layout of the new line was not checked on the device.
- iPhone not checked.

## Next ticket can start (yes/no and why)

**Yes.** Independent of other work.
