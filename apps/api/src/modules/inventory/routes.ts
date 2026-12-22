import { z } from 'zod';
import { command, ok, publicQuery, query } from '../../http/command';
import type { RouteModule } from '../../routes';
import { discover, getListingSlots, getPublicListing } from './discovery';
import { err } from '../../platform/errors';
import { requireOwnMaker } from '../catalog/makers';
import { getCalendar, saveCalendar } from './slots';
import { addStock, getStockForMaker, MAX_BATCH_ADD_QUANTITY } from './stock';

const uuid = z.uuid().transform((value) => value.toLowerCase());
/** Digits only. A field left blank is no filter, not a price of zero. */
const priceMinor = z.string().trim().regex(/^\d*$/).transform(v => v === '' ? undefined : Number(v))
  .pipe(z.number().max(1_000_000).optional()).optional();
/** PostgreSQL cannot hold a NUL, and text with half a character in it is refused too. */
const searchText = z.string().trim().regex(/^[^\u0000\ud800-\udfff]*$/u);
const discoveryQuery = z.strictObject({
  marketId: uuid, q: searchText.max(120).optional(),
  region: searchText.min(2).max(40).optional(), postalCode: z.string().regex(/^\d{5}$/).optional(),
  method: z.enum(['pickup', 'delivery']).optional(), quantity: z.coerce.number().int().min(1).max(999).optional(),
  date: z.iso.date().optional(), time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
  utcOffset: z.string().regex(/^(Z|[+-](0\d|1[0-8]):[0-5]\d)$/).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(), offset: z.coerce.number().int().min(0).max(2_147_483_647).optional(),
  area: searchText.min(1).max(80).optional(), minPriceMinor: priceMinor, maxPriceMinor: priceMinor,
  alternatives: z.literal('true').transform(() => true as const).optional(),
}).refine(q => (q.minPriceMinor ?? 0) <= (q.maxPriceMinor ?? Infinity)).refine(q => (!q.time || q.date) && (!q.utcOffset || q.time) && (!q.postalCode || q.method === 'delivery'));
const batch = z.strictObject({
  quantity: z.number().int().min(1).max(MAX_BATCH_ADD_QUANTITY),
  reason: z.string().trim().min(1).max(200),
});

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d(Z|[+-](0\d|1[0-8]):[0-5]\d)?$/);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const hours = z.strictObject({ start: hhmm, end: hhmm, limitUnits: z.number().int().min(0).max(1000) });
const windows = z.array(hours).max(12);
const weekly = z.strictObject({
  mon: windows.optional(), tue: windows.optional(), wed: windows.optional(), thu: windows.optional(),
  fri: windows.optional(), sat: windows.optional(), sun: windows.optional(),
});
const calendarBody = z.strictObject({
  expectedVersion: z.number().int().min(0), zone: z.string().trim().min(1).max(64).optional(), weeklyHours: weekly.optional(),
  dateOverrides: z.array(z.strictObject({ date: day, windows })).max(400).optional(), blackouts: z.array(day).max(400).optional(),
  leadMinutes: z.number().int().min(0).max(525_600).optional(),
  cutoffRule: z.union([z.strictObject({}), z.strictObject({ daysBefore: z.number().int().min(0).max(60), localTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/) })]).optional(),
});
const slotQuery = z.strictObject({
  date: day, time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(), offset: z.string().regex(/^(Z|[+-]\d{2}:\d{2})$/).optional(),
  option: z.string().max(40).optional(), method: z.enum(['pickup', 'delivery']).optional(),
});

export const inventoryRoutes: RouteModule = (app, deps) => {
  app.get('/v1/discovery', { onRequest: async (_, reply) => { reply.header('cache-control', 'no-store'); } },
    publicQuery(deps, async ({ tx, now }, input) => {
      const filters = discoveryQuery.parse(input.query);
      await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
      return discover(tx, filters, now);
    }));

  app.get('/v1/listings/:listingId', publicQuery(deps,
    async ({ tx }, { params }) => getPublicListing(tx, uuid.parse(params.listingId))));

  app.post('/v1/listings/:listingId/stock', command(deps, 'stock.add', batch,
    async ({ tx, actor, now }, { params, body }) => ok(await addStock(tx, actor, {
      listingId: uuid.parse(params.listingId), ...body, now,
    }))));

  app.get('/v1/listings/:listingId/stock', query(deps,
    async ({ tx, actor }, { params }) => getStockForMaker(tx, actor, uuid.parse(params.listingId))));

  app.get('/v1/listings/:listingId/slots', publicQuery(deps, async ({ tx, now }, { params, query: q }) =>
    getListingSlots(tx, uuid.parse(params.listingId), slotQuery.parse(q), now)));

  app.put('/v1/maker/calendar', command(deps, 'maker.calendar.save', calendarBody,
    async ({ tx, actor, now }, { body }) => ok(await saveCalendar(tx, actor, body, now))));

  app.get('/v1/maker/calendar', query(deps, async ({ tx, actor }) => {
    const calendar = await getCalendar(tx, (await requireOwnMaker(tx, actor)).id);
    if (!calendar) throw err.notFound('calendar_not_found');
    const { id: _id, marketId: _marketId, ...visible } = calendar;
    return visible;
  }));
};
