import { z } from 'zod';
import { command, ok, publicQuery, requirePerson } from '../../http/command';
import { withTx } from '../../db/pool';
import { err } from '../../platform/errors';
import { recordAudit } from '../../platform/audit';
import type { RouteModule } from '../../routes';
import { getMarket } from '../markets/markets';
import { requireOwnMaker } from '../catalog/makers';
import { loadActor } from '../identity/actor';
import { evaluateCoverage, type CoverageDeps } from './coverage';

export const DeliveryAddress = z.strictObject({
  line1: z.string().trim().min(3).max(120), line2: z.string().trim().max(120).optional(),
  city: z.string().trim().min(1).max(80), region: z.string().trim().min(2).max(40), postalCode: z.string().regex(/^\d{5}$/),
});
export const Fulfillment = z.discriminatedUnion('method', [
  z.strictObject({ method: z.literal('pickup') }),
  z.strictObject({ method: z.literal('delivery'), address: DeliveryAddress }),
]);
export type FulfillmentInput = z.infer<typeof Fulfillment>;
export interface DeliveryPolicy { enabled: boolean; listingIds: string[]; postalCodes: string[]; feeMinor: number; etaMinutes: number; revision: number }
export function validateDelivery(policy: DeliveryPolicy | undefined, address: z.infer<typeof DeliveryAddress>) {
  if (!policy?.enabled || !policy.postalCodes.includes(address.postalCode)) throw err.conflict('delivery_unavailable');
  return { address: DeliveryAddress.parse(address), feeMinor: policy.feeMinor, etaMinutes: policy.etaMinutes, revision: policy.revision };
}
export const DELIVERY_SELECT = 'SELECT enabled,listing_ids AS "listingIds",postal_codes AS "postalCodes",fee_minor AS "feeMinor",eta_minutes AS "etaMinutes",revision FROM maker_delivery_settings WHERE maker_id=$1';
const settings = z.strictObject({ enabled: z.boolean(), listingIds: z.array(z.uuid()).max(100), postalCodes: z.array(z.string().regex(/^\d{5}$/)).max(100), feeMinor: z.number().int().min(0).max(100000), etaMinutes: z.number().int().min(1).max(1440) });
const optionsRequest = z.strictObject({
  makerId: z.uuid(), listingId: z.uuid(), address: DeliveryAddress,
  /** The market the client believes it is in; refused if it is not the maker's. */
  marketId: z.uuid().optional(),
  /** The zone version the client last saw; a different current one is refused so the client re-reads. */
  zoneVersion: z.number().int().min(1).nullable().optional(), // delivery_zones.revision last seen; null = no current zone
  settingsVersion: z.number().int().min(0).optional(), // maker_delivery_settings.revision last seen
});
export const fulfillmentRoutes: RouteModule = (app, deps) => {
  /** Which methods this maker offers this listing at this address (P03-09). A read: stores nothing and never returns the private dispatch point. */
  app.post('/v1/fulfillment/options', async (req, reply) => {
    const personId = requirePerson(req);
    const body = optionsRequest.parse(req.body ?? {});
    const result = await withTx(deps.pool, async (tx) => {
      await loadActor(tx, personId, deps.clock.now());
      return evaluateCoverage(tx, deps as CoverageDeps, body);
    });
    return reply.header('cache-control', 'no-store').send(result);
  });
  app.get('/v1/makers/:makerId/fulfillment', publicQuery(deps, async ({ tx }, { params }) => {
    const makerId = z.uuid().parse(params.makerId);
    const { rows: [maker] } = await tx.query('SELECT id,locality FROM makers WHERE id=$1 AND status=\'active\'', [makerId]);
    if (!maker) throw err.notFound('maker_not_found');
    const { rows: [delivery] } = await tx.query<DeliveryPolicy>(DELIVERY_SELECT, [makerId]);
    return { makerId, pickupLocality: maker.locality, delivery: delivery?.enabled ? delivery : null };
  }));
  app.put('/v1/maker/fulfillment', command(deps, 'maker.fulfillment', settings, async ({ tx, actor, now }, { body }) => {
    const maker = await requireOwnMaker(tx, actor, 'update');
    const before = (await tx.query(DELIVERY_SELECT, [maker.id])).rows[0] ?? null;
    const market = await getMarket(tx, maker.marketId);
    if (body.postalCodes.some(code => !market.postalCodes.includes(code)) || (body.enabled && (!body.postalCodes.length || !body.listingIds.length))) throw err.invalid('delivery_coverage_invalid');
    const { rows } = await tx.query<{ id: string }>('SELECT id FROM listings WHERE maker_id=$1 AND id=ANY($2::uuid[])', [maker.id, body.listingIds]);
    if (rows.length !== new Set(body.listingIds).size) throw err.invalid('listing_not_owned');
    await tx.query(`INSERT INTO maker_delivery_settings(maker_id,enabled,postal_codes,fee_minor,eta_minutes,listing_ids) VALUES($1,$2,$3,$4,$5,$6)
      ON CONFLICT(maker_id) DO UPDATE SET enabled=$2,postal_codes=$3,fee_minor=$4,eta_minutes=$5,listing_ids=$6,revision=maker_delivery_settings.revision+1`,
    [maker.id, body.enabled, [...new Set(body.postalCodes)], body.feeMinor, body.etaMinutes, [...new Set(body.listingIds)]]);
    const after = (await tx.query(DELIVERY_SELECT, [maker.id])).rows[0];
    await recordAudit(tx, { actorId: actor.personId, action: 'maker.fulfillment_updated', subjectType: 'maker', subjectId: maker.id, marketId: maker.marketId, before, after, at: now });
    return ok({ makerId: maker.id, ...after });
  }));
};
