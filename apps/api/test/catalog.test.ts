import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx, type Tx } from '../src/db/pool';
import { acknowledgeGuidance, guidanceReceiptDigest } from '../src/modules/catalog/guidance';
import { listingMissingFields, publishListing } from '../src/modules/catalog/listings';
import { activateMaker } from '../src/modules/catalog/readiness';
import { catalogRoutes } from '../src/modules/catalog/routes';
import { api, type Sandbox } from '../src/sandbox/driver';
import { CATALOG_IDS, PRIVATE_PICKUP_MARKER, SANDBOX_IDS, seedCatalog, seedGuidance } from '../src/sandbox/seed';
import type { AppDeps } from '../src/worker-deps';
import { freshSandbox } from './helpers/sandbox';

const { people, markets } = SANDBOX_IDS;
const guideUrl = '/v1/makers/me/guidance';
const ackUrl = '/v1/makers/me/acknowledgments';
const activateUrl = '/v1/makers/me/activate';
const providerUrl = '/v1/dev/makers/me/provider-status';
const kitchenAddress = { line1: '1 Synthetic Way', city: 'Perry Hall', region: 'MD', postalCode: '21128' };
const completeListing = {
  title: 'Brownie tray',
  description: 'Twelve fudge brownies',
  priceMinor: 2000,
  portion: '12 pieces',
  ingredients: ['flour', 'cocoa', 'butter', 'eggs', 'sugar'],
  allergensDeclared: ['wheat', 'milk', 'egg'],
  crossContact: [],
  allergenInfoComplete: true,
  storage: 'Seller-declared storage instructions',
};

describe('catalog rules', () => {
  it('distinguishes declared empty arrays from missing allergen and cross-contact disclosures', () => {
    const { allergensDeclared, crossContact, ...draft } = completeListing;
    expect(listingMissingFields(draft)).toEqual(['allergensDeclared', 'crossContact']);
    expect(listingMissingFields({ ...draft, allergensDeclared: [], crossContact })).toEqual([]);
    expect(listingMissingFields({ ...draft, allergensDeclared, crossContact, storage: '  ' })).toEqual(['storage']);
  });

  it('registers the provider stand-in only with the fake provider in sandbox or test', async () => {
    const settings = [
      { APP_ENV: 'production', PAYMENT_PROVIDER: 'fake', present: false },
      { APP_ENV: 'sandbox', PAYMENT_PROVIDER: 'stripe', present: false },
      { APP_ENV: 'test', PAYMENT_PROVIDER: 'fake', present: true },
      { APP_ENV: 'sandbox', PAYMENT_PROVIDER: 'fake', present: true },
    ];
    for (const { present, ...config } of settings) {
      const app = Fastify();
      try {
        await catalogRoutes(app, { config } as AppDeps);
        await app.ready();
        expect(app.hasRoute({ method: 'POST', url: providerUrl })).toBe(present);
      } finally {
        await app.close();
      }
    }
  });

  it('binds a guidance receipt to the maker, actor, exact shown material and location revision', () => {
    const maker = { id: CATALOG_IDS.makers.a, personId: people.makerA };
    const shown = {
      guides: [{ id: CATALOG_IDS.guides.mdCottage, jurisdiction: 'US-MD', authority: 'Sandbox authority fixture',
        title: 'Guidance fixture', url: 'https://example.test/guide', effectiveDate: null, version: 'v1' }],
      agreement: { id: CATALOG_IDS.agreements.pilot, version: 'v1', body: 'Sandbox agreement' },
      locationContext: { marketId: markets.pilot, locality: 'Perry Hall, MD', kitchenType: 'home',
        country: 'US', region: 'MD', salesPostalCodes: ['21128'], revision: 1 },
    };
    const receipt = guidanceReceiptDigest(maker, shown);
    expect(receipt).toMatch(/^[0-9a-f]{64}$/);
    expect(guidanceReceiptDigest({ ...maker }, { ...shown })).toBe(receipt);
    expect(guidanceReceiptDigest({ ...maker, id: CATALOG_IDS.makers.b }, shown)).not.toBe(receipt);
    expect(guidanceReceiptDigest({ ...maker, personId: people.makerB }, shown)).not.toBe(receipt);
    expect(guidanceReceiptDigest(maker, { ...shown, guides: [{ ...shown.guides[0], version: 'v2' }] })).not.toBe(receipt);
    expect(guidanceReceiptDigest(maker, { ...shown, agreement: { ...shown.agreement, body: 'Updated agreement' } })).not.toBe(receipt);
    expect(guidanceReceiptDigest(maker, { ...shown, locationContext: { ...shown.locationContext, revision: 2 } })).not.toBe(receipt);
  });
});

