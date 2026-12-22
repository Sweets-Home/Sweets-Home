import type { Queryable } from '../db/pool';
import type { Tx } from '../db/pool';
import { acknowledgeGuidance, getMakerGuidance } from '../modules/catalog/guidance';
import { getMaker } from '../modules/catalog/makers';

/** Fixed IDs so evidence, docs and the client persona picker are stable. All people are synthetic. */
export const SANDBOX_IDS = {
  people: {
    founderA: '00000000-0000-4000-8000-000000000001',
    founderB: '00000000-0000-4000-8000-000000000002',
    support: '00000000-0000-4000-8000-000000000003',
    makerA: '00000000-0000-4000-8000-000000000011',
    makerB: '00000000-0000-4000-8000-000000000012',
    buyer1: '00000000-0000-4000-8000-000000000021',
    buyer2: '00000000-0000-4000-8000-000000000022',
  },
  markets: {
    pilot: '00000000-0000-4000-8000-000000000101',
    london: '00000000-0000-4000-8000-000000000102',
  },
} as const;

const P = SANDBOX_IDS.people;
const M = SANDBOX_IDS.markets;
const BOOTSTRAP_AT = '2026-01-01T00:00:00.000Z';

export async function seedPeopleAndMarkets(db: Queryable): Promise<void> {
  const people: [string, string, string, 'en' | 'ar'][] = [
    [P.founderA, 'Founder A (sandbox)', 'founder.a@example.test', 'en'],
    [P.founderB, 'Founder B (sandbox)', 'founder.b@example.test', 'en'],
    [P.support, 'Support Agent (sandbox)', 'support@example.test', 'en'],
    [P.makerA, 'Maker A (sandbox)', 'maker.a@example.test', 'en'],
    [P.makerB, 'Maker B (sandbox)', 'maker.b@example.test', 'ar'],
    [P.buyer1, 'Buyer One (sandbox)', 'buyer.one@example.test', 'en'],
    [P.buyer2, 'Buyer Two (sandbox)', 'buyer.two@example.test', 'ar'],
  ];
  for (const [id, name, email, lang] of people) {
    await db.query(`INSERT INTO persons (id, display_name, email, preferred_language) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING`, [id, name, email, lang]);
  }
  await db.query(
    `INSERT INTO markets (id, code, name, country, region, currency, currency_exponent, timezone, distance_unit, languages, state, browsing_enabled, checkout_enabled, postal_codes)
     VALUES ($1, 'US-MD-PILOT', 'Maryland pilot (sandbox)', 'US', 'MD', 'USD', 2, 'America/New_York', 'mi', '{en,ar}', 'active', true, true, '{21236,21128}'),
            ($2, 'GB-LDN-SANDBOX', 'London (sandbox, preparing)', 'GB', 'ENG', 'GBP', 2, 'Europe/London', 'km', '{en,ar}', 'preparing', true, false, '{}')
     ON CONFLICT (id) DO NOTHING`,
    [M.pilot, M.london],
  );
  // Bootstrap grants have no grantor (decision DL-16, sandbox only).
  const grants: [string, string, string, string | null][] = [
    ['00000000-0000-4000-8000-000000000201', P.founderA, 'OWN', null],
    ['00000000-0000-4000-8000-000000000202', P.founderA, 'FIN', null],
    ['00000000-0000-4000-8000-000000000203', P.founderA, 'OPS', M.pilot],
    ['00000000-0000-4000-8000-000000000204', P.founderB, 'OWN', null],
    ['00000000-0000-4000-8000-000000000205', P.founderB, 'LEAD', null],
    ['00000000-0000-4000-8000-000000000206', P.founderB, 'COMP', null],
    ['00000000-0000-4000-8000-000000000207', P.founderB, 'OPS', M.pilot],
    ['00000000-0000-4000-8000-000000000208', P.support, 'SUP', M.pilot],
  ];
  for (const [id, personId, role, marketId] of grants) {
    await db.query(
      `INSERT INTO role_grants (id, person_id, role, market_id, granted_at)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING`,
      [id, personId, role, marketId, BOOTSTRAP_AT],
    );
  }
}

