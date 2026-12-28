import { z } from 'zod';
import type { Queryable, Tx } from '../../db/pool';
import { err } from '../../platform/errors';
import { getMakerByPerson, requireOwnMaker } from '../catalog/makers';
import type { Actor } from '../identity/actor';
import { revisionsReady } from '../orders/repo';

export interface Availability { stockItemId: string; onHand: number; held: number; available: number }
interface ReservationItem { stockItemId: string; quantity: number }
interface Reservation extends ReservationItem { status: 'held' | 'committed' | 'released' }
interface StockRow { id: string; makerId: string; onHand: number; held: number }

const MAX_STOCK = 2_147_483_647;
export const MAX_BATCH_ADD_QUANTITY = 500;
const uuid = z.uuid().transform((value) => value.toLowerCase());

function parseId(value: string, error: string): string {
  const parsed = uuid.safeParse(value);
  if (!parsed.success) throw err.invalid(error);
  return parsed.data;
}

function assertQuantity(quantity: number, max = MAX_STOCK): void {
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > max) throw err.invalid('invalid_stock_quantity');
}

function assertReason(reason: string): void {
  if (!reason.trim()) throw err.invalid('stock_reason_required');
}

export function normalizeReservationItems(items: readonly ReservationItem[]): ReservationItem[] {
  if (!items.length) throw err.invalid('invalid_stock_items');
  const quantities = new Map<string, number>();
  for (const item of items) {
    const stockItemId = parseId(item.stockItemId, 'invalid_stock_item');
    assertQuantity(item.quantity);
    const quantity = (quantities.get(stockItemId) ?? 0) + item.quantity;
    assertQuantity(quantity);
    quantities.set(stockItemId, quantity);
  }
  return [...quantities.keys()].sort().map((stockItemId) => ({ stockItemId, quantity: quantities.get(stockItemId)! }));
}

const AVAILABILITY = `id AS "stockItemId", on_hand AS "onHand", held, on_hand - held AS available`;

export async function getAvailability(db: Queryable, listingId: string): Promise<Availability> {
  const { rows } = await db.query<Availability>(`SELECT ${AVAILABILITY} FROM stock_items WHERE listing_id = $1`, [listingId]);
  return rows[0] ?? { stockItemId: '', onHand: 0, held: 0, available: 0 };
}

export async function getStockForMaker(tx: Tx, actor: Actor, listingId: string) {
  const maker = await requireOwnMaker(tx, actor);
  const { rows } = await tx.query(
    `SELECT COALESCE(s.id::text, '') AS "stockItemId", COALESCE(s.on_hand, 0) AS "onHand",
       COALESCE(s.held, 0) AS held, COALESCE(s.on_hand - s.held, 0) AS available,
       (SELECT COALESCE(json_agg(json_build_object('kind', movement.kind, 'quantity', movement.quantity,
          'reason', movement.reason, 'sellerOrderId', movement.seller_order_id, 'at', movement.at)
          ORDER BY movement.at, movement.id), '[]'::json)
        FROM stock_movements movement WHERE movement.stock_item_id = s.id) AS movements
     FROM listings l LEFT JOIN stock_items s ON s.listing_id = l.id AND s.maker_id = l.maker_id
     WHERE l.id = $1 AND l.maker_id = $2`,
    [listingId, maker.id],
  );
  if (!rows[0]) throw err.notFound('listing_not_found');
  return rows[0];
}

