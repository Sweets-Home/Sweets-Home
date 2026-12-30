import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Queryable, Tx } from '../../db/pool';
import { recordAudit } from '../../platform/audit';
import { digest } from '../../platform/idempotency';
import type { MakerRow } from '../catalog/makers';
import { uuid } from '../orders/validation';
import { appliedChanges, evidenceIds, type EvidenceIds } from '../reconciliation/money-trail';
import { makerWeek, saleTrace } from './tiers/trace';
import { err } from '../../platform/errors';
import type { OrderStatus } from '../orders/repo';
import { ACCOUNTS, safeMinor } from './journals';

const earningReasons = { pending: 'awaiting_handoff', earned: 'verified_handoff', reversed: 'order_reversed' } as const;

interface StatementLine {
  sellerOrderId: string;
  createdAt: string;
  orderStatus: OrderStatus;
  currency: string;
  productNetMinor: number;
  commissionMinor: number;
  deliveryMinor: number;
  makerPayableMinor: number;
  payableStatus: keyof typeof earningReasons;
  payableMinor: number;
  eligibleAt: string | null;
  providerRef: string | null;
  /** After the agreed price changes that are settled and posted. The figures above stay the original ones. */
  revised: Pick<StatementLine, 'productNetMinor' | 'commissionMinor' | 'deliveryMinor' | 'makerPayableMinor'> | null;
}

interface Adjustment {
  sellerOrderId: string | null;
  amountMinor: number;
  reason: string;
  createdAt: string;
}

interface StatementSnapshot {
  currency: string;
  lines: StatementLine[];
  adjustments: Adjustment[];
  liability: string | null;
}

/** Read all statement components at one database snapshot, in the maker's configured market currency. */
export async function getMakerStatement(db: Queryable, makerId: string) {
  const { rows: [snapshot] } = await db.query<StatementSnapshot>(
    `WITH maker_scope AS (
       SELECT k.id, m.currency FROM makers k JOIN markets m ON m.id = k.market_id WHERE k.id = $1
     ), order_lines AS (
       SELECT o.id AS "sellerOrderId", o.created_at AS "createdAt", o.status AS "orderStatus", o.currency,
         o.net_product_minor AS "productNetMinor", o.commission_minor AS "commissionMinor", o.delivery_minor AS "deliveryMinor",
         o.maker_payable_minor AS "makerPayableMinor", p.status AS "payableStatus",
         CASE WHEN p.status = 'reversed' THEN 0 ELSE p.amount_minor END AS "payableMinor",
         CASE WHEN p.status = 'earned' THEN p.eligible_at END AS "eligibleAt",
         (SELECT j.provider_ref FROM journals j WHERE j.seller_order_id = o.id AND j.kind = 'capture' AND j.currency = o.currency
          ORDER BY j.posted_at, j.id LIMIT 1) AS "providerRef",
         (SELECT jsonb_build_object('productNetMinor', o.net_product_minor + sum(x.product), 'commissionMinor', o.commission_minor + sum(x.commission),
            'deliveryMinor', o.delivery_minor + sum(x.delivery), 'makerPayableMinor', o.maker_payable_minor + sum(x.maker))
          FROM ${appliedChanges} x WHERE x.order_id = o.id HAVING count(*) > 0) AS revised
       FROM maker_scope s JOIN payables p ON p.maker_id = s.id AND p.currency = s.currency
       JOIN seller_orders o ON o.id = p.seller_order_id AND o.maker_id = s.id AND o.currency = s.currency
     ), adjustments AS (
       SELECT a.id, a.seller_order_id AS "sellerOrderId", a.amount_minor AS "amountMinor", a.reason, a.created_at AS "createdAt"
       FROM maker_scope s JOIN maker_adjustments a ON a.maker_id = s.id AND a.currency = s.currency
     )
     SELECT s.currency,
       (SELECT COALESCE(jsonb_agg(l ORDER BY l."createdAt" DESC, l."sellerOrderId"), '[]'::jsonb) FROM order_lines l) AS lines,
       (SELECT COALESCE(jsonb_agg(to_jsonb(a) - 'id' ORDER BY a."createdAt", a.id), '[]'::jsonb) FROM adjustments a) AS adjustments,
       (SELECT sum(amount_minor)::text FROM postings WHERE owner_id = s.id AND currency = s.currency AND account = $2) AS liability
     FROM maker_scope s`,
    [makerId, ACCOUNTS.makerPayable],
  );
  if (!snapshot) throw err.notFound('maker_not_found');

  const { currency, lines, adjustments, liability } = snapshot;
  let pending = 0n;
  let earned = 0n;
  for (const line of lines) {
    if (line.payableStatus === 'pending') pending += BigInt(line.payableMinor);
    if (line.payableStatus === 'earned') earned += BigInt(line.payableMinor);
  }

  return {
    currency,
    lines: lines.map(({ revised, ...line }) => ({
      ...line, ...(revised ? { revised } : {}), earningReason: earningReasons[line.payableStatus],
      createdAt: new Date(line.createdAt).toISOString(),
      eligibleAt: line.eligibleAt === null ? null : new Date(line.eligibleAt).toISOString(),
    })),
    adjustments: adjustments.map((adjustment) => ({ ...adjustment, createdAt: new Date(adjustment.createdAt).toISOString() })),
    totals: {
      pendingMinor: safeMinor(pending),
      earnedMinor: safeMinor(earned),
      adjustmentsMinor: safeMinor(adjustments.reduce((total, adjustment) => total + BigInt(adjustment.amountMinor), 0n)),
      ledgerOwedToMakerMinor: safeMinor(-BigInt(liability ?? 0)),
    },
  };
}

