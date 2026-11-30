import type { Queryable, Tx } from '../../db/pool';
import { recordAudit } from '../../platform/audit';
import type { Clock } from '../../platform/clock';
import { err } from '../../platform/errors';
import { appendOutbox } from '../../platform/outbox';
import { lockActorAuthority, requireAnyRole, type Actor } from '../identity/actor';

export interface Market {
  id: string; code: string; name: string; country: string; region: string; currency: string; currencyExponent: number;
  timezone: string; distanceUnit: 'mi' | 'km'; languages: string[]; state: 'interest' | 'preparing' | 'active' | 'paused';
  browsingEnabled: boolean; checkoutEnabled: boolean; postalCodes: string[]; version: number;
}

const COLUMNS = `id, code, name, country, region, currency, currency_exponent AS "currencyExponent", timezone,
  distance_unit AS "distanceUnit", languages, state, browsing_enabled AS "browsingEnabled",
  checkout_enabled AS "checkoutEnabled", postal_codes AS "postalCodes", version`;

export async function getMarket(db: Queryable, id: string, opts: { lock?: boolean } = {}): Promise<Market> {
  const r = await db.query<Market>(`SELECT ${COLUMNS} FROM markets WHERE id = $1 ${opts.lock ? 'FOR UPDATE' : ''}`, [id]);
  if (!r.rowCount) throw err.notFound('market_not_found');
  return r.rows[0];
}

export function assertCheckoutOpen(market: Market): void {
  if (market.state !== 'active' || !market.checkoutEnabled) throw err.conflict('market_paused', { marketId: market.id });
}

/** Pause stops NEW checkouts only. Existing orders, recovery, support and reconciliation continue (p.3, arch §1). */
export async function setMarketCheckout(tx: Tx, actor: Actor, input: {
  marketId: string; open: boolean; reason: string; now: Date; clock?: Clock;
}): Promise<Market> {
  requireAnyRole(actor, ['OWN', 'OPS'], input.marketId);
  const before = await getMarket(tx, input.marketId, { lock: true });
  const effective = await lockActorAuthority(tx, actor.personId, () => input.clock?.now() ?? input.now);
  requireAnyRole(effective.actor, ['OWN', 'OPS'], input.marketId);
  if (before.state !== 'active' && before.state !== 'paused') {
    throw err.conflict('market_not_activated', { state: before.state });
  }
  const nextState = input.open ? 'active' : 'paused';
  if (before.state === nextState && before.checkoutEnabled === input.open) return before;
  await tx.query(`UPDATE markets SET state = $2, checkout_enabled = $3, version = version + 1 WHERE id = $1`, [input.marketId, nextState, input.open]);
  const after = await getMarket(tx, input.marketId);
  await recordAudit(tx, {
    actorId: actor.personId, action: input.open ? 'market.resumed' : 'market.paused', subjectType: 'market', subjectId: input.marketId,
    marketId: input.marketId, before: { state: before.state, checkoutEnabled: before.checkoutEnabled }, after: { state: after.state, checkoutEnabled: after.checkoutEnabled },
    reason: input.reason, at: effective.now,
  });
  await appendOutbox(tx, {
    eventType: 'market.checkout_changed', aggregateType: 'market', aggregateId: input.marketId, aggregateVersion: after.version,
    marketId: input.marketId, payload: { checkoutEnabled: after.checkoutEnabled, state: after.state }, occurredAt: effective.now,
  });
  return after;
}
