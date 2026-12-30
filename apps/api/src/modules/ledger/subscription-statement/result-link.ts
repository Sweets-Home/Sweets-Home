// SQL aliases i (invoice), t (attempt) and r (result). The result copies
// these keys at insert. A restored row must still agree before it can serve
// as a receipt. The amount is on the attempt and is checked against the bill.
export const resultInScope = `((r.attempt_id,r.invoice_id,r.number,r.maker_id,r.market_id,r.currency)
  =(t.id,i.id,t.number,i.maker_id,i.market_id,i.currency) AND t.invoice_id=i.id) IS TRUE`;

// A genuinely pending attempt has no result. A decision for its invoice and
// attempt number under a different ID requires review, even on failure.
export const validResultLink = `CASE WHEN r.id IS NOT NULL THEN ${resultInScope}
  ELSE NOT EXISTS (SELECT FROM subscription_results other
    WHERE other.invoice_id=i.id AND other.number=t.number) END`;