export async function addStock(tx: Tx, actor: Actor, input: {
  listingId: string; quantity: number; reason: string; now: Date;
}): Promise<Availability> {
  assertQuantity(input.quantity, MAX_BATCH_ADD_QUANTITY);
  assertReason(input.reason);
  const maker = await requireOwnMaker(tx, actor, 'share');
  const ownsListing = await tx.query(
    'SELECT id FROM listings WHERE id = $1 AND maker_id = $2 FOR SHARE', [input.listingId, maker.id],
  );
  if (!ownsListing.rowCount) throw err.notFound('listing_not_found');

  const { rows } = await tx.query<Availability>(
    `INSERT INTO stock_items (listing_id, maker_id, on_hand, updated_at) VALUES ($1, $2, $3, $4)
     ON CONFLICT (listing_id) DO UPDATE SET
       on_hand = stock_items.on_hand + EXCLUDED.on_hand,
       updated_at = GREATEST(stock_items.updated_at, EXCLUDED.updated_at)
     WHERE stock_items.maker_id = EXCLUDED.maker_id AND stock_items.on_hand <= $5 - EXCLUDED.on_hand
     RETURNING ${AVAILABILITY}`,
    [input.listingId, maker.id, input.quantity, input.now, MAX_STOCK],
  );
  if (!rows[0]) throw err.conflict('stock_capacity_exceeded');
  await tx.query(
    `INSERT INTO stock_movements (stock_item_id, kind, quantity, reason, actor_id, at)
     VALUES ($1, 'batch_add', $2, $3, $4, $5)`,
    [rows[0].stockItemId, input.quantity, input.reason, actor.personId, input.now],
  );
  return rows[0];
}

/** All reservation commands lock the order identity, then existing reservation rows, then stock rows. */
async function lockOrderReservations(tx: Tx, sellerOrderId: string): Promise<Reservation[]> {
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`inventory:order:${sellerOrderId}`]);
  const { rows } = await tx.query<Reservation>(
    `SELECT stock_item_id AS "stockItemId", quantity, status
     FROM reservations WHERE seller_order_id = $1 ORDER BY stock_item_id FOR UPDATE`,
    [sellerOrderId],
  );
  return rows;
}