describe('catalog with owned PostgreSQL', () => {
  let sb: Sandbox;

  beforeEach(async () => {
    ({ sb } = await freshSandbox());
    await withTx(sb.deps.pool, seedGuidance);
  });

  afterEach(async () => {
    await sb?.app.close();
  });

  const startDraft = (personId: string = people.makerA, idempotencyKey?: string) =>
    api(sb, personId, 'POST', '/v1/makers', {
      marketId: markets.pilot, publicName: 'Unnamed Sweets (sandbox)', locality: 'Perry Hall, MD', kitchenType: 'home',
    }, { idempotencyKey });

  const savePickup = (address = kitchenAddress) =>
    api(sb, people.makerA, 'PUT', '/v1/makers/me', { kitchenAddress: address, pickupInstructions: PRIVATE_PICKUP_MARKER });

  async function acknowledgmentBody() {
    const guide = await api(sb, people.makerA, 'GET', guideUrl);
    expect(guide.status).toBe(200);
    return {
      guideEntryIds: guide.body.guides.map((entry: { id: string }) => entry.id),
      agreementVersionId: guide.body.agreement.id,
      guidanceDigest: guide.body.guidanceDigest,
      accepted: true,
    };
  }

  async function acknowledgeCurrent() {
    const result = await api(sb, people.makerA, 'POST', ackUrl, await acknowledgmentBody());
    expect(result.status).toBe(201);
    return result.body.acknowledgmentId;
  }

  async function onboardMaker() {
    expect((await startDraft()).status).toBe(201);
    expect((await savePickup()).status).toBe(200);
    await acknowledgeCurrent();
    expect((await api(sb, people.makerA, 'POST', providerUrl, { status: 'enabled' })).status).toBe(200);
  }

  async function activeMaker() {
    await onboardMaker();
    const result = await api(sb, people.makerA, 'POST', activateUrl);
    expect(result.status).toBe(200);
    expect(result.body.status).toBe('active');
  }

  const blockerCodes = (readiness: { blockers: { code: string }[] }) => readiness.blockers.map((blocker) => blocker.code);

  it('resumes an owned draft and keeps exact pickup details out of other reads, audit, outbox and command responses', async () => {
    expect((await startDraft()).status).toBe(201);
    const initial = await api(sb, people.makerA, 'GET', '/v1/makers/me');
    expect(blockerCodes(initial.body.readiness)).toEqual([
      'guidance_not_acknowledged', 'payment_onboarding_incomplete', 'pickup_details_missing',
    ]);

    const saved = await savePickup();
    expect(saved.status).toBe(200);
    expect(blockerCodes(saved.body.readiness)).toEqual(['guidance_not_acknowledged', 'payment_onboarding_incomplete']);
    expect(JSON.stringify(saved.body)).not.toContain(PRIVATE_PICKUP_MARKER);
    const resumed = await api(sb, people.makerA, 'GET', '/v1/makers/me');
    expect(resumed.headers['cache-control']).toBe('no-store');
    expect(resumed.body).toMatchObject({ kitchenAddress, pickupInstructions: PRIVATE_PICKUP_MARKER });
    expect((await api(sb, people.makerB, 'GET', '/v1/makers/me')).status).toBe(404);
    expect((await api(sb, null, 'GET', '/v1/makers/me')).status).toBe(401);

    await acknowledgeCurrent();
    const guide = await api(sb, people.makerA, 'GET', guideUrl);
    const marketsView = await api(sb, null, 'GET', '/v1/markets/' + markets.pilot);
    expect(marketsView.status).toBe(200);
    const audit = await sb.deps.pool.query('SELECT * FROM audit_events');
    const outbox = await sb.deps.pool.query('SELECT * FROM outbox');
    const commands = await sb.deps.pool.query('SELECT * FROM commands');
    const evidence = JSON.stringify([guide.body, marketsView.body, audit.rows, outbox.rows, commands.rows]);
    expect(evidence).not.toContain(PRIVATE_PICKUP_MARKER);
    expect(evidence).not.toContain(kitchenAddress.line1);
  });

  it('serializes duplicate drafts across keys and replays the successful command', async () => {
    const firstKey = 'maker-draft-first';
    const secondKey = 'maker-draft-second';
    const results = await Promise.all([startDraft(people.makerA, firstKey), startDraft(people.makerA, secondKey)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const winner = results[0].status === 201 ? 0 : 1;
    const replay = await startDraft(people.makerA, [firstKey, secondKey][winner]);
    expect(replay).toMatchObject({ status: 201, body: results[winner].body, headers: { 'idempotent-replayed': 'true' } });
    expect(results[1 - winner].body.error.code).toBe('maker_exists');
    const { rows } = await sb.deps.pool.query('SELECT id FROM makers');
    expect(rows).toEqual([{ id: replay.body.makerId }]);
  });

  it('persists exact shown evidence and rejects same-ID guide and agreement changes', async () => {
    await startDraft();
    const shown = await api(sb, people.makerA, 'GET', guideUrl);
    const body = await acknowledgmentBody();
    const rejected = await api(sb, people.makerA, 'POST', ackUrl, { ...body, guideEntryIds: [CATALOG_IDS.guides.mdCottage] });
    expect(rejected).toMatchObject({ status: 409, body: { error: { code: 'guidance_changed' } } });
    const acknowledgmentId = await acknowledgeCurrent();
    const first = (await sb.deps.pool.query('SELECT * FROM guidance_acknowledgments WHERE id = $1', [acknowledgmentId])).rows[0];
    expect(first.actor_id).toBe(people.makerA);
    expect(first.guide_versions).toEqual(shown.body.guides);
    expect(first.agreement_version).toBe(shown.body.agreement.version);
    expect(first.terms_shown).toBe(shown.body.agreement.body);
    expect(first.location_context).toMatchObject({ marketId: markets.pilot, locality: 'Perry Hall, MD', kitchenType: 'home' });
    expect(await api(sb, people.makerA, 'GET', guideUrl)).toMatchObject({
      body: { current: true, acknowledgment: { id: acknowledgmentId } },
    });
    await startDraft(people.makerB);
    expect(await api(sb, people.makerB, 'POST', ackUrl, body)).toMatchObject({
      status: 409, body: { error: { code: 'guidance_changed' } },
    });

    await sb.deps.pool.query(
      `INSERT INTO guide_entries (market_id, jurisdiction, authority, title, url, version)
       VALUES ($1, 'US-MD-Baltimore County', 'Synthetic local fixture', 'County fixture notice', 'https://example.test/county', 'C-1')`,
      [markets.pilot],
    );
    expect((await api(sb, people.makerA, 'GET', '/v1/makers/me')).body.readiness.guidanceAcknowledged).toBe(false);
    const beforeGuideUpdate = await acknowledgmentBody();
    await acknowledgeCurrent();

    await sb.deps.pool.query('UPDATE guide_entries SET version = $2 WHERE id = $1', [CATALOG_IDS.guides.mdCottage, 'sandbox-guide-v2']);
    expect(await api(sb, people.makerA, 'POST', ackUrl, beforeGuideUpdate)).toMatchObject({
      status: 409, body: { error: { code: 'guidance_changed' } },
    });
    expect((await api(sb, people.makerA, 'GET', guideUrl)).body.current).toBe(false);
    await acknowledgeCurrent();

    const beforeAgreementVersionUpdate = await acknowledgmentBody();
    await sb.deps.pool.query('UPDATE agreement_versions SET version = $2 WHERE id = $1', [
      CATALOG_IDS.agreements.pilot, 'sandbox-agreement-v2',
    ]);
    expect((await api(sb, people.makerA, 'POST', ackUrl, beforeAgreementVersionUpdate)).status).toBe(409);
    expect((await api(sb, people.makerA, 'GET', guideUrl)).body.current).toBe(false);
    await acknowledgeCurrent();

    const latest = await acknowledgmentBody();
    await sb.deps.pool.query('UPDATE agreement_versions SET body = $2 WHERE id = $1', [
      CATALOG_IDS.agreements.pilot, 'Updated synthetic agreement text (sandbox only)',
    ]);
    expect((await api(sb, people.makerA, 'POST', ackUrl, latest)).status).toBe(409);
    expect((await api(sb, people.makerA, 'GET', guideUrl)).body.current).toBe(false);
    await acknowledgeCurrent();

    await sb.deps.pool.query('UPDATE guide_entries SET retired_at = now() WHERE id = $1', [CATALOG_IDS.guides.mdComar]);
    expect((await api(sb, people.makerA, 'GET', guideUrl)).body.current).toBe(false);
    const stillStored = await sb.deps.pool.query('SELECT * FROM guidance_acknowledgments WHERE id = $1', [acknowledgmentId]);
    expect(stillStored.rows[0]).toEqual(first);
    await expect(sb.deps.pool.query('DELETE FROM guidance_acknowledgments WHERE id = $1', [acknowledgmentId])).rejects.toThrow(/append.only/i);
  });

  it('requires re-acknowledgment for changed kitchen or sales area and retains the previous acknowledgment across a no-op address edit', async () => {
    await startDraft();
    await savePickup();
    await acknowledgeCurrent();
    const body = await acknowledgmentBody();
    await savePickup();
    expect((await api(sb, people.makerA, 'GET', guideUrl)).body.current).toBe(true);
    const otherAddress = { ...kitchenAddress, line1: '2 Synthetic Way' };
    await savePickup(otherAddress);
    expect((await api(sb, people.makerA, 'POST', ackUrl, body)).status).toBe(409);
    expect((await api(sb, people.makerA, 'GET', guideUrl)).body.current).toBe(false);
    await acknowledgeCurrent();

    await api(sb, people.makerA, 'PUT', '/v1/makers/me', { locality: 'Nottingham, MD' });
    expect((await api(sb, people.makerA, 'GET', guideUrl)).body.current).toBe(false);
    await acknowledgeCurrent();
    await sb.deps.pool.query('UPDATE markets SET postal_codes = $2 WHERE id = $1', [markets.pilot, ['21128']]);
    expect((await api(sb, people.makerA, 'GET', guideUrl)).body.current).toBe(false);
  });

  it('activates only when checks pass and blocks publication after restriction or lost readiness', async () => {
    await startDraft();
    const early = await api(sb, people.makerA, 'POST', activateUrl);
    expect(early.status).toBe(409);
    expect(early.body.error.blockers).toHaveLength(3);
    const draft = await api(sb, people.makerA, 'POST', '/v1/listings', completeListing);
    const publishUrl = `/v1/listings/${draft.body.listingId}/publish`;
    expect((await api(sb, people.makerA, 'POST', publishUrl)).body.error.code).toBe('maker_not_active');

    await savePickup();
    await acknowledgeCurrent();
    await api(sb, people.makerA, 'POST', providerUrl, { status: 'enabled' });
    expect(await api(sb, people.makerA, 'POST', activateUrl)).toMatchObject({ status: 200, body: { status: 'active', ready: true } });
    await api(sb, people.makerA, 'PUT', '/v1/makers/me', { kitchenType: 'shared' });
    expect(await api(sb, people.makerA, 'POST', publishUrl)).toMatchObject({
      status: 409, body: { error: { code: 'maker_not_ready' } },
    });
    await acknowledgeCurrent();

    await sb.deps.pool.query("UPDATE makers SET status = 'restricted' WHERE person_id = $1", [people.makerA]);
    const restricted = await api(sb, people.makerA, 'GET', '/v1/makers/me');
    expect(restricted.body.readiness.ready).toBe(false);
    expect(await api(sb, people.makerA, 'POST', activateUrl)).toMatchObject({
      status: 409, body: { error: { code: 'maker_restricted' } },
    });
    expect((await api(sb, people.makerA, 'POST', publishUrl)).status).toBe(409);
  });

  it('requires complete listing disclosures and preserves the published version during later drafts', async () => {
    await activeMaker();
    const { crossContact, storage, ...incomplete } = completeListing;
    const draft = await api(sb, people.makerA, 'POST', '/v1/listings', incomplete);
    expect(draft.body).toMatchObject({ version: 1, status: 'incomplete', missing: ['crossContact', 'storage'] });
    const editUrl = `/v1/listings/${draft.body.listingId}`;
    expect(await api(sb, people.makerA, 'POST', `${editUrl}/publish`)).toMatchObject({
      status: 422, body: { error: { code: 'listing_incomplete', missing: ['crossContact', 'storage'] } },
    });
    expect((await api(sb, people.makerA, 'PUT', editUrl, { crossContact, storage })).status).toBe(200);
    const published = await api(sb, people.makerA, 'POST', `${editUrl}/publish`);
    expect(published).toMatchObject({ status: 200, body: { status: 'active', publishedVersion: 2 } });
    expect((await api(sb, people.makerA, 'PUT', editUrl, { priceMinor: 2200, storage: null })).status).toBe(200);
    const mine = await api(sb, people.makerA, 'GET', '/v1/makers/me/listings');
    expect(mine.body.listings[0]).toMatchObject({ currentVersion: 3, publishedVersion: 2, status: 'active', priceMinor: 2200 });
    const pinned = await sb.deps.pool.query('SELECT price_minor, storage FROM listing_versions WHERE id = $1', [published.body.versionId]);
    expect(pinned.rows[0]).toEqual({ price_minor: 2000, storage });
    await expect(sb.deps.pool.query('UPDATE listing_versions SET price_minor = 1 WHERE id = $1', [published.body.versionId])).rejects.toThrow(/append.only/i);
    await expect(sb.deps.pool.query('DELETE FROM listing_versions WHERE id = $1', [published.body.versionId])).rejects.toThrow(/append.only/i);
  });

  it('creates sequential coherent revisions under concurrent writes and emits one publication event when retried', async () => {
    await activeMaker();
    const draft = await api(sb, people.makerA, 'POST', '/v1/listings', completeListing);
    const editUrl = `/v1/listings/${draft.body.listingId}`;
    const patchOne = { title: 'Revised brownie tray' };
    const firstKey = 'listing-revision-one';
    const edits = await Promise.all([
      api(sb, people.makerA, 'PUT', editUrl, patchOne, { idempotencyKey: firstKey }),
      api(sb, people.makerA, 'PUT', editUrl, { priceMinor: 2400 }),
    ]);
    expect(edits.map((edit) => edit.status)).toEqual([200, 200]);
    expect(edits.map((edit) => edit.body.version).sort()).toEqual([2, 3]);
    const replay = await api(sb, people.makerA, 'PUT', editUrl, patchOne, { idempotencyKey: firstKey });
    expect(replay).toMatchObject({ body: edits[0].body, headers: { 'idempotent-replayed': 'true' } });
    const versions = await sb.deps.pool.query(
      'SELECT version, title, price_minor FROM listing_versions WHERE listing_id = $1 ORDER BY version', [draft.body.listingId],
    );
    expect(versions.rows).toEqual([
      { version: 1, title: completeListing.title, price_minor: 2000 },
      edits[0].body.version === 2
        ? { version: 2, title: patchOne.title, price_minor: 2000 }
        : { version: 2, title: completeListing.title, price_minor: 2400 },
      { version: 3, title: patchOne.title, price_minor: 2400 },
    ]);
    const publishUrl = `${editUrl}/publish`;
    const results = await Promise.all([
      api(sb, people.makerA, 'POST', publishUrl),
      api(sb, people.makerA, 'POST', publishUrl),
    ]);
    expect(results.every((result) => result.status === 200)).toBe(true);
    expect(results[0].body).toEqual(results[1].body);
    const outbox = await sb.deps.pool.query("SELECT aggregate_version, payload FROM outbox WHERE event_type = 'listing.published'");
    expect(outbox.rows).toEqual([{ aggregate_version: 3, payload: { versionId: results[0].body.versionId } }]);
  });

  it('returns 404 for another maker before inspecting the listing state', async () => {
    await activeMaker();
    await startDraft(people.makerB);
    const draft = await api(sb, people.makerA, 'POST', '/v1/listings', { title: 'Brownie tray' });
    const editUrl = `/v1/listings/${draft.body.listingId}`;
    expect((await api(sb, people.makerB, 'PUT', editUrl, { priceMinor: 1 })).status).toBe(404);
    expect((await api(sb, people.makerB, 'POST', `${editUrl}/publish`)).status).toBe(404);
    expect((await api(sb, people.makerB, 'GET', '/v1/makers/me/listings')).body.listings).toEqual([]);
  });

  it('seeds only explicit synthetic fixtures with valid published versions and acknowledgment evidence', async () => {
    await withTx(sb.deps.pool, seedCatalog);
    await withTx(sb.deps.pool, seedCatalog);
    const owner = await api(sb, people.makerA, 'GET', '/v1/makers/me');
    expect(owner.body).toMatchObject({ id: CATALOG_IDS.makers.a, readiness: { status: 'active', ready: true, guidanceAcknowledged: true } });
    const lists = await api(sb, people.makerA, 'GET', '/v1/makers/me/listings');
    expect(lists.body.listings).toHaveLength(2);
    expect(lists.body.listings.every((listing: { publishedVersion: number }) => listing.publishedVersion === 1)).toBe(true);
    const acknowledgments = await sb.deps.pool.query('SELECT id FROM guidance_acknowledgments');
    expect(acknowledgments.rows).toHaveLength(2);
  });

  describe('material changes ordered against readiness-gated writes', () => {
    const actor = { personId: people.makerA, grants: [] };
    const actions = { activate: 'maker.activated', publish: 'listing.published', acknowledge: 'guidance.acknowledged' };
    const cases = [
      { label: 'same-ID guide edit', gate: 'activate',
        sql: "UPDATE guide_entries SET version = 'synthetic-v2' WHERE id = $1", values: [CATALOG_IDS.guides.mdCottage] },
      { label: 'new guide', gate: 'publish',
        sql: `INSERT INTO guide_entries (market_id, jurisdiction, authority, title, url, version)
              VALUES ($1, 'US-MD', 'Synthetic authority', 'Synthetic guide', 'https://example.test/new-guide', 'v1')`,
        values: [markets.pilot] },
      { label: 'guide retirement', gate: 'activate',
        sql: 'UPDATE guide_entries SET retired_at = now() WHERE id = $1', values: [CATALOG_IDS.guides.mdCottage] },
      { label: 'same-ID agreement edit', gate: 'publish',
        sql: "UPDATE agreement_versions SET body = 'Revised synthetic terms' WHERE id = $1",
        values: [CATALOG_IDS.agreements.pilot] },
      { label: 'new agreement', gate: 'acknowledge',
        sql: `INSERT INTO agreement_versions (market_id, version, body, published_at)
              VALUES ($1, 'synthetic-v2', 'Revised synthetic terms', '2026-12-01T00:00:00Z')`,
        values: [markets.pilot] },
      { label: 'market sales area change', gate: 'publish',
        sql: "UPDATE markets SET postal_codes = '{21128}' WHERE id = $1", values: [markets.pilot] },
    ] as const;

    async function waitForBlocking(waitingPid: number, holderPid: number) {
      await vi.waitFor(async () => {
        const { rows } = await sb.deps.pool.query<{ blocking: boolean }>(
          'SELECT $2::int = ANY(pg_blocking_pids($1)) AS blocking',
          [waitingPid, holderPid],
        );
        expect(rows[0].blocking).toBe(true);
      }, { timeout: 5000, interval: 20 });
    }

    const timingCases = cases.flatMap((scenario) => [
      { ...scenario, materialFirst: true, initialOwner: 'material writer' },
      { ...scenario, materialFirst: false, initialOwner: 'catalog gate' },
    ]);

    it.each(timingCases)('$label vs $gate with $initialOwner first', async ({ gate, sql, values, materialFirst }) => {
      let listingId: string | undefined;
      if (gate === 'publish') {
        await activeMaker();
        const draft = await api(sb, people.makerA, 'POST', '/v1/listings', completeListing);
        expect(draft.status).toBe(201);
        listingId = draft.body.listingId;
      } else {
        await onboardMaker();
      }
      const receipt = await acknowledgmentBody();
      const now = sb.clock.now();
      const transitions = {
        activate: (tx: Tx) => activateMaker(tx, actor, now),
        publish: (tx: Tx) => publishListing(tx, actor, listingId!, now),
        acknowledge: (tx: Tx) => acknowledgeGuidance(tx, actor, { ...receipt, now }),
      };
      const countAudit = async () => {
        const { rows } = await sb.deps.pool.query<{ count: number }>(
          'SELECT count(*) FROM audit_events WHERE action = $1', [actions[gate]],
        );
        return rows[0].count;
      };
      const initialAuditCount = await countAudit();

      const catalog = await sb.deps.pool.connect();
      const material = await sb.deps.pool.connect();
      try {
        await catalog.query('BEGIN');
        await material.query('BEGIN');
        const catalogPid: number = (await catalog.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
        const materialPid: number = (await material.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;

        if (materialFirst) {
          await material.query(sql, [...values]);
          const pending = transitions[gate](catalog).catch((error: unknown) => error);
          await waitForBlocking(catalogPid, materialPid);
          await material.query('COMMIT');
          expect(await pending).toMatchObject({ code: gate === 'acknowledge' ? 'guidance_changed' : 'maker_not_ready' });
          // Committing makes any unexpected partial effects visible to the assertions below.
          await catalog.query('COMMIT');
        } else {
          await transitions[gate](catalog);
          const pending = material.query(sql, [...values]).catch((error: unknown) => error);
          await waitForBlocking(materialPid, catalogPid);
          await catalog.query('COMMIT');
          expect(await pending).toMatchObject({ rowCount: 1 });
          await material.query('COMMIT');
        }
      } finally {
        await Promise.all([catalog.query('ROLLBACK'), material.query('ROLLBACK')]);
        catalog.release();
        material.release();
      }

      const maker = await api(sb, people.makerA, 'GET', '/v1/makers/me');
      expect(maker.status).toBe(200);
      expect(maker.body.readiness.guidanceAcknowledged).toBe(false);
      if (gate === 'activate') expect(maker.body.status).toBe(materialFirst ? 'draft' : 'active');
      if (gate === 'acknowledge') {
        const { rows } = await sb.deps.pool.query<{ count: number }>('SELECT count(*) FROM guidance_acknowledgments');
        expect(rows[0].count).toBe(materialFirst ? 1 : 2);
      }
      if (listingId) {
        const { rows } = await sb.deps.pool.query('SELECT status, published_version FROM listings WHERE id = $1', [listingId]);
        expect(rows[0]).toEqual(materialFirst
          ? { status: 'draft', published_version: null }
          : { status: 'active', published_version: 1 });
      }
      expect(await countAudit()).toBe(initialAuditCount + (materialFirst ? 0 : 1));
      const outbox = await sb.deps.pool.query("SELECT count(*) FROM outbox WHERE event_type = 'listing.published'");
      expect(outbox.rows[0].count).toBe(!materialFirst && gate === 'publish' ? 1 : 0);
    });
  });
});
