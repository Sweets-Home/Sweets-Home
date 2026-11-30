import type { Queryable } from '../../db/pool';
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
          ORDER BY j.posted_at, j.id LIMIT 1) AS "providerRef"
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
    lines: lines.map((line) => ({
      ...line, earningReason: earningReasons[line.payableStatus],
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
