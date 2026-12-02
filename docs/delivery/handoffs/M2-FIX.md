# M2-FIX · Mobile basket fixes from the day-12 rehearsal

Lane CL-1, contributed by Ahmed Salah. Shared admission: reservation `ahmed-m2fix-mx6lj8pi`, branch `cl1/M2-FIX-basket-recovery`, exclusive paths `apps/mobile/` and this handoff. Fixes findings F-Q3-01 and F-Q3-03 from [`docs/delivery/qa/day12-rehearsal-2026-12-02.md`](../qa/day12-rehearsal-2026-12-02.md).

## Done

- **F-Q3-01 · Basket quantity.** Each basket line now has **−** and **+** buttons (44 × 44 touch targets). Screen readers hear "Decrease Brownie tray" or "Increase Brownie tray" ("إنقاص" / "زيادة" in Arabic). **−** is disabled at 1 and **+** at 20. A change re-prices the review the same way removing a line does, and it clears the earlier step and error state. Removing a line is still done with **Remove**.
- **F-Q3-03 · No way forward from a claimed, fully rejected result.** When a purchase placed no orders (every maker rejected it) and this device can't send it again itself (it was claimed elsewhere or isn't tracked here), the result screen now offers **Send a new request**. That links the basket to the earlier purchase with the contract's `startRepeatPurchase` (R4-A6 `repeatOf`) and returns to the basket. Nothing is sent until the buyer reviews and places it again. The button is not shown when the earlier purchase placed an order, when the result is a revision, or when the basket is empty.
- `BasketProvider` gains `setQuantity(listingId, quantity)` and `startNewRequest(repeatOf)`.

## Tests run (commands and results)

```sh
npx -w @sah/mobile jest --runInBand __tests__/rehearsal-fixes.test.tsx   # before the fix: 2 failed, 1 passed; after: 3 passed
npx -w @sah/mobile jest --runInBand                                      # 13 suites, 77 tests passed
cd apps/mobile && npx tsc --noEmit                                       # no errors
```

New tests are in `apps/mobile/__tests__/rehearsal-fixes.test.tsx`:
- − and + change the line and the maker total ($21.20 → $42.40 → $21.20); − is disabled at 1.
- A claimed, fully rejected result offers **Send a new request**, sets the basket's `repeatOf` and goes to `/basket`.
- No button when the earlier purchase placed an order.

## Contract

None changed. Uses the existing `startRepeatPurchase` from `@sah/contracts`.

## Requests to other lanes

- **CX-2 (O4) and founders:** F-Q3-02 still needs a decision. A request linked with `repeatOf` is accepted by the server under R4-A6, so this fix gives the buyer a way forward either way. If all-rejected sessions stop claiming the basket, the loop should not appear in the first place.
- **CX-4:** web may want the same **Send a new request** action on a claimed, all-rejected result.

## Known gaps

- Verified by tests. On the phone, the quantity buttons were checked against the real API. The claimed-rejection path was not repeated live because it needs a fresh two-client race.
- The upper limit of 20 per line is a client-side guard. The server still decides availability.

## Next ticket can start (yes/no and why)

**Yes.** F-Q3-01 and F-Q3-03 are fixed on mobile. A09's remaining forks and F-Q3-02 are unchanged.