export const CATALOG_IDS = {
  guides: {
    mdCottage: '00000000-0000-4000-8000-000000000301',
    mdComar: '00000000-0000-4000-8000-000000000302',
    londonFsa: '00000000-0000-4000-8000-000000000311',
  },
  agreements: { pilot: '00000000-0000-4000-8000-000000000401', london: '00000000-0000-4000-8000-000000000402' },
  makers: { a: '00000000-0000-4000-8000-000000000501', b: '00000000-0000-4000-8000-000000000502' },
  listings: {
    brownies: '00000000-0000-4000-8000-000000000601',
    maamoul: '00000000-0000-4000-8000-000000000602',
    ghorayeba: '00000000-0000-4000-8000-000000000603',
  },
  versions: {
    brownies: '00000000-0000-4000-8000-000000000701',
    maamoul: '00000000-0000-4000-8000-000000000702',
    ghorayeba: '00000000-0000-4000-8000-000000000703',
  },
} as const;

export const PRIVATE_PICKUP_MARKER = 'SANDBOX-PRIVATE-PICKUP';

export async function seedGuidance(db: Queryable): Promise<void> {
  const markets = await db.query(
    `SELECT id FROM markets WHERE
       (id = $1 AND code = 'US-MD-PILOT' AND name = 'Maryland pilot (sandbox)')
       OR (id = $2 AND code = 'GB-LDN-SANDBOX' AND name = 'London (sandbox, preparing)')`,
    [M.pilot, M.london],
  );
  if (markets.rowCount !== 2) throw new Error('Catalog fixtures require the synthetic sandbox markets');

  const { guides, agreements } = CATALOG_IDS;
  await db.query(
    `INSERT INTO guide_entries (id, market_id, jurisdiction, authority, title, url, version) VALUES
       ($1, $4, 'US-MD', 'Maryland Department of Health, Office of Food Protection', 'Cottage food businesses',
         'https://health.maryland.gov/phpa/OEHFP/OFPCHS/Pages/CottageFoods.aspx', 'sandbox-mdh-v1'),
       ($2, $4, 'US-MD', 'Code of Maryland Regulations', 'Cottage food reference',
         'https://regs.maryland.gov/us/md/exec/comar/10.15.03/index.full.html', 'sandbox-comar-v1'),
       ($3, $5, 'GB-ENG', 'Food Standards Agency', 'Register a food business',
         'https://register.food.gov.uk/new?lang=en', 'sandbox-fsa-v1')
     ON CONFLICT (id) DO NOTHING`,
    [guides.mdCottage, guides.mdComar, guides.londonFsa, M.pilot, M.london],
  );
  await db.query(
    `INSERT INTO agreement_versions (id, market_id, version, body, published_at) VALUES
       ($1, $3, 'sandbox-maker-terms-v0', $5, '2026-11-18T00:00:00Z'),
       ($2, $4, 'sandbox-maker-terms-uk-v0', $5, '2026-11-18T00:00:00Z')
     ON CONFLICT (id) DO NOTHING`,
    [agreements.pilot, agreements.london, M.pilot, M.london,
      'SANDBOX ONLY. Fixture terms for demonstrating receipt of the official sources shown and the maker’s agreement to verify and follow applicable rules.'],
  );
}

