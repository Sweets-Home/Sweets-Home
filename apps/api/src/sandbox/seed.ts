import type { Queryable } from '../db/pool';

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
