import type { Queryable, Tx } from '../../db/pool';
import { err } from '../../platform/errors';
import { digest } from '../../platform/idempotency';

export const ACCOUNTS = {
  processorClearing: 'asset:processor_clearing',
  makerPayable: 'liability:maker_payable',
  refundObligation: 'liability:refund_obligation',
  taxPayable: 'liability:tax_payable',
  commissionRevenue: 'revenue:commission',
  serviceFeeRevenue: 'revenue:service_fee',
  processingExpense: 'expense:processing',
  makerCostRecovery: 'contra_expense:maker_processor_cost',
  platformRemedyExpense: 'expense:platform_funded_remedy',
  customerCredit: 'liability:customer_credit',
  /** The settled difference of an agreed change, until the change becomes the agreement or the order ends without it (P03-07). */
  revisionUnapplied: 'liability:revision_unapplied',
} as const;

export interface PostingInput {
  account: string;
  ownerId?: string | null;
  amountMinor: number;
}

interface JournalInput {
  economicEventKey: string;
  kind: string;
  sellerOrderId: string | null;
  currency: string;
  memo?: string | null;
  providerRef?: string | null;
  postings: PostingInput[];
  now: Date;
}

interface JournalIdentity {
  kind: string;
  sellerOrderId: string | null;
  currency: string;
  memo: string | null;
  providerRef: string | null;
}

export function safeMinor(value: bigint | string): number {
  const amount = Number(value);
  if (!Number.isSafeInteger(amount)) throw new RangeError('ledger total exceeds safe integer minor units');
  return amount === 0 ? 0 : amount;
}

function orderedPostings(postings: PostingInput[]) {
  return postings.map(({ account, ownerId, amountMinor }) => ({
    account,
    ownerId: ownerId?.toLowerCase() ?? null,
    amountMinor,
  })).sort((a, b) => {
    if (a.account !== b.account) return a.account < b.account ? -1 : 1;
    if (a.ownerId !== b.ownerId) return (a.ownerId ?? '') < (b.ownerId ?? '') ? -1 : 1;
    return a.amountMinor - b.amountMinor;
  });
}

/** Positive amounts are debits and negative amounts are credits. The caller owns the transaction. */
export async function postJournal(tx: Tx, input: JournalInput): Promise<{ journalId: string; created: boolean }> {
  const postings = orderedPostings(input.postings.filter((posting) => posting.amountMinor !== 0));
  if (postings.some(({ amountMinor }) => !Number.isSafeInteger(amountMinor))) {
    throw new RangeError('postings require safe integer minor units');
  }
  if (postings.reduce((total, { amountMinor }) => total + BigInt(amountMinor), 0n) !== 0n) {
    throw new Error('journal postings must balance');
  }

  const header: JournalIdentity = {
    kind: input.kind, sellerOrderId: input.sellerOrderId?.toLowerCase() ?? null, currency: input.currency,
    memo: input.memo ?? null, providerRef: input.providerRef ?? null,
  };
  const insert = await tx.query<{ id: string }>(
    `INSERT INTO journals (economic_event_key, kind, seller_order_id, currency, memo, provider_ref, posting_count, posted_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (economic_event_key) DO NOTHING RETURNING id`,
    [input.economicEventKey, header.kind, header.sellerOrderId, header.currency, header.memo, header.providerRef, postings.length, input.now],
  );
  if (insert.rows[0]) {
    const journalId = insert.rows[0].id;
    await tx.query(
      `INSERT INTO postings (journal_id, account, owner_id, amount_minor, currency)
       SELECT $1, line.account, line.owner_id, line.amount, $2
       FROM unnest($3::text[], $4::uuid[], $5::bigint[]) AS line(account, owner_id, amount)`,
      [journalId, header.currency, postings.map((p) => p.account), postings.map((p) => p.ownerId), postings.map((p) => p.amountMinor)],
    );
    return { journalId, created: true };
  }

  // A concurrent INSERT may have committed while the unique index was waiting. Read it in a fresh statement.
  const { rows: [existing] } = await tx.query<JournalIdentity & { id: string }>(
    `SELECT id, kind, seller_order_id AS "sellerOrderId", currency, memo, provider_ref AS "providerRef"
     FROM journals WHERE economic_event_key = $1`, [input.economicEventKey],
  );
  if (!existing) throw new Error('conflicting journal could not be read');

  const { id: journalId, ...existingHeader } = existing;
  const { rows: existingPostings } = await tx.query<Omit<PostingInput, 'amountMinor'> & { amountMinor: string }>(
    `SELECT account, owner_id AS "ownerId", amount_minor::text AS "amountMinor"
     FROM postings WHERE journal_id = $1`, [journalId],
  );
  const prior = orderedPostings(existingPostings.map((p) => ({ ...p, amountMinor: safeMinor(p.amountMinor) })));
  if (digest({ header, postings }) !== digest({ header: existingHeader, postings: prior })) {
    throw err.conflict('ledger_event_conflict');
  }
  return { journalId, created: false };
}

/** Omitting currency is valid only when the scope contains a single currency. */
export async function accountBalance(db: Queryable, account: string, ownerId?: string, currency?: string): Promise<number> {
  const { rows } = await db.query<{ total: string }>(
    `SELECT sum(amount_minor)::text AS total FROM postings
     WHERE account = $1 AND ($2::uuid IS NULL OR owner_id = $2) AND ($3::text IS NULL OR currency = $3)
     GROUP BY currency`,
    [account, ownerId ?? null, currency ?? null],
  );
  if (rows.length > 1) throw new Error('currency is required for a multi-currency account balance');
  return safeMinor(rows[0]?.total ?? '0');
}