async function lockStockItems(tx: Tx, stockIds: string[]): Promise<Map<string, StockRow>> {
  const { rows } = await tx.query<StockRow>(
    `SELECT id, maker_id AS "makerId", on_hand AS "onHand", held
     FROM stock_items WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
    [stockIds],
  );
  return new Map(rows.map((row) => [row.id, row]));
}

async function changeStock(tx: Tx, stockItemId: string, onHandDelta: number, heldDelta: number, now: Date): Promise<void> {
  await tx.query(
    `UPDATE stock_items SET on_hand = on_hand + $2, held = held + $3, updated_at = GREATEST(updated_at, $4)
     WHERE id = $1`,
    [stockItemId, onHandDelta, heldDelta, now],
  );
}

export async function reserveStock(tx: Tx, input: {
  sellerOrderId: string; items: readonly ReservationItem[]; now: Date;
}): Promise<void> {
  const items = normalizeReservationItems(input.items);
  const sellerOrderId = parseId(input.sellerOrderId, 'invalid_seller_order');
  const prior = await lockOrderReservations(tx, sellerOrderId);
  if (prior.length) {
    if (prior.length !== items.length || prior.some((item, i) =>
      item.stockItemId !== items[i].stockItemId || item.quantity !== items[i].quantity)) {
      throw err.conflict('reservation_items_changed');
    }
    if (prior.some((item) => item.status !== 'held')) throw err.conflict('reservation_already_resolved');
    return;
  }

  const stock = await lockStockItems(tx, items.map((item) => item.stockItemId));
  // Checkout may catch a shortage and commit a rejection, so check every item before any mutation.
  for (const { stockItemId, quantity } of items) {
    const row = stock.get(stockItemId);
    const available = row ? row.onHand - row.held : 0;
    if (available < quantity) throw err.conflict('insufficient_stock', { stockItemId, available });
  }
  for (const { stockItemId, quantity } of items) {
    await changeStock(tx, stockItemId, 0, quantity, input.now);
    await tx.query(
      `INSERT INTO reservations (stock_item_id, seller_order_id, quantity, status, created_at)
       VALUES ($1, $2, $3, 'held', $4)`,
      [stockItemId, sellerOrderId, quantity, input.now],
    );
  }
}

export async function commitReservations(tx: Tx, input: {
  sellerOrderId: string; now: Date;
}): Promise<'committed' | 'already_committed' | 'not_held'> {
  const sellerOrderId = parseId(input.sellerOrderId, 'invalid_seller_order');
  const rows = await lockOrderReservations(tx, sellerOrderId);
  if (!rows.length) return 'not_held';
  if (rows.every((row) => row.status === 'committed')) return 'already_committed';
  if (rows.some((row) => row.status !== 'held')) return 'not_held';

  await lockStockItems(tx, rows.map((row) => row.stockItemId));
  for (const { stockItemId, quantity } of rows) {
    await changeStock(tx, stockItemId, -quantity, -quantity, input.now);
    await tx.query(
      `INSERT INTO stock_movements (stock_item_id, kind, quantity, reason, seller_order_id, at)
       VALUES ($1, 'sale_commit', $2, 'verified payment', $3, $4)`,
      [stockItemId, quantity, sellerOrderId, input.now],
    );
  }
  await tx.query(
    "UPDATE reservations SET status = 'committed', resolved_at = $2 WHERE seller_order_id = $1", [sellerOrderId, input.now],
  );
  return 'committed';
}

export async function releaseReservations(tx: Tx, input: {
  sellerOrderId: string; reason: string; now: Date;
}): Promise<number> {
  assertReason(input.reason);
  const sellerOrderId = parseId(input.sellerOrderId, 'invalid_seller_order');
  const held = (await lockOrderReservations(tx, sellerOrderId)).filter((row) => row.status === 'held');
  if (!held.length) return 0;

  await lockStockItems(tx, held.map((row) => row.stockItemId));
  let released = 0;
  for (const { stockItemId, quantity } of held) {
    await changeStock(tx, stockItemId, 0, -quantity, input.now);
    released += quantity;
  }
  await tx.query(
    `UPDATE reservations SET status = 'released', resolved_at = $2, release_reason = $3
     WHERE seller_order_id = $1 AND status = 'held'`,
    [sellerOrderId, input.now, input.reason],
  );
  return released;
}

/** A paid change sells its extra food, which was held for it. The caller has locked the items. */
export async function sellRevisionStock(tx: Tx, input: { revisionId: string; sellerOrderId: string; items: readonly { stockItemId: string; units: number }[]; now: Date }) {
  for (const { stockItemId, units } of input.items) {
    await changeStock(tx, stockItemId, -units, -units, input.now);
    await moveRevisionStock(tx, 'revision_sale_commit', { ...input, stockItemId, quantity: units, reason: 'paid order change' });
  }
}
/**
 * The one place that decides what happens to ready food an agreed change leaves out: it goes back on sale at once (P03-08, a founder
 * decision to confirm). To let the maker decide instead, remove `changeStock` here and record what the maker says.
 */
export async function returnRevisionStock(tx: Tx, input: { revisionId: string; sellerOrderId: string; items: readonly ReservationItem[]; now: Date }) {
  for (const item of input.items) {
    await changeStock(tx, item.stockItemId, item.quantity, 0, input.now);
    await moveRevisionStock(tx, 'revision_return_to_stock', { ...input, ...item, reason: 'less food in an agreed order change' });
  }
}
const moveRevisionStock = (tx: Tx, kind: string, move: ReservationItem & { reason: string; sellerOrderId: string; revisionId: string; now: Date }) => tx.query(
  `INSERT INTO stock_movements (stock_item_id, kind, quantity, reason, seller_order_id, at, revision_id) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
  [move.stockItemId, kind, move.quantity, move.reason, move.sellerOrderId, move.now, move.revisionId]);

/**
 * What the maker still has of an order: what was bought, plus what changes added, less what they gave back. An item that only a change sold
 * names the last change that sold it, because its disposition belongs to that change.
 */
async function soldOnOrder(tx: Tx, sellerOrderId: string, bought: readonly ReservationItem[]): Promise<(ReservationItem & { revisionId: string | null })[]> {
  const { rows: changed } = await revisionsReady(tx) ? await tx.query<ReservationItem & { revisionId: string | null }>(
    `SELECT m.stock_item_id AS "stockItemId", sum(CASE m.kind WHEN 'revision_sale_commit' THEN m.quantity ELSE -m.quantity END)::int AS quantity,
       (array_agg(m.revision_id ORDER BY r.version DESC) FILTER (WHERE m.kind = 'revision_sale_commit'))[1] AS "revisionId"
     FROM stock_movements m JOIN order_revisions r ON r.id = m.revision_id WHERE m.seller_order_id = $1 GROUP BY 1`, [sellerOrderId]) : { rows: [] };
  const own = bought.map((row) => ({ stockItemId: row.stockItemId, revisionId: null,
    quantity: row.quantity + (changed.find((other) => other.stockItemId === row.stockItemId)?.quantity ?? 0) }));
  return [...own, ...changed.filter((row) => !bought.some((other) => other.stockItemId === row.stockItemId))];
}

export async function recordDisposition(tx: Tx, input: {
  sellerOrderId: string; disposition: 'return_to_stock' | 'waste'; actorId: string; reason: string; now: Date;
}): Promise<number> {
  assertReason(input.reason);
  const sellerOrderId = parseId(input.sellerOrderId, 'invalid_seller_order');
  const committed = (await lockOrderReservations(tx, sellerOrderId)).filter((row) => row.status === 'committed');
  if (!committed.length) return 0;

  const actorId = parseId(input.actorId, 'invalid_stock_actor');
  const maker = await getMakerByPerson(tx, actorId);
  const sold = await soldOnOrder(tx, sellerOrderId, committed);
  const stock = await lockStockItems(tx, sold.map((row) => row.stockItemId));
  if (!maker || sold.some((row) => stock.get(row.stockItemId)?.makerId !== maker.id)) {
    throw err.notFound('stock_reservation_not_found');
  }

  const { rows } = await tx.query<{ stockItemId: string }>(
    `SELECT stock_item_id AS "stockItemId" FROM stock_movements
     WHERE seller_order_id = $1 AND kind IN ('return_to_stock', 'waste')`,
    [sellerOrderId],
  );
  const resolved = new Set(rows.map((row) => row.stockItemId));
  const outstanding = sold.filter((row) => row.quantity > 0 && !resolved.has(row.stockItemId));
  const returning = input.disposition === 'return_to_stock';
  if (returning && outstanding.some((row) => stock.get(row.stockItemId)!.onHand > MAX_STOCK - row.quantity)) {
    throw err.conflict('stock_capacity_exceeded');
  }

  let recorded = 0;
  for (const { stockItemId, quantity, revisionId } of outstanding) {
    const inserted = revisionId ? await tx.query(
      `INSERT INTO stock_movements (stock_item_id, kind, quantity, reason, seller_order_id, actor_id, at, revision_id)
       VALUES ($1, 'revision_' || $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (revision_id, stock_item_id) WHERE kind IN ('revision_return_to_stock', 'revision_waste') DO NOTHING`,
      [stockItemId, input.disposition, quantity, input.reason, sellerOrderId, actorId, input.now, revisionId],
    ) : await tx.query(
      `INSERT INTO stock_movements (stock_item_id, kind, quantity, reason, seller_order_id, actor_id, at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (seller_order_id, stock_item_id) WHERE kind IN ('return_to_stock', 'waste') DO NOTHING`,
      [stockItemId, input.disposition, quantity, input.reason, sellerOrderId, actorId, input.now],
    );
    if (!inserted.rowCount) continue;
    if (returning) await changeStock(tx, stockItemId, quantity, 0, input.now);
    recorded += 1;
  }
  return recorded;
}
