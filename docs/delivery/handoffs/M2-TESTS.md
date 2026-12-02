# M2-TESTS · Remaining named R3/R4 mobile cases

Lane CL-1, contributed by Ahmed Salah. Shared admission: reservation `ahmed-m2tests-mx6h7kno`, ticket owner M2-TESTS epoch 1, branch `cl1/M2-TESTS-r3-r4-cases`, exclusive paths `apps/mobile/` and this handoff.

## Done

Closes the "R3/R4 named cases" gap in [`M2.md`](M2.md) with seven mobile tests in `apps/mobile/__tests__/r3r4.test.tsx`:

| Binding row | Case |
|---|---|
| R3-A2 | Removing maker B while the duplicate prompt is shown removes **Send a new request**; after a fresh review only maker A is sent |
| R3-A2 | A preview response that arrives after the cart changed is dropped; the screen says the basket changed and never shows the stale two-maker terms |
| R3-A2 | Changing the card discards the open review; the next review sends with the new card |
| R4-A6 | `purchase_in_progress` shows what differs beside the earlier purchase with **View it** and **Send a new request**, sends nothing more, and a new request carries `repeatOf` with a new purchase ID |
| R4-A6 | A receipt with `claimedBy` is shown as "already sent from your other device" |
| R3-A4 | `needs_attention` shows each maker's state and the captured total, and stops polling |
| R3-A3 | Two revisions whose replies arrive in reverse order both end up shown |

**Fix exposed by the tests:** `BasketProvider`'s `remember` and `rememberReceipt` were recreated on every checkout-history change, so any effect depending on them re-ran on each receipt (the reverse-order revision case looped until it ran out of memory). They are now stable `useCallback`s, as on web. The other six cases passed against existing behaviour, which comes from the shared `createCheckoutFlow`.

## Tests run (commands and results)

```sh
npx -w @sah/mobile jest __tests__/r3r4.test.tsx   # before the fix: heap out of memory in the revision case; after: 7 passed
npm test -w @sah/mobile                           # 12 suites, 74 tests passed
npx tsc --noEmit  (in apps/mobile)                # exit 0
```

## Contract

None changed.

## Requests to other lanes

- **Atlas (board):** the M2 R3/R4 named-case gap is closed by this ticket; independent QA still required.

## Known gaps

- The R3-A1 persistence cases (a lost reply recovered after an app restart) still need the AsyncStorage dependency requested in M2.
- The `needs_attention` stop-polling case waits 2 seconds of real time instead of using fake timers.
- No A01–A12 case is marked passed.

## Next ticket can start (yes/no and why)

**Yes** for Q3 (day-12 rehearsal and device checklist): its dependencies are integrated and the local sandbox API now runs on the founder's PC.
