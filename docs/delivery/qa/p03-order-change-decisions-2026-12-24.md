# Plan 03 order change decisions · 24 December 2026

These answer the ten decisions listed in [P03-06](../handoffs/P03-06.md) and the payment questions of P03-07. They approve the rules and the design. **They do not approve a merge:** a change that moves money still needs Abdulrahman Ibrahim's sign-off on the exact code (`AGENTS.md` rule 6). They cover the sandbox only.

## The ten decisions

**Approved by Abdulrahman Ibrahim, 2026-12-24**, in a signed letter that Ahmed Salah passed on. Ahmed had decided them on 2026-12-23.

| # | Decision | What the letter adds | Where it stands |
|---|---|---|---|
| 1 | Both sides can answer until the agreed window starts, plus 5 minutes. A proposal made later gets 5 minutes. A ready order gets 30 minutes. | Changes are refused once the order is too far along. | P03-06 |
| 2 | Food can be added after closing if both approve and there is room. | Never oversell. The maker and the products must still be eligible. | P03-06 |
| 3 | No fixed limit on requests or proposals. | Add rate limiting and protection against abuse. **Only one settlement may be open per order.** | One settlement: P03-07 keeps it. Rate limiting: not built, needs a ticket |
| 4 | Extra capacity is held for 2 hours at most before both approve. | Once the payment starts, the 2 hours no longer apply. If the result is unknown for 15 minutes: alert Finance, keep the hold, look the payment up, never charge again. Release only after a confirmed failure or an authorised resolution. | P03-06 and P03-07 |
| 5 | The original order stays binding and can be delivered while the change is being paid. An approval cannot be withdrawn after that. | The customer sees that the change is pending. If the order is delivered, completed or cancelled first, the change must not take effect late, and a late extra payment goes back. It never becomes maker money or platform income. All of it is in the audit history. | P03-07. P03-08 must not activate late |
| 6 | The maker enters a new address and the customer approves it. | Check coverage, ZIP and radius, products, fees, taxes and timing again before the last approval. | P03-06, except taxes: orders with tax cannot change yet |
| 7 | Pickup to delivery, or the reverse, is a separate request. | It gets its own ticket and must not delay P03-07 or P03-17. | Refused today |
| 8 | A restricted maker may raise the price of an order they have, if the customer agrees. | **Not** when the restriction is about fraud or financial misconduct, food safety, a suspension, the law, or changes to money. | **Not met.** P03-06 does not check the restriction on a change of price alone |
| 9 | More of a paused product can be added to an order that already has it. | Only a voluntary pause. **Never** a product stopped for food safety, a recall, an administrative or legal reason. | **Not met.** P03-06 does not check why the listing is off |
| 10 | Keep the original invoice. A paid order pays or gets back only the difference. | An unpaid order pays the new total once. Paid orders come first; unpaid orders get their own ticket. | Paid orders: P03-07 and P03-08. Unpaid: refused today |

## The payment design

**Approved by Abdulrahman Ibrahim in the same letter:**

- One order has one original payment. That payment, its invoice and its commission record never change.
- An extra payment is a separate, recognised entry linked to the order and the approved version of the change.
- Commission is worked out again on the new product value with the order's own rate. Delivery carries no commission.
- One order stays one qualifying sale and one referral.
- Existing financial checks are extended to recognise a verified settlement, never weakened.
- If the original payment is unknown, it is resolved before anything more is collected.

## Decided by Ahmed Salah, 2026-12-24

Abdulrahman Ibrahim confirms these when signing off P03-07.

1. **The original food is handed over before the extra payment succeeds.** The extra payment goes back automatically, in full, the way the customer paid.
2. **The original food is handed over before a reduction is sent.** An agreed discount is still paid back. A reduction for less or smaller food is not, because the customer received the original order.
3. **Time to pay.** His words: "5 mins to pay after the maker agrees and one time retry". (DL-50)
   *Applied as:* 5 minutes from the last approval, whoever approves last. The order's card is charged first. If that fails, the customer has one retry with any saved card. After that the change ends and the original order stays. The saved-card part was the coordinating session's suggestion, and Ahmed did not object.
4. **A refund for less food was already sent, and then the original food is handed over.** It was suggested that the platform covers it. His words: "no this is the maker's mistake". (DL-52)
   *Applied as:* the platform does not cover it. The customer keeps the refund, the agreed lower price stands for the maker's share, commission and service fee, and Finance is told. If the bank confirms that the refund failed, the original price stays and the refund cannot be sent again. The coordinating session chose this way of applying his words. **Ahmed confirmed it on 2026-12-24:** the lower price stands, the maker loses only their own share, and the platform does not earn its fees on that part.

## For Abdulrahman to confirm at sign-off

- **Decisions 1 to 4 above**, and separately the way 3 and 4 are applied.
- **A customer cancels a delivery after it has left, and an agreed reduction was already sent.** Nobody was asked about this case by name. The coordinating session applies decision 4 to it: the customer keeps what was already sent back.
- **The bank refuses a refund for less food, and the customer cancelled after departure.** The original price stays and the refund is not owed, whether the bank refuses before or after the cancellation. This is the coordinating session's reading of Ahmed's decision 4, not his own words. The reason: this cancellation returns nothing, so it never counted the refund.
- **The bank refuses a refund that another cancellation counted.** It stays owed, and Finance sends it again. This covers a maker's cancellation at any time, and a customer's before departure. Example: the order is 42.66 and the refund for less food is 19.08. The delivery leaves, the maker cancels, and 23.58 is returned. The bank then refuses the 19.08. It is still owed. Asked for by Nabil's security review.
- **An agreed discount, and the customer cancels after departure.** The discount is still paid back, whether it was not sent yet, on its way or refused by the bank. This applies decision 2, that an agreed discount is still paid back after the handover, to a cancellation.
- **When an agreed discount is not paid after all.** If it was not sent yet, and the original payment is under review or disputed, or earlier refunds left too little of it, the change ends as failed and nothing is paid, with or without a cancellation. It is not tried again later, and Finance is not alerted. Nabil's review found that the documents did not say this. Nobody was asked about it.
- **Departure ends a change of food or address.** The letter names delivered, completed or cancelled. P03-07 also stops a change of food or address once the delivery has left, because the original food is already on its way. A change of price alone goes on.