/** Explicit fixture step on an owned sandbox/test transaction after people and markets. */
export async function seedCatalog(tx: Tx): Promise<void> {
  const people = await tx.query(
    `SELECT id FROM persons WHERE (id = $1 AND email = 'maker.a@example.test') OR (id = $2 AND email = 'maker.b@example.test')`,
    [P.makerA, P.makerB],
  );
  if (people.rowCount !== 2) throw new Error('Catalog fixtures require the synthetic sandbox makers');

  // This fixture both writes guidance and records receipts in one transaction.
  // Match the command lock order and take the writer lock before seeding.
  await tx.query('SELECT id FROM makers WHERE person_id = ANY($1::uuid[]) ORDER BY person_id FOR UPDATE', [[P.makerA, P.makerB]]);
  await tx.query('SELECT id FROM markets WHERE id = $1 FOR SHARE', [M.pilot]);
  await tx.query('LOCK TABLE guide_entries, agreement_versions IN SHARE ROW EXCLUSIVE MODE');
  await seedGuidance(tx);
  const { makers, listings, versions } = CATALOG_IDS;
  const now = new Date('2026-11-19T00:00:00Z');
  const fixtures = [
    { id: makers.a, personId: P.makerA, name: 'Maker A Sweets (sandbox)', city: 'Perry Hall', postalCode: '21128' },
    { id: makers.b, personId: P.makerB, name: 'Maker B Bakery (sandbox)', city: 'Nottingham', postalCode: '21236' },
  ];
  for (const { id, personId, name, city, postalCode } of fixtures) {
    const maker = await tx.query(
      `INSERT INTO makers (id, person_id, market_id, public_name, locality, kitchen_type, status, provider_status, created_at, activated_at)
       VALUES ($1, $2, $3, $4, $5, 'home', 'active', 'enabled', $6, $6) ON CONFLICT (id) DO NOTHING`,
      [id, personId, M.pilot, name, `${city}, MD`, now],
    );
    if (!maker.rowCount) continue;
    await tx.query(
      `INSERT INTO maker_private_details (maker_id, kitchen_address, pickup_instructions, updated_at) VALUES ($1, $2, $3, $4)`,
      [id, JSON.stringify({ line1: '1 Synthetic Way', city, region: 'MD', postalCode }), PRIVATE_PICKUP_MARKER, now],
    );
    const shown = await getMakerGuidance(tx, await getMaker(tx, id));
    await acknowledgeGuidance(tx, { personId, grants: [] }, {
      guideEntryIds: shown.guides.map((guide) => guide.id),
      agreementVersionId: shown.agreement.id,
      guidanceDigest: shown.guidanceDigest,
      now,
    });
  }

  const products = [
    {
      id: listings.brownies, versionId: versions.brownies, makerId: makers.a, actorId: P.makerA, title: 'Brownie tray',
      price: 2000, portion: '12 pieces', ingredients: ['flour', 'cocoa', 'butter', 'eggs', 'sugar'], allergens: ['wheat', 'milk', 'egg'],
    },
    {
      id: listings.maamoul, versionId: versions.maamoul, makerId: makers.a, actorId: P.makerA, title: 'Date maamoul box',
      price: 1800, portion: '10 pieces', ingredients: ['semolina', 'dates', 'butter', 'orange blossom water'], allergens: ['wheat', 'milk'],
    },
    {
      id: listings.ghorayeba, versionId: versions.ghorayeba, makerId: makers.b, actorId: P.makerB, title: 'Ghorayeba box',
      price: 1500, portion: '15 pieces', ingredients: ['flour', 'ghee', 'sugar', 'pistachio'], allergens: ['wheat', 'milk', 'tree nuts'],
    },
  ];
  for (const { id, versionId, makerId, actorId, title, price, portion, ingredients, allergens } of products) {
    const listing = await tx.query(
      `INSERT INTO listings (id, maker_id, market_id, status, current_version, published_version, created_at)
       VALUES ($1, $2, $3, 'active', 1, 1, $4) ON CONFLICT (id) DO NOTHING`,
      [id, makerId, M.pilot, now],
    );
    if (!listing.rowCount) continue;
    await tx.query(
      `INSERT INTO listing_versions (id, listing_id, version, title, description, price_minor, currency, portion, ingredients,
         allergens_declared, cross_contact, allergen_info_complete, storage, created_by, created_at)
       VALUES ($1, $2, 1, $3, $4, $5, 'USD', $6, $7, $8, '{sesame}', true, 'Synthetic seller storage note', $9, $10)`,
      [versionId, id, title, `${title} (synthetic sandbox listing)`, price, portion, ingredients, allergens, actorId, now],
    );
  }
}

export const STOCK_IDS = {
  brownies: '00000000-0000-4000-8000-000000000801',
  maamoul: '00000000-0000-4000-8000-000000000802',
  ghorayeba: '00000000-0000-4000-8000-000000000803',
} as const;

