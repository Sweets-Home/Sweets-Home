import { z } from 'zod';
import { command, created, ok, query } from '../../http/command';
import type { RouteModule } from '../../routes';
import { acknowledgeGuidance, getMakerGuidance } from './guidance';
import { createListing, listMakerListings, publishListing, reviseListing } from './listings';
import { canSetSandboxProviderStatus, createMakerDraft, getOwnPrivateDetails, requireOwnMaker, setProviderStatus, updateMakerDraft } from './makers';
import { activateMaker, assessMakerReadiness } from './readiness';

const uuid = z.uuid().transform((value) => value.toLowerCase());
const shortText = (max: number) => z.string().trim().min(1).max(max);
const emptyBody = z.strictObject({});
const kitchenAddress = z.strictObject({
  line1: shortText(200), city: shortText(100), region: shortText(100), postalCode: shortText(20),
});
const listingBody = z.strictObject({
  title: shortText(120).nullish(), description: shortText(2000).nullish(),
  priceMinor: z.number().int().positive().max(1_000_000).nullish(), portion: shortText(120).nullish(),
  ingredients: z.array(shortText(80)).max(60).optional(), allergensDeclared: z.array(shortText(40)).max(20).nullish(),
  crossContact: z.array(shortText(40)).max(20).nullish(), allergenInfoComplete: z.boolean().optional(),
  storage: shortText(300).nullish(),
});

export const catalogRoutes: RouteModule = (app, deps) => {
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
};
