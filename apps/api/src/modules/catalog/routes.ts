import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { command, created, executeCommand, ok, publicQuery, query, requirePerson } from '../../http/command';
import { err } from '../../platform/errors';
import type { RouteModule } from '../../routes';
import {
  acknowledgeDisclosure, allergenName, allergyPreferences, erasePreferences, getDisclosure, getDisclosureStatus, getOwnPreferences, listOwnShares,
  readShareAsMaker, revokeShare, savePreferences, sealPreferences, shareAllergies,
} from './allergy-sharing';
import { acknowledgeGuidance, getMakerGuidance } from './guidance';
import { getOwnOptions, getPublishedOptions, publicOption, setListingOptions } from './options';
import { createListing, listMakerListings, publishListing, reviseListing } from './listings';
import { canSetSandboxProviderStatus, createMakerDraft, getOwnPrivateDetails, requireOwnMaker, setProviderStatus, updateMakerDraft } from './makers';
import { activateMaker, assessMakerReadiness } from './readiness';
import { approveStoreCopy, getOwnStore, getPublicStore, saveStoreCopy, storeContent } from './storefront';

const uuid = z.uuid().transform((value) => value.toLowerCase());
const shortText = (max: number) => z.string().trim().min(1).max(max);
const emptyBody = z.strictObject({});
const kitchenAddress = z.strictObject({
  line1: shortText(200), city: shortText(100), region: shortText(100), postalCode: shortText(20),
});
const listingBody = z.strictObject({
  title: shortText(120).nullish(), description: shortText(2000).nullish(),
  priceMinor: z.number().int().positive().max(1_000_000).nullish(), portion: shortText(120).nullish(),
  ingredients: z.array(shortText(80)).max(60).optional(), allergensDeclared: z.array(allergenName(40)).max(20).nullish(),
  crossContact: z.array(allergenName(40)).max(20).nullish(), allergenInfoComplete: z.boolean().optional(),
  storage: shortText(300).nullish(),
});

const optionBody = z.strictObject({
  optionKey: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/), label: shortText(80),
  priceMinor: z.number().int().min(0).max(1_000_000), ingredients: z.array(shortText(80)).max(60).default([]),
  allergensDeclared: z.array(allergenName(40)).max(20).nullish(), crossContact: z.array(allergenName(40)).max(20).nullish(),
  allergenInfoComplete: z.boolean(), enabled: z.boolean().default(true),
  methods: z.array(z.enum(['pickup', 'delivery'])).min(1).max(2), orderTypes: z.array(z.enum(['ready', 'preorder', 'custom'])).min(1).max(3),
  workUnits: z.number().int().min(0).max(1000),
});

const locale = z.string().regex(/^[a-z]{2}$/);
const optionKey = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/);
const version = z.number().int().min(0).max(2_147_483_646);
const disclosureQuery = z.strictObject({ option: optionKey.optional() });
const preferencesBody = z.strictObject({ marketId: uuid, expectedVersion: version, consent: z.literal(true), preferences: allergyPreferences });
const shareBody = z.strictObject({
  inquiryId: uuid.optional(), orderId: uuid.optional(), makerId: uuid, preferenceVersion: version,
}).refine((body) => (body.inquiryId === undefined) !== (body.orderId === undefined));
const noStore = { onRequest: async (_: FastifyRequest, reply: FastifyReply) => { reply.header('cache-control', 'no-store'); } };
const READ_ONLY = 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY';