/** One brownie tray, five maamoul boxes and three ghorayeba boxes in the synthetic pilot. */
export async function seedStock(db: Queryable): Promise<void> {
  const { listings, makers } = CATALOG_IDS;
  const fixtures = await db.query(
    `SELECT l.id FROM listings l
     JOIN makers m ON m.id = l.maker_id
     JOIN persons p ON p.id = m.person_id
     JOIN markets mk ON mk.id = l.market_id
     WHERE mk.id = $1 AND mk.name = 'Maryland pilot (sandbox)'
       AND ((l.id IN ($2, $3) AND m.id = $5 AND p.id = $7 AND p.email = 'maker.a@example.test')
         OR (l.id = $4 AND m.id = $6 AND p.id = $8 AND p.email = 'maker.b@example.test'))`,
    [M.pilot, listings.brownies, listings.maamoul, listings.ghorayeba, makers.a, makers.b, P.makerA, P.makerB],
  );
  if (fixtures.rowCount !== 3) throw new Error('Stock fixtures require the synthetic sandbox catalog');

  const rows: [string, string, string, number][] = [
    [STOCK_IDS.brownies, listings.brownies, makers.a, 1],
    [STOCK_IDS.maamoul, listings.maamoul, makers.a, 5],
    [STOCK_IDS.ghorayeba, listings.ghorayeba, makers.b, 3],
  ];
  for (const [stockItemId, listingId, makerId, quantity] of rows) {
    await db.query(
      `WITH created AS (
         INSERT INTO stock_items (id, listing_id, maker_id, on_hand, updated_at) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (id) DO NOTHING RETURNING id, on_hand, updated_at
       )
       INSERT INTO stock_movements (stock_item_id, kind, quantity, reason, at)
       SELECT id, 'batch_add', on_hand, 'synthetic sandbox seed', updated_at FROM created`,
      [stockItemId, listingId, makerId, quantity, '2026-11-19T00:00:00Z'],
    );
  }
}

export async function seedWorld(tx: Tx): Promise<void> {
  await seedPeopleAndMarkets(tx);
  await seedCatalog(tx);
  await seedStock(tx);
}

/**
 * Plan 05 baseline for a seeded sandbox: the approved 3 and 5 order counts, and fixture maker terms that state the platform's
 * right to change them. The fixture makers accept the new terms so that they stay ready. Sandbox text only, not legal terms.
 */
export async function seedTierPolicies(tx: Tx): Promise<void> {
  const published = await tx.query(
    `INSERT INTO agreement_versions (id, market_id, version, body, published_at)
     SELECT v.id, v.market_id, v.version, a.body || $3, '2026-11-18T00:00:01Z'
     FROM (VALUES ('00000000-0000-4000-8000-000000000403'::uuid, $1::uuid, 'sandbox-maker-terms-v1'),
                  ('00000000-0000-4000-8000-000000000404'::uuid, $2::uuid, 'sandbox-maker-terms-uk-v1')) AS v (id, market_id, version)
     JOIN LATERAL (SELECT body FROM agreement_versions WHERE market_id = v.market_id ORDER BY published_at DESC, id DESC LIMIT 1) a ON true
     ON CONFLICT (id) DO NOTHING RETURNING id`,
    [M.pilot, M.london, ' The platform may change the weekly order counts that set commission tiers, worldwide or by country, region or local area. '
      + 'It notifies affected makers of the new counts and when they start. Orders already confirmed keep their terms.'],
  );
  if (published.rowCount) {
    for (const [makerId, personId] of [[CATALOG_IDS.makers.a, P.makerA], [CATALOG_IDS.makers.b, P.makerB]]) {
      const shown = await getMakerGuidance(tx, await getMaker(tx, makerId));
      await acknowledgeGuidance(tx, { personId, grants: [] }, {
        guideEntryIds: shown.guides.map((guide) => guide.id), agreementVersionId: shown.agreement.id,
        guidanceDigest: shown.guidanceDigest, now: new Date('2026-11-19T00:00:00Z'),
      });
    }
  }
  await tx.query(
    `INSERT INTO tier_policies (id, scope_type, scope_id, version, first_threshold, second_threshold, effective_at, timezone, author_id, reason, created_at)
     VALUES ('00000000-0000-4000-8000-000000000901', 'global', 'global', 1, 3, 5, '2026-01-05T00:00:00Z', 'UTC', $1, 'Approved Plan 05 starting counts', $2)
     ON CONFLICT (id) DO NOTHING`,
    [P.founderA, BOOTSTRAP_AT],
  );
}
