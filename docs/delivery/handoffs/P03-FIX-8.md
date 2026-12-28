# P03-FIX-8 · The payout pages understand a changed price

Maya, lane CX-4 work, reservation `maya-p03-fix-8-my6yd5o4`. Base: `main` at `d7e584b5213b7a0e540e00619b95d4ed0c3bdda5`, which contains P03-FIX-6 (merged as `135fd6eb`). It must be merged before P03-08 goes live. Independent review still has to happen.

## Done

An agreed price change can add to or take from the maker's pay. P03-FIX-6 lets the server pay that difference out. The payout pages refused such an answer, because their check added up only missing items and weekly bonuses. The maker, on web and phone, and Finance would have seen an error instead of the payout.

- **Contract** (`packages/contracts/src/payouts.ts`): an adjustment with the reason `order_change` is accepted with either sign. It must belong to a sale in the statement, must not be zero, and carries `includedInPreview` like the weekly bonus.
- **What is refused:** a total that is wrong by one cent; a change without a sale; a change that is left out of the total although its sale is being paid; a discount on a sale that was paid earlier, or on a reversed sale, that is left out without a Finance review.
- **Server** (`ledger/desk/statement.ts`): sends `includedInPreview` for a price change. The amounts are the ones the scheduler uses.
- **Finance page** (`run/review.ts`): a payout that contains a price change can be scheduled. The reviewed list of sources includes the change, also when its sale was paid earlier.
- **Label:** Finance sees "Price change" / "تغيير السعر" instead of `order_change`. The maker sees it on web and phone instead of the general word "Adjustment".

**Side effect: Finance now also gets the schedule button for a payout with only a weekly bonus.** The page had no button to schedule a payout that contains a weekly bonus, because it ignored bonuses in its own sum. A payout with a price change and a bonus needs both, so payouts with only a bonus now get the button too. This works as soon as this ticket is merged; it does not wait for P03-08. The server already allowed this. Payouts without a bonus or a price change are unchanged.

## Tests run (commands and results)

Local PC, real PostgreSQL, fake payments. One database run at a time. All results in the table are on top of `d7e584b5`. The deliberate faults ran on an earlier base and were not repeated; the move did not change this ticket's code.

| Folder and command | Result |
|---|---|
| `packages/contracts`: `vitest run` | 325 passed |
| `apps/web`: `vitest run src/components/finance-money src/components/order-money` | 131 passed |
| `apps/mobile`: `jest --runInBand` with `order-money`, `plan05`, `maker`, `delivery-copy`, `support` and `statement-copy` | 155 passed |
| `apps/api`: `vitest run test/payments/desk/desk.test.ts` | 16 passed |
| `apps/api`: `vitest run test/plan05/postings.test.ts` (reads the maker's payout page) | 30 passed |
| `apps/api`: `vitest run test/plan06/finance-cycles.test.ts` (reads both payout pages) | 11 passed |
| Typecheck of `apps/api`, `apps/web`, `apps/mobile`, `packages/contracts` | clean |

**Red first:** contract 10 failed, Finance page 7, maker's page 2, phone 2. The three server tests were written after the server line. With that line taken out, all three fail.

**What the tests cover:** a price change alone, up and down; one together with a missing item and weekly bonuses (contract and Finance page); and one that joins a later payout than its sale (contract, Finance page and server). The server test reads both pages through the same check the apps use.

**First database run:** 2 of 16 failed. The new test handed the order over too late for that payout. Only the date in the test changed.

**Deliberate faults:** 17, one line each. One in the contract was not caught at first: a discount already in a prepared payout while another sale waits. A case was added, and all 17 are caught now.

Not run: the full API suite, the browser tests, the mobile app on a device, real Stripe.

## Contract

`GET /v1/maker/payouts` and `GET /v1/ops/markets/{marketId}/makers/{makerId}/payouts`. No new route, request field or permission. One item of `adjustments`:

```json
{
  "adjustmentId": "00000000-0000-4000-8000-000000000999",
  "orderId": "00000000-0000-4000-8000-000000000972",
  "amountMinor": -238,
  "reason": "order_change",
  "batchId": null,
  "includedInPreview": true
}
```

`includedInPreview` is true only when the amount is part of `availableMinor` now. It is false once the change is in a payout (`batchId` is set), while its sale waits, and during a Finance review.

An older app does not know this item and shows its existing error for such a payout. No such item exists before P03-08.

## Requests to other lanes

None. `packages/contracts/CHANGELOG.md` has this ticket's entry; the file was handed over after P03-FIX-6 was merged.

## Known gaps

- P03-08 is not built. The server test uses a marked stand-in that writes the posting P03-FIX-6 describes.
- Inside a prepared payout, the maker's page still calls every difference "Adjustment". The list above it has the name and the same payout number.
- A discounted order that was cancelled on its way still stops all of the maker's payouts. That is the open decision M4 in P03-FIX-6. The check here would have to change with it.

## Next ticket can start

No. P03-FIX-6 is merged, but this ticket must be reviewed and merged first.