export const catalogRoutes: RouteModule = (app, deps) => {
  const clock = () => deps.clock.now(); // read after the locks are held
  app.post('/v1/makers', command(deps, 'maker.create', z.strictObject({
    marketId: uuid, publicName: shortText(80), locality: shortText(80), kitchenType: shortText(40).nullish(),
  }), async ({ tx, actor, now }, { body }) => {
    const makerId = await createMakerDraft(tx, actor, { ...body, kitchenType: body.kitchenType ?? null, now });
    return created({ makerId });
  }));

  app.get('/v1/makers/me', query(deps, async ({ tx, actor }) => {
    const maker = await requireOwnMaker(tx, actor, 'share');
    return { ...maker, ...(await getOwnPrivateDetails(tx, actor)), readiness: await assessMakerReadiness(tx, maker) };
  }));

  app.put('/v1/makers/me', command(deps, 'maker.update', z.strictObject({
    publicName: shortText(80).optional(), locality: shortText(80).optional(), kitchenType: shortText(40).nullish(),
    pickupInstructions: shortText(500).nullish(), kitchenAddress: kitchenAddress.nullish(),
  }), async ({ tx, actor, now }, { body }) => {
    const maker = await updateMakerDraft(tx, actor, body, now);
    return ok({ makerId: maker.id, readiness: await assessMakerReadiness(tx, maker) });
  }));

  app.get('/v1/makers/me/guidance', query(deps, async ({ tx, actor }) =>
    getMakerGuidance(tx, await requireOwnMaker(tx, actor, 'share'))));

  app.post('/v1/makers/me/acknowledgments', command(deps, 'guidance.acknowledge', z.strictObject({
    guideEntryIds: z.array(uuid).min(1), agreementVersionId: uuid,
    guidanceDigest: z.string().regex(/^[0-9a-f]{64}$/), accepted: z.literal(true),
  }), async ({ tx, actor, now }, { body }) => {
    const acknowledgmentId = await acknowledgeGuidance(tx, actor, { ...body, now });
    return created({ acknowledgmentId });
  }));

  if (canSetSandboxProviderStatus(deps.config)) {
    app.post('/v1/dev/makers/me/provider-status', command(deps, 'maker.dev_provider_status', z.strictObject({
      status: z.enum(['not_started', 'pending', 'enabled']),
    }), async ({ tx, actor, now }, { body }) => {
      await setProviderStatus(tx, actor, deps.config, { status: body.status, now });
      return ok({ providerStatus: body.status });
    }));
  }

  app.post('/v1/makers/me/activate', command(deps, 'maker.activate', emptyBody,
    async ({ tx, actor, now }) => ok(await activateMaker(tx, actor, now))));

  app.get('/v1/makers/me/listings', query(deps, async ({ tx, actor }) => ({
    listings: await listMakerListings(tx, (await requireOwnMaker(tx, actor)).id),
  })));

  app.post('/v1/listings', command(deps, 'listing.create', listingBody,
    async ({ tx, actor, now }, { body }) => created(await createListing(tx, actor, body, now))));

  app.put('/v1/listings/:listingId', command(deps, 'listing.revise', listingBody, async ({ tx, actor, now }, { params, body }) =>
    ok(await reviseListing(tx, actor, uuid.parse(params.listingId), body, now))));

  app.post('/v1/listings/:listingId/publish', command(deps, 'listing.publish', emptyBody, async ({ tx, actor, now }, { params }) =>
    ok(await publishListing(tx, actor, uuid.parse(params.listingId), now))));

  app.put('/v1/listings/:listingId/options', command(deps, 'listing.options.set', z.strictObject({
    expectedVersion: z.number().int().min(1), options: z.array(optionBody).min(1).max(30),
  }), async ({ tx, actor, now }, { params, body }) =>
    ok(await setListingOptions(tx, actor, uuid.parse(params.listingId), body.expectedVersion, body.options, now))));

  app.get('/v1/makers/me/listings/:listingId/options', query(deps, async ({ tx, actor }, { params }) =>
    getOwnOptions(tx, actor, uuid.parse(params.listingId))));

  app.get('/v1/listings/:listingId/options', publicQuery(deps, async ({ tx }, { params }) => {
    const listingId = uuid.parse(params.listingId);
    const published = await getPublishedOptions(tx, listingId);
    if (!published) throw err.notFound('listing_not_found');
    return { listingId, versionId: published.versionId, options: published.options.filter((o) => o.enabled).map(publicOption) };
  }));

  // P03-15: approved store copy.
  app.get('/v1/stores/:makerId', noStore, publicQuery(deps, async ({ tx }, { params, query: q }) => {
    const makerId = uuid.parse(params.makerId);
    const filters = z.strictObject({ locale }).parse(q);
    await tx.query(READ_ONLY); // opening a store changes nothing, attribution included
    return getPublicStore(tx, deps.config.WEB_ORIGIN ?? 'http://localhost:3200', makerId, filters.locale);
  }));

  app.get('/v1/maker/store', query(deps, async ({ tx, actor }) => getOwnStore(tx, actor)));

  app.put('/v1/maker/store', command(deps, 'store.save', z.strictObject({ locale, expectedVersion: version, content: storeContent }),
    async ({ tx, actor }, { body }) => ok(await saveStoreCopy(tx, actor, body, clock))));

  app.post('/v1/maker/store/approve', command(deps, 'store.approve', z.strictObject({ locale, expectedVersion: version.min(1) }),
    async ({ tx, actor }, { body }) => ok(await approveStoreCopy(tx, actor, body, clock))));

  // P03-15: disclosures and their acknowledgement. The public read takes no allergy filter; guests compare on their device.
  app.get('/v1/listings/:listingId/disclosure', noStore, publicQuery(deps, async ({ tx }, { params, query: q }) => {
    const listingId = uuid.parse(params.listingId);
    const { option } = disclosureQuery.parse(q);
    await tx.query(READ_ONLY);
    return getDisclosure(tx, listingId, option ?? null);
  }));

  app.get('/v1/disclosure-reads', query(deps, async ({ tx, actor }, { query: q }) => {
    const { listingId, option } = disclosureQuery.extend({ listingId: uuid }).parse(q);
    return getDisclosureStatus(tx, actor, listingId, option ?? null);
  }));

  app.post('/v1/disclosure-reads', command(deps, 'disclosure.acknowledge', z.strictObject({
    listingId: uuid, optionKey: optionKey.nullish(), termsDigest: z.string().regex(/^[0-9a-f]{64}$/),
  }), async ({ tx, actor }, { body }) => {
    const { isNew, read } = await acknowledgeDisclosure(tx, actor, { ...body, optionKey: body.optionKey ?? null }, clock);
    return (isNew ? created : ok)(read);
  }));

  // P03-15: private allergy preferences.
  app.get('/v1/allergy-preferences', query(deps, async ({ tx, actor }, { query: q }) => {
    emptyBody.parse(q);
    return getOwnPreferences(tx, actor);
  }));

  app.put('/v1/allergy-preferences', { bodyLimit: 16_384 }, async (req, reply) => {
    const personId = requirePerson(req);
    const parsed = preferencesBody.safeParse(req.body);
    if (!parsed.success) throw err.invalid('invalid_allergy_preferences'); // the usual issue list can repeat what was typed
    const { preferences, ...rest } = parsed.data;
    // The stored receipt is made from the sealed body, so it holds nothing of the content.
    const sealed = { ...rest, sealed: sealPreferences(deps.config.DEV_TOKEN_SECRET, personId, preferences) };
    const request = { personId, headers: req.headers, params: {}, body: sealed } as unknown as FastifyRequest;
    const result = await executeCommand(deps, request, 'allergy_preference.save', z.unknown(), async ({ tx, actor }) =>
      ok(await savePreferences(tx, actor, { ...rest, preferences }, clock)));
    return reply.code(result.statusCode).header('idempotent-replayed', String(result.replayed)).send(result.body);
  });

  app.post('/v1/allergy-preferences/erase', command(deps, 'allergy_preference.erase', emptyBody,
    async ({ tx, actor }) => ok(await erasePreferences(tx, actor, clock))));

  app.get('/v1/allergy-shares', query(deps, async ({ tx, actor, now }) => ({ shares: await listOwnShares(tx, actor, now) })));

  app.post('/v1/allergy-shares', command(deps, 'allergy_share.grant', shareBody, async ({ tx, actor }, { body }) => {
    const target = body.inquiryId !== undefined ? { inquiryId: body.inquiryId } : { orderId: body.orderId! };
    const { isNew, shareId } = await shareAllergies(tx, actor, { target, makerId: body.makerId, preferenceVersion: body.preferenceVersion }, clock);
    return (isNew ? created : ok)({ shareId });
  }));

  app.post('/v1/allergy-shares/:shareId/revoke', command(deps, 'allergy_share.revoke', emptyBody,
    async ({ tx, actor }, { params }) => ok(await revokeShare(tx, actor, uuid.parse(params.shareId), clock))));

  app.get('/v1/maker/inquiries/:inquiryId/allergy-share', query(deps, async ({ tx, actor, now }, { params }) =>
    readShareAsMaker(tx, actor, { inquiryId: uuid.parse(params.inquiryId) }, now)));
  app.get('/v1/maker/orders/:orderId/allergy-share', query(deps, async ({ tx, actor, now }, { params }) =>
    readShareAsMaker(tx, actor, { orderId: uuid.parse(params.orderId) }, now)));
};