export const statementQuery = z.strictObject({
  week: z.iso.date().refine(day => new Date(day + 'T00:00Z').getUTCDay() === 1),
  version: z.string().regex(/^[1-9]\d{0,8}$/).transform(Number).optional(),
  limit: z.string().regex(/^[1-9]\d?$/).transform(Number).pipe(z.int().max(50)).optional(),
  cursor: uuid.optional(),
});
type Filter = z.infer<typeof statementQuery>;
interface Page {
  summary: Awaited<ReturnType<typeof makerWeek>>['summary'];
  ids: EvidenceIds[]; limit: number; requested: number | null; nextCursor: string | null;
}

// Freeze only public week terms and IDs of immutable records. No prices,
// provider details, customer identities or approval payloads live in cursors.
// Each anchor is bounded to one page. Reuse identical anchors across readers
// of the same account, including after a process restart.
async function anchor(tx: Tx, maker: MakerRow, page: Page, now: Date): Promise<string> {
  const hash = digest(JSON.parse(JSON.stringify(page)));
  const { rows: [existing] } = await tx.query<{ id: string }>(`
    SELECT subject_id AS id FROM audit_events WHERE action='economics.page' AND subject_type='economics_cursor'
      AND market_id=$1 AND actor_id=$2 AND after->>'hash'=$3 AND after->>'makerId'=$4 LIMIT 1`,
  [maker.marketId, maker.personId, hash, maker.id]);
  if (existing) return existing.id;
  const id = randomUUID();
  await recordAudit(tx, { actorId: maker.personId, marketId: maker.marketId, action: 'economics.page',
    subjectType: 'economics_cursor', subjectId: id, after: { makerId: maker.id, hash, page }, at: now });
  return id;
}

async function pageFor(tx: Tx, maker: MakerRow, input: Filter, clock: () => Date): Promise<Page> {
  if (input.cursor) {
    const { rows: [row] } = await tx.query<{ page: Page }>(`
      SELECT after->'page' AS page FROM audit_events WHERE subject_id=$1 AND subject_type='economics_cursor'
        AND action='economics.page' AND actor_id=$2 AND market_id=$3 AND after->>'makerId'=$4`,
    [input.cursor, maker.personId, maker.marketId, maker.id]);
    if (!row || row.page.summary.week !== input.week || row.page.summary.makerId !== maker.id ||
        (input.limit !== undefined && input.limit !== row.page.limit) || row.page.requested !== (input.version ?? null)) {
      throw err.notFound('economics_cursor_not_found');
    }
    return row.page;
  }
  const limit = input.limit ?? 20;
  const { summary, orderIds } = await makerWeek(tx, { makerId: maker.id, localStart: input.week }, input.version, clock);
  const ids = await evidenceIds(tx, maker.id, orderIds, summary.weekId);
  if (ids.length !== orderIds.length) throw err.conflict('incomplete_week');
  const common = { summary, limit, requested: input.version ?? null };
  let nextCursor: string | null = null;
  for (let i = Math.floor((ids.length - 1) / limit) * limit; i > 0; i -= limit) {
    nextCursor = await anchor(tx, maker, { ...common, ids: ids.slice(i, i + limit), nextCursor }, clock());
  }
  return { ...common, ids: ids.slice(0, limit), nextCursor };
}

export async function economicsStatement(tx: Tx, maker: MakerRow, input: Filter, account: string, clock: () => Date) {
  const { summary, ids, nextCursor } = await pageFor(tx, maker, input, clock);
  const orders = [];
  const adjustments = [];
  for (const id of ids) {
    const result = await saleTrace(tx, id, maker.id, account);
    orders.push(result.maker);
    adjustments.push(...result.adjustments);
  }
  return { ...summary, orders, adjustments, nextCursor };
}

export { makerSubscriptionStatement } from './subscription-statement';
