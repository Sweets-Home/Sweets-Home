import { basketDigest } from '@sah/domain';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withTx, type Pool, type Tx } from '../../src/db/pool';
import { sealPreferences } from '../../src/modules/catalog/allergy-sharing';
import { discover } from '../../src/modules/inventory/discovery';
import { digest } from '../../src/platform/idempotency';
import { accept, api, checkoutOne, drain, placeConfirmedOrder, releaseToMaker, setupPayment, type ApiResponse, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as C, PRIVATE_PICKUP_MARKER, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

const P = SANDBOX_IDS.people;
const MARKET = SANDBOX_IDS.markets.pilot;
const { a: MAKER_A, b: MAKER_B } = C.makers;
const { brownies, maamoul, ghorayeba } = C.listings;
type Row = Record<string, any>;

const CONTAINS = { code: 'contains', en: 'Contains', ar: 'يحتوي على' };
const CROSS = { code: 'possible_cross_contact', en: 'Possible cross-contact', ar: 'احتمال التلامس العرضي' };
const UNKNOWN = { code: 'unknown', en: 'Unknown', ar: 'غير معروف' };

// Synthetic private data. These markers must never leave the customer's own rows and the one read a share allows.
const ALLERGEN = 'zz-lupin-marker';
const NOTE = 'zz-private-note-marker';
const PREFERENCES = { allergens: [ALLERGEN], note: NOTE };

const plain = {
  optionKey: 'plain', label: 'Plain topping (synthetic)', priceMinor: 1800, ingredients: ['semolina', 'dates'],
  allergensDeclared: ['wheat'], crossContact: [] as string[] | null, allergenInfoComplete: true, enabled: true,
  methods: ['pickup'], orderTypes: ['preorder'], workUnits: 1,
};
const pistachio = { ...plain, optionKey: 'pistachio', label: 'Pistachio topping (synthetic)', priceMinor: 2600, allergensDeclared: ['wheat', 'tree nuts'], crossContact: ['sesame'] };

describe('P03-15 discovery, store and allergy consent', () => {
  let sb: Sandbox;
  let db: Pool;
  beforeEach(async () => {
    ({ sb } = await freshWorld());
    db = sb.deps.pool;
  });
  afterEach(async () => { await sb?.app.close(); });

  const call = (who: string | null, method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown, idempotencyKey?: string) =>
    api(sb, who, method, `/v1${url}`, body, { idempotencyKey });
  async function expectStatus(result: Promise<ApiResponse> | ApiResponse, status: number): Promise<Row> {
    const response = await result;
    expect(response.status, JSON.stringify(response.body)).toBe(status);
    return response.body;
  }
  const count = async (sql: string, args: unknown[] = []) => (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`, args)).rows[0].n;

  // --- store copy
  const copy = (story: string) => ({ title: 'Synthetic store', description: 'Synthetic description', story });
  const saveCopy = (locale: string, expectedVersion: number, story: string, who: string | null = P.makerA) =>
    call(who, 'PUT', '/maker/store', { locale, expectedVersion, content: copy(story) });
  const approve = (locale: string, expectedVersion: number, who: string | null = P.makerA, key?: string) =>
    call(who, 'POST', '/maker/store/approve', { locale, expectedVersion }, key);
  const store = (locale: string, makerId: string = MAKER_A, who: string | null = null) => call(who, 'GET', `/stores/${makerId}?locale=${locale}`);

  // --- allergy preferences and shares
  const savePreferences = (who: string | null, expectedVersion: number, preferences: unknown = PREFERENCES, key?: string) =>
    call(who, 'PUT', '/allergy-preferences', { marketId: MARKET, expectedVersion, consent: true, preferences }, key);
  const share = (who: string | null, body: Row, key?: string) => call(who, 'POST', '/allergy-shares', body, key);
  const revoke = (who: string | null, shareId: string) => call(who, 'POST', `/allergy-shares/${shareId}/revoke`, {});
  const erase = (who: string | null) => call(who, 'POST', '/allergy-preferences/erase', {});
  const makerRead = (who: string | null, inquiryId: string) => call(who, 'GET', `/maker/inquiries/${inquiryId}/allergy-share`);
  const inquiry = async (customerId: string = P.buyer1, makerId: string = MAKER_A): Promise<string> => {
    const now = sb.clock.now();
    return (await db.query(
      `INSERT INTO inquiries (maker_id, market_id, customer_id, occasion, portions, reply_due_at, actor_id, created_at)
       VALUES ($1, $2, $3, 'birthday', 12, $4, $3, $5) RETURNING id`,
      [makerId, MARKET, customerId, new Date(+now + 3_600_000), now])).rows[0].id;
  };

  // --- variants and disclosures
  async function publishOptions(listingId: string, options: Row[], fields: Row = { portion: '10 pieces' }): Promise<void> {
    const revised = await expectStatus(call(P.makerA, 'PUT', `/listings/${listingId}`, fields), 200);
    if (options.length) await expectStatus(call(P.makerA, 'PUT', `/listings/${listingId}/options`, { expectedVersion: revised.version, options }), 200);
    await expectStatus(call(P.makerA, 'POST', `/listings/${listingId}/publish`, {}), 200);
  }
  const disclosure = (listingId: string, option?: string, who: string | null = null) =>
    call(who, 'GET', `/listings/${listingId}/disclosure${option ? `?option=${option}` : ''}`);
  const acknowledge = (who: string | null, body: Row, key?: string) => call(who, 'POST', '/disclosure-reads', body, key);
  const readStatus = async (who: string, listingId: string, option?: string) =>
    (await expectStatus(call(who, 'GET', `/disclosure-reads?listingId=${listingId}${option ? `&option=${option}` : ''}`), 200)).acknowledgement;

  // --- discovery
  const search = (filter = '') => expectStatus(call(null, 'GET', `/discovery?marketId=${MARKET}${filter}`), 200);
  const ids = (rows: Row[]) => rows.map((row) => row.listingId);

  /** Run commands against a row another connection holds, and let go only when all of them wait. */
  async function race(lock: (tx: Tx) => Promise<unknown>, run: (() => Promise<ApiResponse>)[], whileWaiting?: () => Promise<unknown>,
    inTurn = false): Promise<ApiResponse[]> {
    const holder = await db.connect();
    try {
      await holder.query('BEGIN');
      await lock(holder);
      const { rows: [{ pid }] } = await holder.query('SELECT pg_backend_pid() AS pid');
      const running = inTurn ? [run[0]()] : run.map((start) => start());
      for (let tries = 0; ; tries += 1) {
        const { rows: [{ n }] } = await db.query(
          `WITH RECURSIVE waiting AS (
             SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))
             UNION SELECT a.pid FROM pg_stat_activity a JOIN waiting w ON w.pid = ANY(pg_blocking_pids(a.pid)) WHERE a.datname = current_database()
           ) SELECT count(*)::int AS n FROM waiting`, [pid]);
        if (n === run.length) break;
        if (inTurn && n === running.length) running.push(run[n]()); // the next starts once those before it wait
        if (tries > 400) throw new Error(`only ${n} of ${run.length} commands reached the lock`);
        await new Promise((resolve) => { setTimeout(resolve, 10); });
      }
      await whileWaiting?.();
      await holder.query('COMMIT');
      return await Promise.all(running);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
  }

  /** Every row of every table as text, except the tables named. */
  async function databaseText(except: string[] = []): Promise<string> {
    const { rows: tables } = await db.query<{ name: string }>(
      `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`);
    let text = '';
    for (const { name } of tables.filter((t) => !except.includes(t.name))) {
      text += (await db.query<{ row: string }>(`SELECT to_jsonb(t)::text AS row FROM "${name}" t`)).rows.map((r) => r.row).join('\n');
    }
    return text;
  }

  describe('approved store copy', () => {
    it('keeps a draft and a superseded or unapproved translation private', async () => {
      const missing = await expectStatus(store('ar'), 200);
      expect(missing).toMatchObject({ makerId: MAKER_A, locale: 'ar', approved: false, copyVersion: null, content: null, availableLocales: [] });
      expect(await expectStatus(saveCopy('en', 0, 'english-one'), 200)).toEqual({ locale: 'en', version: 1, approved: false });
      await expectStatus(saveCopy('ar', 0, 'arabic-draft'), 200);
      expect(await expectStatus(store('ar'), 200)).toEqual(missing); // a waiting draft is not announced

      expect(await expectStatus(approve('en', 1), 200)).toEqual({ published: 1 });
      const english = await expectStatus(store('en'), 200);
      expect(english).toMatchObject({ approved: true, copyVersion: 1, content: copy('english-one'), availableLocales: ['en'] });
      expect(english.canonicalUrl).toBe(`http://localhost:3200/en/stores/${MAKER_A}`);
      const arabic = await expectStatus(store('ar'), 200);
      expect(arabic).toMatchObject({ approved: false, copyVersion: null, content: null, availableLocales: ['en'] });
      expect(JSON.stringify(arabic)).not.toContain('english-one');
      expect(JSON.stringify(arabic)).not.toContain('arabic-draft');

      await expectStatus(saveCopy('en', 1, 'english-two'), 200);
      expect((await expectStatus(store('en'), 200)).content.story).toBe('english-one'); // the edit waits for approval
      await expectStatus(approve('en', 2), 200);
      const replaced = await expectStatus(store('en'), 200);
      expect(replaced).toMatchObject({ copyVersion: 2, content: copy('english-two') });
      expect(JSON.stringify(replaced)).not.toContain('english-one');

      const own = await expectStatus(call(P.makerA, 'GET', '/maker/store'), 200);
      expect(own.locales).toEqual([
        { locale: 'ar', publishedVersion: null, latest: { version: 1, approvedAt: null, content: copy('arabic-draft') } },
        { locale: 'en', publishedVersion: 2, latest: { version: 2, approvedAt: sb.clock.now().toISOString(), content: copy('english-two') } },
      ]);
    });

    it('lets only the owning maker write or approve, and only the exact latest version', async () => {
      await expectStatus(saveCopy('en', 0, 'mine'), 200);
      for (const [who, status] of [[null, 401], [P.buyer1, 404], [P.founderA, 404], [P.support, 404]] as const) {
        await expectStatus(saveCopy('en', 1, 'intruder', who), status);
        await expectStatus(approve('en', 1, who), status);
        await expectStatus(call(who, 'GET', '/maker/store'), status);
      }
      // Another maker acts on their own store only. Nothing in the request can name maker A's.
      expect((await expectStatus(approve('en', 1, P.makerB), 409)).error).toMatchObject({ code: 'store_version_conflict', version: 0 });
      await expectStatus(call(P.makerB, 'POST', '/maker/store/approve', { locale: 'en', expectedVersion: 1, makerId: MAKER_A }), 422);
      expect((await expectStatus(saveCopy('en', 0, 'stale'), 409)).error).toMatchObject({ code: 'store_version_conflict', version: 1 });
      await expectStatus(saveCopy('en', 1, 'newer'), 200);
      expect((await expectStatus(approve('en', 1), 409)).error).toMatchObject({ code: 'store_version_conflict', version: 2 });
      expect((await expectStatus(approve('en', 3), 409)).error).toMatchObject({ code: 'store_version_conflict', version: 2 });
      await expectStatus(saveCopy('fr', 0, 'unsupported language'), 422);
      await expectStatus(call(P.makerA, 'PUT', '/maker/store', { locale: 'en', expectedVersion: 2, content: copy('bad \u0000') }), 422);
      expect((await expectStatus(store('en'), 200)).approved).toBe(false);
      expect(await count('store_publications')).toBe(0);
    });

    it('records one approval when two race, and never publishes a version a racing edit replaced', async () => {
      await expectStatus(saveCopy('en', 0, 'one'), 200);
      const lock = (tx: Tx) => tx.query('SELECT id FROM makers WHERE id = $1 FOR UPDATE', [MAKER_A]);
      const both = await race(lock, [() => approve('en', 1), () => approve('en', 1)]);
      expect(both.map((r) => [r.status, r.body])).toEqual([[200, { published: 1 }], [200, { published: 1 }]]);
      expect(await count(`audit_events WHERE action = 'store.approved'`)).toBe(1);
      expect(await count('store_publications')).toBe(1);

      await expectStatus(saveCopy('en', 1, 'two'), 200);
      const [approved, edited] = await race(lock, [() => approve('en', 2), () => saveCopy('en', 2, 'three')]);
      expect(edited.status).toBe(200);
      const live = await expectStatus(store('en'), 200);
      if (approved.status === 200) expect(live).toMatchObject({ copyVersion: 2, content: copy('two') });
      else {
        expect(approved.body.error).toMatchObject({ code: 'store_version_conflict', version: 3 });
        expect(live).toMatchObject({ copyVersion: 1, content: copy('one') });
      }
      expect(JSON.stringify(live)).not.toContain('three');
    });

    it('replays an approval and refuses the same key for another request', async () => {
      await expectStatus(saveCopy('en', 0, 'one'), 200);
      const key = randomUUID();
      await expectStatus(approve('en', 1, P.makerA, key), 200);
      const again = await approve('en', 1, P.makerA, key);
      expect(again).toMatchObject({ status: 200, body: { published: 1 } });
      expect(again.headers['idempotent-replayed']).toBe('true');
      expect((await expectStatus(approve('ar', 1, P.makerA, key), 409)).error.code).toBe('idempotency_key_reused');
    });

    it('answers drafts, restricted makers, closed markets and unknown stores the same way, and lists only public listings', async () => {
      await expectStatus(saveCopy('en', 0, 'one'), 200);
      await expectStatus(approve('en', 1), 200);
      const open = await store('en');
      expect(open.headers['cache-control']).toBe('no-store');
      expect(ids(open.body.listings)).toEqual([brownies, maamoul]);
      expect((await store('en', MAKER_A, P.makerA)).body).toEqual(open.body);
      for (const hidden of [PRIVATE_PICKUP_MARKER, '1 Synthetic Way', P.makerA, 'maker.a@example.test', '/r/']) expect(JSON.stringify(open.body)).not.toContain(hidden);
      await db.query(`UPDATE listings SET status = 'paused' WHERE id = $1`, [brownies]);
      expect(ids((await expectStatus(store('en'), 200)).listings)).toEqual([maamoul]);

      const unknown = await store('en', randomUUID());
      expect(unknown).toMatchObject({ status: 404, body: { error: { code: 'store_not_found' } } });
      for (const status of ['restricted', 'draft']) {
        await db.query('UPDATE makers SET status = $1 WHERE id = $2', [status, MAKER_A]);
        expect((await store('en')).body).toEqual(unknown.body);
      }
      await db.query(`UPDATE makers SET status = 'active' WHERE id = $1`, [MAKER_A]);
      await db.query('UPDATE markets SET browsing_enabled = false WHERE id = $1', [MARKET]);
      expect((await store('en')).body).toEqual(unknown.body);
      await expectStatus(call(null, 'GET', `/stores/${MAKER_B}`), 422); // the language is always stated
    });

    it('opens the right store from its QR link and leaves existing attribution alone', async () => {
      const linkOf = async (who: string) => new URL((await expectStatus(call(who, 'POST', '/maker/referral-links', { purpose: 'storefront' }), 201)).shareUrl).pathname.split('/').at(-1)!;
      const [linkA, linkB] = [await linkOf(P.makerA), await linkOf(P.makerB)];
      const first = await expectStatus(call(null, 'POST', '/referrals/resolve', { linkToken: linkA }), 200);
      const contexts = async () => (await db.query('SELECT * FROM referral_contexts ORDER BY id')).rows;
      const before = await contexts();
      expect(before).toHaveLength(1);

      sb.clock.advance(60_000);
      for (const [maker, locale] of [[MAKER_A, 'en'], [MAKER_A, 'ar'], [MAKER_B, 'en'], [MAKER_B, 'ar']]) {
        const opened = await store(locale, maker);
        expect(opened.body).toMatchObject({ makerId: maker, locale });
        expect(JSON.stringify(opened.body)).not.toContain(linkB);
      }
      await expectStatus(store('en', MAKER_B, P.buyer1), 200);
      expect(await contexts()).toEqual(before);
      const second = await expectStatus(call(null, 'POST', '/referrals/resolve', { linkToken: linkB, contextId: first.contextId }), 200);
      expect(second).toEqual(first); // the first maker and the original window still stand
      expect(await count('customer_acquisitions')).toBe(0);
    });
  });

  describe('disclosures', () => {
    it('labels declared allergens, possible cross-contact and unknown distinctly, and never shows unknown as none', async () => {
      await publishOptions(maamoul, [plain, pistachio,
        { ...plain, optionKey: 'mystery', crossContact: null, allergenInfoComplete: false },
        { ...plain, optionKey: 'unanswered', allergensDeclared: [], crossContact: [], allergenInfoComplete: false },
        { ...plain, optionKey: 'off', enabled: false }]);
      const base = await disclosure(maamoul);
      expect(base.headers['cache-control']).toBe('no-store');
      expect(base.body.disclosure).toEqual({
        contains: { label: CONTAINS, state: 'declared', allergens: ['milk', 'wheat'] },
        crossContact: { label: CROSS, state: 'declared', allergens: ['sesame'] },
        unknown: { label: UNKNOWN, applies: false, about: [] },
      });
      // A variant's allergens add to its listing's: it leaves out milk and sesame, and both still show.
      expect((await disclosure(maamoul, 'plain')).body.disclosure).toEqual(base.body.disclosure);
      expect((await disclosure(maamoul, 'pistachio')).body.disclosure.contains.allergens).toEqual(['milk', 'tree nuts', 'wheat']);
      expect((await disclosure(maamoul, 'mystery')).body.disclosure).toEqual({
        contains: { label: CONTAINS, state: 'declared', allergens: ['milk', 'wheat'] },
        crossContact: { label: CROSS, state: 'declared', allergens: ['sesame'] },
        unknown: { label: UNKNOWN, applies: true, about: ['contains', 'crossContact'] },
      });
      // An unfinished answer with empty lists is not a declaration of absence.
      expect((await disclosure(maamoul, 'unanswered')).body.disclosure).toMatchObject({
        contains: { state: 'declared', allergens: ['milk', 'wheat'] }, crossContact: { state: 'declared', allergens: ['sesame'] },
        unknown: { applies: true, about: ['contains', 'crossContact'] },
      });
      for (const option of ['off', 'nothing']) expect((await expectStatus(disclosure(maamoul, option), 422)).error.code).toBe('option_unavailable');
      await expectStatus(disclosure(randomUUID()), 404);
      await db.query(`UPDATE makers SET status = 'restricted' WHERE id = $1`, [MAKER_A]);
      expect((await disclosure(maamoul)).body).toEqual((await disclosure(randomUUID())).body);
    });

    it('repeats the warning when a topping goes from declared absence to unknown, and records a new acknowledgement', async () => {
      await publishOptions(maamoul, [plain, pistachio]);
      const before = await expectStatus(disclosure(maamoul, 'plain'), 200);
      expect(await readStatus(P.buyer1, maamoul, 'plain')).toEqual({ required: true, reason: 'not_acknowledged', readAt: null });
      const body = { listingId: maamoul, optionKey: 'plain', termsDigest: before.termsDigest };
      const read = await expectStatus(acknowledge(P.buyer1, body), 201);
      expect(read).toMatchObject({ selectionDigest: before.selectionDigest, termsDigest: before.termsDigest, readAt: sb.clock.now().toISOString() });
      expect(await expectStatus(acknowledge(P.buyer1, body), 200)).toEqual(read); // read once, however often it is confirmed
      expect(await readStatus(P.buyer1, maamoul, 'plain')).toEqual({ required: false, reason: null, readAt: read.readAt });
      expect((await readStatus(P.buyer1, maamoul, 'pistachio')).required).toBe(true); // another topping is another selection
      expect((await readStatus(P.buyer1, maamoul)).required).toBe(true);
      expect((await readStatus(P.buyer2, maamoul, 'plain')).required).toBe(true);

      await publishOptions(maamoul, [{ ...plain, label: 'Renamed topping', priceMinor: 1900 }, pistachio]);
      expect((await readStatus(P.buyer1, maamoul, 'plain')).required).toBe(false); // nothing about the food changed

      await publishOptions(maamoul, [{ ...plain, crossContact: null, allergenInfoComplete: false }, pistachio]);
      expect(await readStatus(P.buyer1, maamoul, 'plain')).toEqual({ required: true, reason: 'disclosure_changed', readAt: null });
      const changed = (await expectStatus(acknowledge(P.buyer1, body), 409)).error;
      expect(changed).toMatchObject({ code: 'disclosure_changed', current: { disclosure: { crossContact: { label: CROSS, state: 'declared', allergens: ['sesame'] }, unknown: { label: UNKNOWN, applies: true } } } });
      expect(changed.current.selectionDigest).toBe(before.selectionDigest);
      expect(changed.current.termsDigest).not.toBe(before.termsDigest);
      await expectStatus(acknowledge(P.buyer1, { ...body, termsDigest: changed.current.termsDigest }), 201);
      expect((await readStatus(P.buyer1, maamoul, 'plain')).required).toBe(false);

      // Changing back is a change too: the earlier reading does not come back to life.
      await publishOptions(maamoul, [plain, pistachio]);
      expect(await readStatus(P.buyer1, maamoul, 'plain')).toMatchObject({ required: true, reason: 'disclosure_changed' });
      expect(await count('disclosure_reads')).toBe(2);
      const { rows: [row] } = await db.query('SELECT * FROM disclosure_reads ORDER BY read_at, created_at LIMIT 1');
      expect(row).toMatchObject({ actor_id: P.buyer1, market_id: MARKET, selection: { listingId: maamoul, optionKey: 'plain' } });
      expect(row.selection_digest).toBe(digest(row.selection));
    });

    it('adds a variant\'s allergens to its listing\'s, and asks again when the listing changes', async () => {
      const unfinished = { ...plain, optionKey: 'unfinished', allergensDeclared: [], allergenInfoComplete: false };
      await publishOptions(maamoul, [plain, unfinished, { ...plain, optionKey: 'unanswered', crossContact: null, allergenInfoComplete: false }], { crossContact: [] });
      // None is declared only when both sides finished and both are empty.
      expect((await disclosure(maamoul, 'plain')).body.disclosure.crossContact).toEqual({ label: CROSS, state: 'none_declared', allergens: [] });
      for (const option of ['unfinished', 'unanswered']) {
        expect((await disclosure(maamoul, option)).body.disclosure).toMatchObject({ crossContact: { state: 'unknown', allergens: null }, unknown: { applies: true, about: ['contains', 'crossContact'] } });
      }
      const nutty = { ...pistachio, allergensDeclared: ['Wheat', 'tree nuts'], crossContact: ['egg'] };
      await publishOptions(maamoul, [nutty], { crossContact: ['sesame'] });
      const shown = await expectStatus(disclosure(maamoul, 'pistachio'), 200);
      expect(shown.disclosure.contains.allergens).toEqual(['milk', 'tree nuts', 'wheat']); // one entry per allergen, whatever its letter case
      expect(shown.disclosure.crossContact.allergens).toEqual(['egg', 'sesame']);
      await expectStatus(acknowledge(P.buyer1, { listingId: maamoul, optionKey: 'pistachio', termsDigest: shown.termsDigest }), 201);

      await publishOptions(maamoul, [nutty], { allergensDeclared: ['wheat', 'milk', 'peanut', 'egg'] });
      expect(await readStatus(P.buyer1, maamoul, 'pistachio')).toMatchObject({ required: true, reason: 'disclosure_changed' });
      const changed = await expectStatus(disclosure(maamoul, 'pistachio'), 200);
      expect(changed.disclosure.contains.allergens).toEqual(['egg', 'milk', 'peanut', 'tree nuts', 'wheat']);
      expect(changed.listingIngredients).toEqual(['semolina', 'dates', 'butter', 'orange blossom water']);
      expect((await disclosure(maamoul)).body.listingIngredients).toBeNull();
    });

    it('asks again when the listing itself changes and then changes back', async () => {
      const first = await expectStatus(disclosure(brownies), 200);
      await expectStatus(acknowledge(P.buyer1, { listingId: brownies, termsDigest: first.termsDigest }), 201);
      await publishOptions(brownies, [], { title: 'Brownie tray renamed' });
      expect((await readStatus(P.buyer1, brownies)).required).toBe(false);
      await publishOptions(brownies, [], { crossContact: ['sesame', 'peanut'] });
      expect(await readStatus(P.buyer1, brownies)).toMatchObject({ required: true, reason: 'disclosure_changed' });
      await publishOptions(brownies, [], { crossContact: ['sesame'] });
      expect(await readStatus(P.buyer1, brownies)).toMatchObject({ required: true, reason: 'disclosure_changed' });
    });

    it('takes no digest on trust, records nothing for a guest and cannot acknowledge past a racing change', async () => {
      await publishOptions(maamoul, [plain, pistachio]);
      const shown = await expectStatus(disclosure(maamoul, 'plain'), 200);
      const body = { listingId: maamoul, optionKey: 'plain', termsDigest: shown.termsDigest };
      await expectStatus(acknowledge(null, body), 401);
      await expectStatus(acknowledge(P.buyer1, { ...body, termsDigest: 'f'.repeat(64) }), 409);
      await expectStatus(acknowledge(P.buyer1, { ...body, selectionDigest: 'f'.repeat(64) }), 422);
      await expectStatus(acknowledge(P.buyer1, { ...body, optionKey: 'pistachio' }), 409); // the digest shown for another topping
      expect(await count('disclosure_reads')).toBe(0);

      const revised = await expectStatus(call(P.makerA, 'PUT', `/listings/${maamoul}`, { portion: '9 pieces' }), 200);
      await expectStatus(call(P.makerA, 'PUT', `/listings/${maamoul}/options`, { expectedVersion: revised.version, options: [{ ...plain, crossContact: null, allergenInfoComplete: false }] }), 200);
      const [read] = await race(async (tx) => {
        await tx.query('SELECT id FROM listings WHERE id = $1 FOR UPDATE', [maamoul]);
        await tx.query('UPDATE listings SET published_version = current_version WHERE id = $1', [maamoul]);
      }, [() => acknowledge(P.buyer1, body)]);
      expect(read).toMatchObject({ status: 409, body: { error: { code: 'disclosure_changed' } } });
      expect(await count('disclosure_reads')).toBe(0);

      const now = await expectStatus(disclosure(maamoul, 'plain'), 200);
      const key = randomUUID();
      const current = { ...body, termsDigest: now.termsDigest };
      const once = await expectStatus(acknowledge(P.buyer1, current, key), 201);
      const replay = await acknowledge(P.buyer1, current, key);
      expect(replay).toMatchObject({ status: 201, body: once });
      expect((await expectStatus(acknowledge(P.buyer1, body, key), 409)).error.code).toBe('idempotency_key_reused');
    });
  });

  describe('allergy preferences and sharing', () => {
    it('saves only with consent, versions each save and shows it only to its owner', async () => {
      expect(await expectStatus(call(P.buyer1, 'GET', '/allergy-preferences'), 200)).toEqual({ version: 0, preferences: null, consentedAt: null, erasedAt: null });
      for (const body of [
        { marketId: MARKET, expectedVersion: 0, preferences: PREFERENCES },
        { marketId: MARKET, expectedVersion: 0, consent: false, preferences: PREFERENCES },
        { marketId: MARKET, expectedVersion: 0, consent: true, preferences: { allergens: [] } },
        { marketId: MARKET, expectedVersion: 0, consent: true, preferences: { allergens: [`${ALLERGEN}\u0000`] } },
        { marketId: MARKET, expectedVersion: 0, consent: true, preferences: { allergens: ['x'], [ALLERGEN]: true } },
      ]) {
        const refused = await expectStatus(call(P.buyer1, 'PUT', '/allergy-preferences', body), 422);
        expect(JSON.stringify(refused)).not.toContain(ALLERGEN); // an error never repeats what was typed
      }
      await expectStatus(savePreferences(null, 0), 401);
      expect(await count('allergy_preferences')).toBe(0);

      expect(await expectStatus(savePreferences(P.buyer1, 0), 200)).toEqual({ version: 1 });
      expect((await expectStatus(savePreferences(P.buyer1, 0), 409)).error).toMatchObject({ code: 'allergy_preference_version_conflict', version: 1 });
      expect(await expectStatus(savePreferences(P.buyer1, 1, { allergens: ['milk', 'milk'], note: null }), 200)).toEqual({ version: 2 });
      const mine = await call(P.buyer1, 'GET', '/allergy-preferences');
      expect(mine.headers['cache-control']).toBe('no-store');
      expect(mine.body).toEqual({ version: 2, preferences: { allergens: ['milk'], note: null }, consentedAt: sb.clock.now().toISOString(), erasedAt: null });
      for (const who of [P.buyer2, P.makerA, P.founderA, P.support]) {
        expect((await expectStatus(call(who, 'GET', '/allergy-preferences'), 200)).version).toBe(0); // their own, which is empty
        await expectStatus(call(who, 'GET', `/allergy-preferences?customerId=${P.buyer1}`), 422);
      }
      await expectStatus(call(null, 'GET', '/allergy-preferences'), 401);
    });

    it('shares one version with one maker for one inquiry, and refuses everyone else', async () => {
      await expectStatus(savePreferences(P.buyer1, 0), 200);
      const target = await inquiry();
      const other = await inquiry();
      const withB = await inquiry(P.buyer1, MAKER_B);
      await expectStatus(makerRead(P.makerA, target), 404); // saving shares nothing
      const body = { inquiryId: target, makerId: MAKER_A, preferenceVersion: 1 };
      const { shareId, ...rest } = await expectStatus(share(P.buyer1, body), 201);
      expect(rest).toEqual({});
      const read = await makerRead(P.makerA, target);
      expect(read.headers['cache-control']).toBe('no-store');
      expect(read.body).toEqual({ shareId, preferenceVersion: 1, preferences: PREFERENCES, consentedAt: sb.clock.now().toISOString() });

      const missing = await makerRead(P.makerA, randomUUID());
      expect(missing).toMatchObject({ status: 404, body: { error: { code: 'allergy_share_not_found' } } });
      expect((await makerRead(P.makerA, other)).body).toEqual(missing.body); // another inquiry with the same maker
      expect((await makerRead(P.makerB, target)).body).toEqual(missing.body);
      expect((await makerRead(P.makerB, withB)).body).toEqual(missing.body);
      expect((await makerRead(null, target)).status).toBe(401);
      for (const who of [P.buyer1, P.buyer2, P.support, P.founderA, P.founderB]) expect((await makerRead(who, target)).status).toBe(404);

      // Only the customer can share, and only their own inquiry with its own maker.
      const refused = await expectStatus(share(P.buyer1, { ...body, inquiryId: randomUUID() }), 404);
      expect(await expectStatus(share(P.buyer1, { ...body, makerId: MAKER_B }), 404)).toEqual(refused);
      await expectStatus(savePreferences(P.buyer2, 0, { allergens: ['milk'] }), 200);
      expect(await expectStatus(share(P.buyer2, body), 404)).toEqual(refused);
      await expectStatus(share(P.makerA, body), 404);
      await expectStatus(share(P.support, body), 404);
      await expectStatus(share(null, body), 401);
      await expectStatus(share(P.buyer1, { makerId: MAKER_A, preferenceVersion: 1 }), 422);
      await expectStatus(share(P.buyer1, { ...body, orderId: randomUUID() }), 422);
      expect((await expectStatus(share(P.buyer1, { ...body, preferenceVersion: 2 }), 409)).error).toMatchObject({ code: 'allergy_preference_version_conflict', version: 1 });

      const list = await expectStatus(call(P.buyer1, 'GET', '/allergy-shares'), 200);
      expect(list.shares).toEqual([{ shareId, makerId: MAKER_A, inquiryId: target, orderId: null, preferenceVersion: 1, consentedAt: read.body.consentedAt, revokedAt: null,
        accessEndsAt: new Date(+sb.clock.now() + 30 * 86_400_000).toISOString() }]);
      expect((await expectStatus(call(P.buyer2, 'GET', '/allergy-shares'), 200)).shares).toEqual([]);
    });

    it('keeps the shared version until the customer shares a newer one, then only the newer is readable', async () => {
      await expectStatus(savePreferences(P.buyer1, 0), 200);
      const target = await inquiry();
      const body = { inquiryId: target, makerId: MAKER_A };
      const first = await expectStatus(share(P.buyer1, { ...body, preferenceVersion: 1 }), 201);
      expect(await expectStatus(share(P.buyer1, { ...body, preferenceVersion: 1 }), 200)).toEqual(first);
      await expectStatus(savePreferences(P.buyer1, 1, { allergens: ['milk'], note: null }), 200);
      expect((await makerRead(P.makerA, target)).body).toMatchObject({ preferenceVersion: 1, preferences: PREFERENCES });
      const second = await expectStatus(share(P.buyer1, { ...body, preferenceVersion: 2 }), 201);
      expect(second.shareId).not.toBe(first.shareId);
      const read = await makerRead(P.makerA, target);
      expect(read.body).toMatchObject({ shareId: second.shareId, preferenceVersion: 2 });
      expect(JSON.stringify(read.body)).not.toContain(ALLERGEN);
      expect(await count('allergy_shares WHERE revoked_at IS NULL')).toBe(1);
    });

    it('ends access on revocation, and a replayed share does not bring it back', async () => {
      await expectStatus(savePreferences(P.buyer1, 0), 200);
      const target = await inquiry();
      const body = { inquiryId: target, makerId: MAKER_A, preferenceVersion: 1 };
      const key = randomUUID();
      const granted = await expectStatus(share(P.buyer1, body, key), 201);
      for (const [who, status] of [[null, 401], [P.buyer2, 404], [P.makerA, 404], [P.support, 404]] as const) await expectStatus(revoke(who, granted.shareId), status);
      expect((await makerRead(P.makerA, target)).status).toBe(200);
      const revoked = await expectStatus(revoke(P.buyer1, granted.shareId), 200);
      expect(revoked).toEqual({ shareId: granted.shareId, revokedAt: sb.clock.now().toISOString() });
      sb.clock.advance(1000);
      expect(await expectStatus(revoke(P.buyer1, granted.shareId), 200)).toEqual(revoked);
      expect((await makerRead(P.makerA, target)).status).toBe(404);

      const replay = await share(P.buyer1, body, key);
      expect(replay).toMatchObject({ status: 201, body: granted });
      expect(replay.headers['idempotent-replayed']).toBe('true');
      expect((await makerRead(P.makerA, target)).status).toBe(404);
      expect((await expectStatus(share(P.buyer1, { ...body, inquiryId: await inquiry() }, key), 409)).error.code).toBe('idempotency_key_reused');
      expect(await count('allergy_shares WHERE revoked_at IS NULL')).toBe(0);
    });

    it('erases every version, ends every share and leaves the content nowhere in the database', async () => {
      const key = randomUUID();
      await expectStatus(savePreferences(P.buyer1, 0, PREFERENCES, key), 200);
      expect((await savePreferences(P.buyer1, 0, PREFERENCES, key)).headers['idempotent-replayed']).toBe('true');
      expect((await expectStatus(savePreferences(P.buyer1, 0, { allergens: ['milk'] }, key), 409)).error.code).toBe('idempotency_key_reused');
      const target = await inquiry();
      await expectStatus(share(P.buyer1, { inquiryId: target, makerId: MAKER_A, preferenceVersion: 1 }), 201);
      await expectStatus(makerRead(P.makerA, target), 200);
      await expectStatus(savePreferences(P.buyer1, 1, { ...PREFERENCES, note: null }), 200);

      // Receipts, audit rows and every other table hold no content, and no plain digest a list of allergens could be tried against.
      const elsewhere = await databaseText(['allergy_preferences']);
      expect(elsewhere).not.toContain(ALLERGEN);
      expect(elsewhere).not.toContain(NOTE);
      const sent = { marketId: MARKET, expectedVersion: 0, consent: true, preferences: PREFERENCES };
      for (const guess of [{ params: {}, body: sent }, sent, PREFERENCES, [ALLERGEN], ALLERGEN]) expect(elsewhere).not.toContain(digest(guess));
      // The receipt's digest can only be recomputed with the server's secret, so trying likely allergens against it finds nothing.
      const { rows: [receipt] } = await db.query(`SELECT body_digest, response FROM commands WHERE verb = 'allergy_preference.save' AND idempotency_key = $1`, [key]);
      const secret = sb.deps.config.DEV_TOKEN_SECRET;
      const digestWith = (used: string) => digest({ params: {}, body: { marketId: MARKET, expectedVersion: 0, consent: true, sealed: sealPreferences(used, P.buyer1, PREFERENCES) } });
      expect(receipt).toEqual({ body_digest: digestWith(secret), response: { version: 1 } });
      expect(digestWith(`${secret}x`)).not.toBe(digestWith(secret));

      await expectStatus(erase(null), 401);
      await expectStatus(erase(P.buyer2), 200);
      expect((await makerRead(P.makerA, target)).status).toBe(200); // another person's erasure touches only their own
      expect(await expectStatus(erase(P.buyer1), 200)).toEqual({ version: 2, erased: true });
      expect(await expectStatus(erase(P.buyer1), 200)).toEqual({ version: 2, erased: true });
      expect((await makerRead(P.makerA, target)).status).toBe(404);
      const everything = await databaseText();
      expect(everything).not.toContain(ALLERGEN);
      expect(everything).not.toContain(NOTE);
      expect(await count('allergy_shares WHERE revoked_at IS NULL')).toBe(0);
      expect(await count(`audit_events WHERE action = 'allergy_share.revoked'`)).toBe(1);
      expect(await count(`audit_events WHERE action = 'allergy_preference.erased'`)).toBe(2);
      expect(await expectStatus(call(P.buyer1, 'GET', '/allergy-preferences'), 200)).toEqual({ version: 2, preferences: null, consentedAt: null, erasedAt: sb.clock.now().toISOString() });
      expect((await expectStatus(share(P.buyer1, { inquiryId: target, makerId: MAKER_A, preferenceVersion: 2 }), 409)).error.code).toBe('allergy_preference_erased');
      expect(await expectStatus(savePreferences(P.buyer1, 2, { allergens: ['milk'] }), 200)).toEqual({ version: 3 });
      expect((await makerRead(P.makerA, target)).status).toBe(404);
    });

    it('settles a share racing its revocation or an erasure without leaving hidden access', async () => {
      await expectStatus(savePreferences(P.buyer1, 0), 200);
      const target = await inquiry();
      const body = { inquiryId: target, makerId: MAKER_A };
      const old = await expectStatus(share(P.buyer1, { ...body, preferenceVersion: 1 }), 201);
      const lock = (tx: Tx) => tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`allergy:${P.buyer1}`]);

      const [again, revoked] = await race(lock, [() => share(P.buyer1, { ...body, preferenceVersion: 1 }), () => revoke(P.buyer1, old.shareId)]);
      expect(revoked.status).toBe(200);
      // Shared first: the live share came back and was then revoked. Revoked first: the later request is a new consent.
      const read = await makerRead(P.makerA, target);
      if (again.status === 200) expect(read.status).toBe(404);
      else {
        expect(again.status).toBe(201);
        expect(read.body.shareId).toBe(again.body.shareId);
        expect(again.body.shareId).not.toBe(old.shareId);
      }

      const [shared, erased] = await race(lock, [() => share(P.buyer1, { ...body, preferenceVersion: 1 }), () => erase(P.buyer1)]);
      expect(erased.status).toBe(200);
      if (shared.status >= 400) expect(shared.body.error.code).toBe('allergy_preference_erased');
      expect((await makerRead(P.makerA, target)).status).toBe(404); // whichever came first
      expect(await count('allergy_shares WHERE revoked_at IS NULL')).toBe(0);

      const both = await race(lock, [() => savePreferences(P.buyer1, 1, { allergens: ['milk'] }), () => savePreferences(P.buyer1, 1, { allergens: ['egg'] })]);
      expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    });

    /** An order of buyer 1 with maker A that this inquiry has become, as the quote ticket will link them on confirmation. */
    const convert = async (inquiryId: string): Promise<string> => {
      await setupPayment(sb, P.buyer1);
      const orderId = await placeConfirmedOrder(sb, P.buyer1, { makerId: MAKER_A, makerPersonId: P.makerA, listingVersionId: C.versions.maamoul, expectedTotalMinor: 1908 });
      await db.query('UPDATE inquiries SET seller_order_id = $2 WHERE id = $1', [inquiryId, orderId]);
      return orderId;
    };
    const finish = (orderId: string) => db.query(`UPDATE seller_orders SET status = 'completed', completed_at = $2, terminal_at = $2 WHERE id = $1`, [orderId, sb.clock.now()]);
    const say = (who: string, inquiryId: string) => expectStatus(call(who, 'POST', `/inquiries/${inquiryId}/messages`, { clientMessageId: randomUUID(), text: 'Synthetic message' }), 201);
    const DAY = 86_400_000;
    const readable = async (inquiryId: string) => (await makerRead(P.makerA, inquiryId)).status === 200;

    it('refuses a share for a closed order on both paths, and takes the order lock before the inquiry', async () => {
      await expectStatus(savePreferences(P.buyer1, 0), 200);
      const target = await inquiry();
      const orderId = await convert(target);
      const body = { inquiryId: target, makerId: MAKER_A, preferenceVersion: 1 };
      const [raced] = await race(async (tx) => {
        await tx.query('SELECT id FROM seller_orders WHERE id = $1 FOR UPDATE', [orderId]);
        await tx.query(`UPDATE seller_orders SET status = 'completed', completed_at = $2, terminal_at = $2 WHERE id = $1`, [orderId, sb.clock.now()]);
      }, [() => share(P.buyer1, body)], () => db.query('SELECT id FROM inquiries WHERE id = $1 FOR UPDATE NOWAIT', [target])); // still free
      expect(raced).toMatchObject({ status: 409, body: { error: { code: 'order_closed' } } });
      expect((await expectStatus(share(P.buyer1, { orderId, makerId: MAKER_A, preferenceVersion: 1 }), 409)).error.code).toBe('order_closed');
      expect((await expectStatus(share(P.buyer1, body), 409)).error.code).toBe('order_closed');
      expect(await readable(target)).toBe(false);
      expect(await count('allergy_shares')).toBe(0);

      const second = await inquiry();
      const spare = await placeConfirmedOrder(sb, P.buyer1, { makerId: MAKER_A, makerPersonId: P.makerA, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120 });
      const [converted] = await race((tx) => tx.query('UPDATE inquiries SET seller_order_id = $2 WHERE id = $1', [second, spare]),
        [() => share(P.buyer1, { ...body, inquiryId: second })]);
      expect(converted).toMatchObject({ status: 409, body: { error: { code: 'inquiry_converted' } } });
    });

    it('ends a maker\'s access 30 days after the order closes, whichever way it was shared', async () => {
      await expectStatus(savePreferences(P.buyer1, 0), 200);
      const target = await inquiry();
      await expectStatus(share(P.buyer1, { inquiryId: target, makerId: MAKER_A, preferenceVersion: 1 }), 201);
      const orderId = await convert(target);
      // One conversation, one share: sharing through the order replaces the share made on its inquiry (P03-05).
      await expectStatus(share(P.buyer1, { orderId, makerId: MAKER_A, preferenceVersion: 1 }), 201);
      expect(await count('allergy_shares WHERE revoked_at IS NULL')).toBe(1);
      const viaOrder = async () => (await call(P.makerA, 'GET', `/maker/orders/${orderId}/allergy-share`)).status === 200;
      sb.clock.advance(45 * DAY); // an open order keeps access, however quiet the conversation is
      expect([await readable(target), await viaOrder()]).toEqual([true, true]);
      await finish(orderId);
      const endsAt = new Date(+sb.clock.now() + 30 * DAY).toISOString();
      expect((await expectStatus(call(P.buyer1, 'GET', '/allergy-shares'), 200)).shares.filter((row: Row) => row.revokedAt === null).map((row: Row) => row.accessEndsAt)).toEqual([endsAt]);
      sb.clock.advance(30 * DAY - 1);
      expect([await readable(target), await viaOrder()]).toEqual([true, true]);
      sb.clock.advance(1); // exactly 30 days: ended
      expect([await readable(target), await viaOrder()]).toEqual([false, false]);
      expect((await makerRead(P.makerA, target)).body).toEqual((await makerRead(P.makerA, randomUUID())).body);
    });

    it('never lets a maker\'s own messages extend access, whether or not the customer has written', async () => {
      await expectStatus(savePreferences(P.buyer1, 0), 200);
      const target = await inquiry();
      const body = { inquiryId: target, makerId: MAKER_A, preferenceVersion: 1 };
      const endsAt = async () => (await expectStatus(call(P.buyer1, 'GET', '/allergy-shares'), 200)).shares[0].accessEndsAt;
      const inDays = (days: number) => new Date(+sb.clock.now() + days * DAY).toISOString();
      await expectStatus(share(P.buyer1, body), 201);
      const fromInquiry = inDays(30);
      sb.clock.advance(20 * DAY);
      await say(P.makerA, target);
      expect(await endsAt()).toBe(fromInquiry);
      await say(P.buyer1, target); // the same instant as the maker's: the customer's counts
      const fromCustomer = inDays(30);
      expect(await endsAt()).toBe(fromCustomer);
      sb.clock.advance(29 * DAY);
      await say(P.makerA, target);
      expect(await endsAt()).toBe(fromCustomer);
      sb.clock.advance(DAY - 1);
      expect(await readable(target)).toBe(true);
      sb.clock.advance(1);
      await say(P.makerA, target);
      await say(P.buyer1, target); // both at the instant it ends: too late to extend
      expect(await readable(target)).toBe(false);
      expect(await endsAt()).toBe(fromCustomer);

      const quiet = await inquiry(P.buyer1, MAKER_A);
      await expectStatus(share(P.buyer1, { ...body, inquiryId: quiet }), 201);
      for (let i = 0; i < 2; i += 1) { sb.clock.advance(29 * DAY); await say(P.makerA, quiet); }
      expect(await readable(quiet)).toBe(false);
      const refused = (await expectStatus(share(P.buyer1, { ...body, inquiryId: quiet }), 409)).error;
      expect(refused).toMatchObject({ code: 'inquiry_inactive', nextStep: 'send_message' });
    });

    it('ends access 30 days after the customer\'s last message on an inquiry, and a later message does not bring it back', async () => {
      await expectStatus(savePreferences(P.buyer1, 0), 200);
      const target = await inquiry();
      const body = { inquiryId: target, makerId: MAKER_A, preferenceVersion: 1 };
      const first = await expectStatus(share(P.buyer1, body), 201);
      sb.clock.advance(30 * DAY - 1); // no messages: counted from the inquiry itself
      expect(await readable(target)).toBe(true);
      await say(P.buyer1, target);
      sb.clock.advance(30 * DAY - 1);
      expect(await readable(target)).toBe(true);
      sb.clock.advance(1);
      expect(await readable(target)).toBe(false);

      await say(P.makerA, target); // a maker cannot reopen what has ended by writing, for themselves or for a new share
      expect(await readable(target)).toBe(false);
      expect((await expectStatus(share(P.buyer1, body), 409)).error).toMatchObject({ code: 'inquiry_inactive', nextStep: 'send_message' });
      await say(P.buyer1, target); // the customer's message alone does not bring it back either
      expect(await readable(target)).toBe(false);
      const again = await expectStatus(share(P.buyer1, body), 201); // it makes sharing again possible
      expect(again.shareId).not.toBe(first.shareId);
      expect(await readable(target)).toBe(true);
      expect(await count('allergy_shares WHERE revoked_at IS NULL')).toBe(1);

      sb.clock.advance(30 * DAY);
      expect(await readable(target)).toBe(false);
      await convert(target);
      expect(await readable(target)).toBe(false); // nor does becoming an order afterwards
      await expectStatus(share(P.buyer1, body), 201);
      sb.clock.advance(31 * DAY);
      expect(await readable(target)).toBe(true); // shared on the open order
    });

    it('shares with an order only after the maker may see it, and not once it is over', async () => {
      await setupPayment(sb, P.buyer1);
      const item = { makerId: MAKER_A, listingVersionId: C.versions.maamoul, expectedTotalMinor: 1908 };
      const placed = await checkoutOne(sb, P.buyer1, item);
      const orderId = placed.body.orders[0].sellerOrderId as string;
      await expectStatus(savePreferences(P.buyer1, 0), 200);
      await expectStatus(share(P.buyer1, { orderId, makerId: MAKER_A, preferenceVersion: 1 }), 201);
      const read = (who: string) => call(who, 'GET', `/maker/orders/${orderId}/allergy-share`);
      const absent = (await call(P.makerA, 'GET', `/maker/orders/${randomUUID()}/allergy-share`)).body;
      expect((await read(P.makerA)).body).toEqual(absent); // an unreleased order stays unknown to its maker
      await releaseToMaker(sb);
      expect((await expectStatus(read(P.makerA), 200)).preferences).toEqual(PREFERENCES);
      for (const who of [P.makerB, P.support, P.founderB, P.buyer1]) expect((await read(who)).status).toBe(404);

      for (const url of ['/maker/orders', `/orders/${orderId}`]) expect(JSON.stringify((await call(P.makerA, 'GET', url)).body)).not.toContain(ALLERGEN);
      const timeline = await expectStatus(call(P.founderA, 'GET', `/ops/orders/${orderId}/timeline`), 200);
      expect(JSON.stringify(timeline)).not.toContain(ALLERGEN);

      const over = await placeConfirmedOrder(sb, P.buyer1, { makerId: MAKER_B, makerPersonId: P.makerB, listingVersionId: C.versions.ghorayeba, expectedTotalMinor: 1590 });
      await db.query(`UPDATE seller_orders SET status = 'completed', completed_at = $2, terminal_at = $2 WHERE id = $1`, [over, sb.clock.now()]);
      expect((await expectStatus(share(P.buyer1, { orderId: over, makerId: MAKER_B, preferenceVersion: 1 }), 409)).error.code).toBe('order_closed');
    });

    /** Everything a quoted order needs, once per world. The preorder policy is a sandbox fixture, not founder policy. */
    const openQuotes = async () => {
      await setupPayment(sb, P.buyer1);
      const day = [{ start: '09:00', end: '18:00', limitUnits: 40 }];
      await expectStatus(call(P.makerA, 'PUT', '/maker/calendar', { zone: 'America/New_York', expectedVersion: 0, leadMinutes: 120, cutoffRule: {},
        weeklyHours: Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((name) => [name, day])) }), 200);
      await publishOptions(brownies, [plain]);
      await db.query(
        `INSERT INTO preorder_policies (market_id, version, effective_at, manual_response_minutes, reply_close_margin_minutes, payment_cutoff,
           max_unpaid_total, max_unpaid_per_maker, author_id, reason, created_at)
         VALUES ($1, 1, $2, 120, 10, 'latest_preparation_start', 3, 1, $3, 'SANDBOX FIXTURE', $2)`, [MARKET, sb.clock.now(), P.founderA]);
    };
    /** An order still in its buffer, made from an accepted quote on this inquiry. */
    const quotedOrder = async (inquiryId: string, version = 1): Promise<string> => {
      const date = new Date(+sb.clock.now() + 5 * DAY).toISOString().slice(0, 10);
      const { slots } = await expectStatus(call(P.buyer1, 'GET', `/listings/${brownies}/slots?date=${date}`), 200);
      const { rows: [{ id: listingVersionId }] } = await db.query(
        'SELECT v.id FROM listing_versions v JOIN listings l ON l.id = v.listing_id AND v.version = l.published_version WHERE l.id = $1', [brownies]);
      const quote = await expectStatus(call(P.makerA, 'POST', `/inquiries/${inquiryId}/quotes`, { expectedVersion: version - 1, slotId: slots[0].id, handoff: 'pickup', priceMinor: 2000,
        description: 'Synthetic cake', lines: [{ listingVersionId, optionKey: 'plain', quantity: 1 }] }), 201);
      const { consentId } = await expectStatus(call(P.buyer1, 'POST', `/inquiries/${inquiryId}/quotes/${quote.quoteId}/accept`, { expectedVersion: version }), 201);
      const { offers } = await expectStatus(call(P.buyer1, 'POST', '/checkout/preview', { marketId: MARKET, sellers: [{ makerId: MAKER_A, quoteConsentId: consentId }] }), 200);
      const placed = await expectStatus(call(P.buyer1, 'POST', '/checkouts', { marketId: MARKET, clientIntentId: randomUUID(), basketDigest: basketDigest(offers as any),
        offers: offers.map((o: Row) => ({ offerId: o.offerId, digest: o.digest })) }), 201);
      return placed.orders[0].sellerOrderId;
    };
    const acceptQuoted = async (orderId: string) => {
      await releaseToMaker(sb);
      expect((await accept(sb, P.makerA, orderId)).status).toBe(202);
    };
    /** An order from this inquiry's quote that the maker turned down, so the next version can be sent. */
    const declinedOrder = async (inquiryId: string, version = 1, meanwhile: (orderId: string) => Promise<unknown> = async () => undefined): Promise<string> => {
      const orderId = await quotedOrder(inquiryId, version);
      await releaseToMaker(sb);
      await meanwhile(orderId);
      const { rows: [{ version: expectedVersion }] } = await db.query('SELECT version FROM seller_orders WHERE id = $1', [orderId]);
      await expectStatus(call(P.makerA, 'POST', `/orders/${orderId}/decline`, { expectedVersion, reason: 'Sending a new quote' }), 200);
      return orderId;
    };
    const accessEndsAt = async () => (await expectStatus(call(P.buyer1, 'GET', '/allergy-shares'), 200)).shares.map((row: Row) => row.accessEndsAt);
    const confirmed = async (orderId: string) => (await db.query('SELECT o.status, i.id AS inquiry FROM seller_orders o LEFT JOIN inquiries i ON i.seller_order_id = o.id WHERE o.id = $1', [orderId])).rows[0];
    /** What the maker reads through the inquiry and through the order: the shared version, or the status that refused it. */
    const both = async (inquiryId: string, orderId: string) => (await Promise.all([makerRead(P.makerA, inquiryId), call(P.makerA, 'GET', `/maker/orders/${orderId}/allergy-share`)]))
      .map((read) => (read.status === 200 ? read.body.preferenceVersion : read.status));
    const twoVersions = async () => {
      await expectStatus(savePreferences(P.buyer1, 0), 200);
      return () => expectStatus(savePreferences(P.buyer1, 1, { allergens: ['milk'] }), 200);
    };
    const live = () => count('allergy_shares WHERE revoked_at IS NULL');

    it.each(['inquiry', 'order'] as const)('treats an inquiry and its order as one scope: shared again through the %s, and revoked on both', async (side) => {
      const saveSecond = await twoVersions();
      const target = await inquiry();
      const onInquiry = { inquiryId: target, makerId: MAKER_A };
      const first = await expectStatus(share(P.buyer1, { ...onInquiry, preferenceVersion: 1 }), 201);
      const orderId = await convert(target);
      expect(await both(target, orderId)).toEqual([1, 1]); // shared before there was an order, readable through it
      const onOrder = { orderId, makerId: MAKER_A };
      if (side === 'inquiry') await expectStatus(share(P.buyer1, { ...onOrder, preferenceVersion: 1 }), 201);
      await saveSecond();
      const second = await expectStatus(share(P.buyer1, { ...(side === 'inquiry' ? onInquiry : onOrder), preferenceVersion: 2 }), 201);
      expect(await both(target, orderId)).toEqual([2, 2]);
      expect(await live()).toBe(1);
      await expectStatus(revoke(P.buyer1, first.shareId), 200); // already ended: its record says so and the newer share stands
      expect(await both(target, orderId)).toEqual([2, 2]);
      await expectStatus(revoke(P.buyer1, second.shareId), 200);
      expect(await both(target, orderId)).toEqual([404, 404]);
      expect(await live()).toBe(0);
    });

    it.each(['inquiry', 'order'] as const)('ends both shares stored before the two were one scope, when the %s one is revoked', async (side) => {
      const saveSecond = await twoVersions();
      const target = await inquiry();
      const onInquiry = await expectStatus(share(P.buyer1, { inquiryId: target, makerId: MAKER_A, preferenceVersion: 1 }), 201);
      const orderId = await convert(target);
      await saveSecond();
      sb.clock.advance(1000);
      // P03-15 as first merged kept a live share on each side. Nothing rewrites those rows, so they are written here directly.
      const { rows: [onOrder] } = await db.query(
        `INSERT INTO allergy_shares (customer_id, maker_id, market_id, seller_order_id, preference_version, consented_at, actor_id, created_at)
         VALUES ($1, $2, $3, $4, 2, $5, $1, $5) RETURNING id`, [P.buyer1, MAKER_A, MARKET, orderId, sb.clock.now()]);
      expect(await live()).toBe(2);
      expect(await both(target, orderId)).toEqual([2, 2]); // the newest on both
      await expectStatus(revoke(P.buyer1, side === 'inquiry' ? onInquiry.shareId : onOrder.id), 200);
      expect(await both(target, orderId)).toEqual([404, 404]);
      expect(await live()).toBe(0);
    });

    it('is one scope from the moment the order is made from the quote, and says nothing of an order the maker cannot see yet', async () => {
      const saveSecond = await twoVersions();
      await openQuotes();
      const target = await inquiry();
      const other = await inquiry();
      const elsewhere = await expectStatus(share(P.buyer1, { inquiryId: other, makerId: MAKER_A, preferenceVersion: 1 }), 201);
      await expectStatus(share(P.buyer1, { inquiryId: target, makerId: MAKER_A, preferenceVersion: 1 }), 201);
      const orderId = await quotedOrder(target);
      expect(await both(target, orderId)).toEqual([1, 404]);
      await saveSecond();
      const second = await expectStatus(share(P.buyer1, { orderId, makerId: MAKER_A, preferenceVersion: 2 }), 201);
      const read = await makerRead(P.makerA, target);
      expect(read.body).toMatchObject({ preferenceVersion: 2 }); // the maker never works from the list the customer replaced
      expect(JSON.stringify(read.body)).not.toContain(orderId);
      expect(await both(target, orderId)).toEqual([2, 404]);
      await acceptQuoted(orderId);
      expect(await both(target, orderId)).toEqual([2, 2]);
      await expectStatus(revoke(P.buyer1, second.shareId), 200);
      expect(await both(target, orderId)).toEqual([404, 404]);
      expect((await makerRead(P.makerA, other)).body).toMatchObject({ shareId: elsewhere.shareId, preferenceVersion: 1 }); // another conversation is another scope
    });

    it.each(['inquiry', 'declined order'] as const)('keeps a share made on the %s for the whole of the order confirmed later, and 30 days after it', async (side) => {
      await twoVersions();
      await openQuotes();
      const target = await inquiry();
      const shareOn = (on: Row) => expectStatus(share(P.buyer1, { ...on, makerId: MAKER_A, preferenceVersion: 1 }), 201);
      if (side === 'inquiry') await shareOn({ inquiryId: target });
      const first = await declinedOrder(target, 1, async (orderId) => { if (side === 'declined order') await shareOn({ orderId }); });
      const closed = +sb.clock.now();
      sb.clock.advance(DAY);
      const second = await quotedOrder(target, 2);
      await acceptQuoted(second);
      await drain(sb);
      expect(await confirmed(second)).toEqual({ status: 'confirmed', inquiry: target });
      expect(await accessEndsAt()).toEqual([null]);
      for (const at of [closed + 30 * DAY - 1, closed + 30 * DAY, closed + 45 * DAY]) {
        sb.clock.set(new Date(at).toISOString());
        expect(await both(target, second)).toEqual([1, 1]);
      }
      await finish(second);
      const ends = +sb.clock.now() + 30 * DAY;
      expect(await accessEndsAt()).toEqual([new Date(ends).toISOString()]);
      sb.clock.set(new Date(ends - 1).toISOString());
      expect([...await both(target, second), ...await both(target, first)]).toEqual([1, 1, 1, 1]);
      sb.clock.set(new Date(ends).toISOString());
      expect([...await both(target, second), ...await both(target, first)]).toEqual([404, 404, 404, 404]);
    });

    it.each([['just before', -1, 1], ['at', 0, 404]] as const)('an order confirmed %s the end of a share on an earlier order', async (_name, offset, expected) => {
      await twoVersions();
      await openQuotes();
      const target = await inquiry();
      await declinedOrder(target, 1, (orderId) => expectStatus(share(P.buyer1, { orderId, makerId: MAKER_A, preferenceVersion: 1 }), 201));
      const ends = +sb.clock.now() + 30 * DAY;
      expect(await accessEndsAt()).toEqual([new Date(ends).toISOString()]);
      sb.clock.set(new Date(ends - 3_600_000).toISOString());
      const second = await quotedOrder(target, 2);
      await releaseToMaker(sb);
      sb.clock.set(new Date(ends + offset).toISOString());
      expect((await accept(sb, P.makerA, second)).status).toBe(202);
      await drain(sb);
      expect(await confirmed(second)).toEqual({ status: 'confirmed', inquiry: target });
      expect(await both(target, second)).toEqual([expected, expected]);
      sb.clock.advance(2 * DAY);
      expect(await both(target, second)).toEqual([expected, expected]); // what had ended never comes back
      expect(await accessEndsAt()).toEqual([expected === 1 ? null : new Date(ends).toISOString()]);
      if (expected === 1) {
        const [{ shareId }] = (await expectStatus(call(P.buyer1, 'GET', '/allergy-shares'), 200)).shares;
        await expectStatus(revoke(P.buyer1, shareId), 200);
      } else await expectStatus(erase(P.buyer1), 200);
      expect(await both(target, second)).toEqual([404, 404]);
    });

    it('is not extended by another order that was never confirmed', async () => {
      await twoVersions();
      await openQuotes();
      const target = await inquiry();
      await declinedOrder(target, 1, (orderId) => expectStatus(share(P.buyer1, { orderId, makerId: MAKER_A, preferenceVersion: 1 }), 201));
      const ends = +sb.clock.now() + 30 * DAY;
      sb.clock.advance(2 * DAY);
      const second = await declinedOrder(target, 2);
      expect(await accessEndsAt()).toEqual([new Date(ends).toISOString()]);
      sb.clock.set(new Date(ends - 1).toISOString());
      expect(await both(target, second)).toEqual([1, 1]);
      sb.clock.set(new Date(ends).toISOString());
      expect(await both(target, second)).toEqual([404, 404]);
    });

    it.each(['inquiry', 'order'] as const)('settles a new share on the %s racing the confirmation', async (side) => {
      const saveSecond = await twoVersions();
      await openQuotes();
      const target = await inquiry();
      await expectStatus(share(P.buyer1, { inquiryId: target, makerId: MAKER_A, preferenceVersion: 1 }), 201);
      const orderId = await quotedOrder(target);
      await acceptQuoted(orderId);
      await saveSecond();
      const body = { ...(side === 'inquiry' ? { inquiryId: target } : { orderId }), makerId: MAKER_A, preferenceVersion: 2 };
      const paying = async () => { await drain(sb); return { status: 200, body: {}, headers: {} } as ApiResponse; };
      const [, shared] = await race((tx) => tx.query('SELECT id FROM inquiries WHERE id = $1 FOR UPDATE', [target]), [paying, () => share(P.buyer1, body)], undefined, true);
      expect(await confirmed(orderId)).toEqual({ status: 'confirmed', inquiry: target });
      if (shared.status === 409) { // the inquiry became an order while the request waited: nothing changed, and asking again works
        expect(shared.body.error.code).toBe('inquiry_converted');
        expect(await both(target, orderId)).toEqual([1, 1]);
        await expectStatus(share(P.buyer1, body), 201);
      } else expect(shared.status).toBe(201);
      expect(await both(target, orderId)).toEqual([2, 2]);
      expect(await live()).toBe(1);
    });

    it('ends access on both when the customer revokes while the order is being confirmed', async () => {
      await twoVersions();
      await openQuotes();
      const target = await inquiry();
      const { shareId } = await expectStatus(share(P.buyer1, { inquiryId: target, makerId: MAKER_A, preferenceVersion: 1 }), 201);
      const orderId = await quotedOrder(target);
      await acceptQuoted(orderId);
      const paying = async () => { await drain(sb); return { status: 200, body: {}, headers: {} } as ApiResponse; };
      await race((tx) => tx.query('SELECT id FROM inquiries WHERE id = $1 FOR UPDATE', [target]), [paying], () => expectStatus(revoke(P.buyer1, shareId), 200));
      expect(await confirmed(orderId)).toEqual({ status: 'confirmed', inquiry: target });
      expect(await both(target, orderId)).toEqual([404, 404]);
      expect(await live()).toBe(0);
    });

    it.each([['just before', -1, 1], ['at', 0, 404]] as const)('confirmed %s the 30-day limit of the inquiry\'s share', async (_name, offset, expected) => {
      await twoVersions();
      await openQuotes();
      const target = await inquiry();
      const endsAt = +sb.clock.now() + 30 * DAY;
      await expectStatus(share(P.buyer1, { inquiryId: target, makerId: MAKER_A, preferenceVersion: 1 }), 201);
      sb.clock.set(new Date(endsAt - 60 * 60_000).toISOString());
      const orderId = await quotedOrder(target);
      await releaseToMaker(sb);
      sb.clock.set(new Date(endsAt + offset).toISOString());
      expect((await accept(sb, P.makerA, orderId)).status).toBe(202);
      await drain(sb);
      expect(await confirmed(orderId)).toEqual({ status: 'confirmed', inquiry: target });
      expect(await both(target, orderId)).toEqual([expected, expected]);
      sb.clock.advance(2 * DAY); // an open order keeps what was still open, and never brings back what had ended
      expect(await both(target, orderId)).toEqual([expected, expected]);
    });
  });

  describe('discovery filters', () => {
    const openCalendars = async (week: Row = { tue: [{ start: '10:00', end: '12:00', limitUnits: 4 }], thu: [{ start: '10:00', end: '12:00', limitUnits: 4 }] }) => {
      for (const who of [P.makerA, P.makerB]) {
        await expectStatus(call(who, 'PUT', '/maker/calendar', { expectedVersion: 0, zone: 'America/New_York', weeklyHours: week, leadMinutes: 0 }), 200);
      }
    };
    const TUESDAY = '2026-12-08';

    it('filters by area and price, literally, and keeps existing answers unchanged', async () => {
      const all = await search();
      expect(Object.keys(all)).toEqual(['market', 'listings']);
      expect(ids((await search('&area=nottingham')).listings)).toEqual([ghorayeba]);
      expect(ids((await search('&area=Perry%20Hall')).listings)).toEqual([brownies, maamoul]);
      expect((await search('&area=%25')).listings).toEqual([]);
      expect(ids((await search('&minPriceMinor=1500&maxPriceMinor=1800')).listings)).toEqual([maamoul, ghorayeba]);
      expect(ids((await search('&minPriceMinor=1801')).listings)).toEqual([brownies]);
      expect(ids((await search('&area=perry&maxPriceMinor=1800&method=pickup&quantity=5')).listings)).toEqual([maamoul]);
      expect((await search('&area=perry')).listings).toEqual(all.listings.slice(0, 2)); // the cards themselves do not change
      for (const bad of ['&minPriceMinor=200&maxPriceMinor=100', '&maxPriceMinor=-1', '&minPriceMinor=1.5', '&area=', '&alternatives=maybe']) {
        await expectStatus(call(null, 'GET', `/discovery?marketId=${MARKET}${bad}`), 422);
      }
      for (const text of ['area=%00', 'area=a%00b', 'q=%00', 'q=a%00', 'region=M%00D']) await expectStatus(call(null, 'GET', `/discovery?marketId=${MARKET}&${text}`), 422);
      for (const price of ['0x10', '1e3', '%2B5', '1.0', '9999999']) {
        for (const name of ['minPriceMinor', 'maxPriceMinor']) await expectStatus(call(null, 'GET', `/discovery?marketId=${MARKET}&${name}=${price}`), 422);
      }
      expect(await search('&minPriceMinor=&maxPriceMinor=')).toEqual(all); // a cleared field is no filter
      expect((await search('&maxPriceMinor=0')).listings).toEqual([]);
      // No approved data stands behind these, and guest allergy filters belong on the client. None is accepted or quietly ignored.
      for (const absent of ['&cuisine=levantine', '&occasion=eid', '&distance=5', '&latitude=39.4&longitude=-76.5', '&line1=1%20Main', '&allergens=milk', '&excludeAllergens=milk']) {
        await expectStatus(call(null, 'GET', `/discovery?marketId=${MARKET}${absent}`), 422);
      }
    });

    it('ranks what can be ordered first and prices a dated search by its variants', async () => {
      await openCalendars();
      await publishOptions(maamoul, [plain, pistachio]);
      await db.query('UPDATE stock_items SET held = on_hand WHERE listing_id = $1', [brownies]);
      expect(ids((await search('&minPriceMinor=1500')).listings)).toEqual([maamoul, ghorayeba, brownies]); // sold out goes last

      const dated = `&date=${TUESDAY}&method=pickup`;
      const cheap = await search(`${dated}&maxPriceMinor=1800`);
      expect(ids(cheap.listings)).toEqual([maamoul]);
      expect(cheap.listings[0]).toMatchObject({ available: 4, matchingPriceMinor: 1800 });
      expect((await search(`${dated}&minPriceMinor=2000`)).listings[0]).toMatchObject({ listingId: maamoul, matchingPriceMinor: 2600 });
      expect((await search(`${dated}&minPriceMinor=2700`)).listings).toEqual([]);
      expect((await search(`${dated}&maxPriceMinor=1800&quantity=5`)).listings).toEqual([]);
      expect((await search(`${dated}&area=nottingham`)).listings).toEqual([]);
      expect((await search(dated)).listings[0]).not.toHaveProperty('matchingPriceMinor'); // existing queries keep their shape
    });

    it('offers feasible alternatives when nothing matches', async () => {
      const cheap = await search('&area=nottingham&maxPriceMinor=1000');
      expect(cheap.listings).toEqual([]);
      expect(ids(cheap.alternatives)).toEqual([ghorayeba, brownies, maamoul]); // same area first
      expect(cheap.alternatives[0]).toMatchObject({ available: 3, offer: { method: 'pickup', date: null, priceMinor: 1500 } });
      await db.query('UPDATE stock_items SET held = on_hand WHERE listing_id = $1', [ghorayeba]);
      expect(ids((await search('&area=nottingham&maxPriceMinor=1000')).alternatives)).toEqual([brownies, maamoul]); // sold out is no alternative
      expect(ids((await search('&area=nottingham&maxPriceMinor=1000&quantity=5')).alternatives)).toEqual([maamoul]);

      // A search that found something, a later page, and older requests that did not ask are not given any.
      expect((await search('&area=perry')).alternatives).toEqual([]);
      expect((await search('&area=perry&offset=50')).alternatives).toEqual([]);
      expect(await search('&q=kunafa')).not.toHaveProperty('alternatives');
      expect(ids((await search('&q=kunafa&alternatives=true')).alternatives)).toEqual([brownies, maamoul]);

      await db.query(`UPDATE markets SET state = 'paused', checkout_enabled = false WHERE id = $1`, [MARKET]);
      expect((await search('&area=nowhere')).alternatives).toEqual([]);
    });

    it('offers other dates with room for the whole request, without creating slots', async () => {
      await openCalendars();
      await publishOptions(maamoul, [plain, pistachio]);
      const wednesday = '&date=2026-12-09&method=pickup&alternatives=true';
      const closed = await search(wednesday);
      expect(closed.listings).toEqual([]);
      expect(closed.alternatives).toHaveLength(1);
      expect(closed.alternatives[0]).toMatchObject({ listingId: maamoul, available: 4, offer: { method: 'pickup', date: '2026-12-10', priceMinor: 1800 } });
      expect((await search(`${wednesday}&quantity=5`)).alternatives).toEqual([]);
      const late = await search(`&date=${TUESDAY}&time=15:00&alternatives=true`);
      expect(late.alternatives[0].offer.date).toBe(TUESDAY); // same day at another time
      expect((await search(`&date=${TUESDAY}&minPriceMinor=2700`)).alternatives[0].offer).toMatchObject({ date: TUESDAY });
      expect((await search(`&date=${TUESDAY}&alternatives=true`)).alternatives).toEqual([]);
      for (const date of ['9999-12-31', '0001-01-01']) expect((await search(`&date=${date}&alternatives=true`)).listings).toEqual([]);
      expect(await count('capacity_slots')).toBe(0);
    });

    it('falls back from a delivery search to pickup, first within the filters and then beyond them', async () => {
      const filter = '&method=delivery&region=MD&postalCode=21236';
      expect(ids((await search(`${filter}&area=nottingham`)).alternatives)).toEqual([ghorayeba]);
      expect(ids((await search(`${filter}&area=nowhere`)).alternatives)).toEqual([brownies, maamoul, ghorayeba]);
      expect((await search(`${filter}&area=nowhere`)).alternatives.every((row: Row) => row.offer.method === 'pickup')).toBe(true);
    });

    it('runs the same number of statements however many listings there are', async () => {
      await openCalendars();
      const statements = async () => withTx(db, async (tx) => {
        const { query } = tx;
        let n = 0;
        tx.query = ((...args: unknown[]) => { n += 1; return (query as (...a: unknown[]) => unknown).apply(tx, args); }) as typeof tx.query;
        try {
          await discover(tx, { marketId: MARKET, area: 'nowhere', date: TUESDAY }, sb.clock.now());
        } finally {
          tx.query = query;
        }
        return n;
      });
      const few = await statements();
      await db.query(`WITH added AS (
          INSERT INTO listings (maker_id, market_id, status, current_version, published_version, created_at)
          SELECT $1, $2, 'active', 1, 1, $3 FROM generate_series(1, 60) RETURNING id
        ) INSERT INTO listing_versions (listing_id, version, title, description, price_minor, currency, portion, allergens_declared, cross_contact,
          allergen_info_complete, storage, created_by, created_at)
        SELECT id, 1, 'Extra', 'Fixture', 100, 'USD', 'one', '{}', '{}', true, 'cold', $4, $3 FROM added`, [MAKER_A, MARKET, sb.clock.now(), P.makerA]);
      expect(await statements()).toBe(few);
    });
  });
});
