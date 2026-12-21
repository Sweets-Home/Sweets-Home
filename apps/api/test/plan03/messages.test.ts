import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withTx } from '../../src/db/pool';
import { handleInquiryReplyDeadline, INQUIRY_REPLY_WINDOW_MS } from '../../src/modules/orders/inquiries';
import { CONTACT_HIDDEN, screenMessage } from '../../src/modules/orders/messages';
import type { Job } from '../../src/platform/jobs';
import { jobHandlers } from '../../src/jobs/registry';
import { api, checkoutOne, drain, placeConfirmedOrder, releaseToMaker, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

const P = SANDBOX_IDS.people;
const M = SANDBOX_IDS.markets;
const NOW = '2027-01-04T15:00:00.000Z';
const MARK = `[${CONTACT_HIDDEN}]`;
const brownies = { makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120 };
const inquiryBody = {
  makerId: C.makers.a, portions: 12, occasion: 'birthday', handoff: 'pickup', neededAt: '2027-01-20T15:00:00.000Z', notes: 'Chocolate, no nuts',
};

// What a person might type. Each of these must be hidden before anything is stored.
const hiddenPhones = [
  'call me 410-555-0123 tonight', '(410) 555-0123', '+1 (410) 555 0123', '410.555.0123', '4105550123',
  '٠٥٥١٢٣٤٥٦٧٨', '۰۵۵ ۱۲۳ ۴۵۶۷', '٠٥٥-١٢٣-٤٥٦٧', '+٩٦٦ (٥٥) ١٢٣-٤٥٦٧', '٠٥٥.١٢٣.٤٥٦٧', '05٥1234٥67',
  '0\u200b5\u200b5 1234567', 'رقمي ٠٥٥ ١٢٣ ٤٥٦٧ شكرا', '٠٠٩٦٦٥٥١٢٣٤٥٦٧', '０５５１２３４５６７',
];
const hiddenEmails = [
  'mail a@example.com please', 'Jane.Doe+cakes@Example.co.uk', 'a @ example . com', 'a at example dot com',
  'a [at] example [dot] com', 'a(at)example(dot)com', 'أحمد@example.com',
];
// Dates, times, prices, quantities and order references stay readable.
const keptText = [
  'Pickup on 2027-01-04 at 14:30', 'Event 04/01/2027 or 4.1.2027', 'Dates 04-01-2027 - 06-01-2027',
  'Total $25.50 for 12 portions', 'Price 1,250.00 SAR for x24 cupcakes', 'Ready by 5:30 pm, 2027-01-04T14:30:00Z',
  'Order 8f14e45f-ceea-467f-a0e6-123456789012 please', 'See order #1042 and #ORD-2027-0042',
  'الموعد ٢٠٢٧-٠١-٠٤ الساعة ٥:٣٠', '٤ فبراير ٢٠٢٧ و ١٢ قطعة', 'We need 2 3 4 boxes',
];
const links = [
  'https://example.com/menu', 'http://x.y/z', 'www.example.com', 'example.com/menu', 'bit.ly/abc', 'wa.me/966551234567',
  't.me/cake', 'mailto:a@example.com',
];
const DIGIT_RUN = /[0-9٠-٩۰-۹０-９]{4}/;

describe('screening message text (pure)', () => {
  it.each(hiddenPhones)('hides the phone number in %j', (text) => {
    const out = screenMessage(text);
    expect(out.masked).toBe(true);
    expect(out.rejected).toBeNull();
    expect(out.text).toContain(MARK);
    expect(out.text).not.toMatch(DIGIT_RUN);
  });

  it.each(hiddenEmails)('hides the email address in %j', (text) => {
    const out = screenMessage(text);
    expect(out.masked).toBe(true);
    expect(out.text).toContain(MARK);
    expect(out.text).not.toMatch(/@|example|\bdot\b/i);
  });

  it.each(keptText)('keeps safe numbers in %j', (text) => {
    const out = screenMessage(text);
    expect(out.masked).toBe(false);
    expect(out.text).toBe(text);
  });

  it('hides only the contact when a safe date sits next to it', () => {
    const out = screenMessage('Pickup 2027-01-04, call 410-555-0123 or a@example.com');
    expect(out.text.startsWith('Pickup 2027-01-04, call ')).toBe(true);
    expect(out.text.match(/Contact hidden/g)).toHaveLength(2);
    expect(out.text).not.toMatch(/410|example/);
  });

  it.each(links)('refuses the external link %j', (text) => {
    expect(screenMessage(`see ${text} now`).rejected).toBe('link_not_allowed');
  });

  it.each(['Mr.Smith said ok', 'about 12.5kg of dough', 'version 2.0', 'e.g. nuts.'])('does not mistake %j for a link', (text) => {
    expect(screenMessage(text).rejected).toBeNull();
  });

  it('removes invisible characters and control codes before anything is stored', () => {
    const out = screenMessage('hel\u200blo\u0000 wor\u202eld');
    expect(out.text).toBe('hello world');
  });
});

describe('P03-04 inquiries and masked conversation', () => {
  let sb: Sandbox;
  const rows = async <T = any>(sql: string, params: unknown[] = []) => (await sb.deps.pool.query(sql, params)).rows as T[];
  const count = async (table: string, where = 'true', params: unknown[] = []) =>
    Number((await rows(`SELECT count(*) AS n FROM ${table} WHERE ${where}`, params))[0].n);

  beforeEach(async () => {
    ({ sb } = await freshWorld({ clockIso: NOW }));
    await setupPayment(sb, P.buyer1);
    await setupPayment(sb, P.buyer2);
  });
  afterEach(async () => { await sb?.app.close(); });

  const inquire = (who: string | null = P.buyer1, over: Record<string, unknown> = {}, key?: string) =>
    api(sb, who, 'POST', '/v1/inquiries', { ...inquiryBody, ...over }, { idempotencyKey: key });
  // Each send happens one fake second after the last, so history order never depends on a tie in created_at.
  const say = (path: string, who: string | null, text: string, clientMessageId: string = randomUUID(), over: Record<string, unknown> = {}, key?: string) => {
    sb.clock.advance(1000);
    return api(sb, who, 'POST', `${path}/messages`, { clientMessageId, text, ...over }, { idempotencyKey: key });
  };
  const history = (path: string, who: string | null, query = '') => api(sb, who, 'GET', `${path}/messages${query}`);
  const newInquiry = async () => (await inquire()).body.id as string;
  const inquiryPath = (id: string) => `/v1/inquiries/${id}`;
  const orderPath = (id: string) => `/v1/orders/${id}`;

  /** Row-lock waiters queue behind each other, so count every backend waiting on a lock rather than those blocked by the holder. */
  async function waitForBlocked(waiting: number) {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const [r] = await rows(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
      if (r.n >= waiting) return;
      await delay(10);
    }
    throw new Error(`expected ${waiting} transaction(s) waiting on the inquiry row`);
  }

  /** Holds the inquiry row on a third connection, starts each action in turn once the one before is queued, then lets them go. */
  async function raceBehindInquiryLock(id: string, actions: (() => Promise<unknown>)[]): Promise<any[]> {
    const holder = await sb.deps.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM inquiries WHERE id = $1 FOR UPDATE', [id]);
      const running: Promise<unknown>[] = [];
      for (const [i, action] of actions.entries()) {
        running.push(action());
        await waitForBlocked(i + 1);
      }
      await holder.query('COMMIT');
      return await Promise.all(running);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined); // a failed wait must not leave the row locked for the next test
      holder.release();
    }
  }

  const deadlineJob = (inquiryId: string): Job => ({
    id: randomUUID(), kind: 'inquiry.reply_deadline', operationKey: `inquiry.reply_deadline:${inquiryId}`,
    payload: { inquiryId }, attempts: 1, maxAttempts: 8, dueAt: new Date(sb.clock.now()),
  });
  const runDeadline = (inquiryId: string) => handleInquiryReplyDeadline(deadlineJob(inquiryId), sb.deps as never, {
    assertLease: async () => undefined, withLease: (write) => withTx(sb.deps.pool, write),
  });

  describe('an inquiry', () => {
    it('holds no stock and no slot capacity, and queues the 12-hour reply check', async () => {
      await withTx(sb.deps.pool, (tx) => tx.query(
        `INSERT INTO capacity_slots (maker_id, market_id, resource, starts_at, ends_at, limit_units, created_at, updated_at)
         VALUES ($1, $2, 'oven', $3, $4, 5, $5, $5)`,
        [C.makers.a, M.pilot, '2027-01-20T10:00:00Z', '2027-01-20T18:00:00Z', NOW],
      ));
      const before = {
        stock: await rows('SELECT listing_id, on_hand, held FROM stock_items ORDER BY listing_id'),
        slots: await rows('SELECT id, held, committed, version FROM capacity_slots'),
        reservations: await count('reservations'), slotHolds: await count('slot_holds'), orders: await count('seller_orders'),
      };

      const res = await inquire();
      expect(res.status).toBe(201);
      expect(res.body.held).toBe(0);
      expect(res.body).toMatchObject({ makerId: C.makers.a, portions: 12, occasion: 'birthday', handoff: 'pickup', firstReplyAt: null, orderId: null });

      expect({
        stock: await rows('SELECT listing_id, on_hand, held FROM stock_items ORDER BY listing_id'),
        slots: await rows('SELECT id, held, committed, version FROM capacity_slots'),
        reservations: await count('reservations'), slotHolds: await count('slot_holds'), orders: await count('seller_orders'),
      }).toEqual(before);

      const [stored] = await rows('SELECT * FROM inquiries WHERE id = $1', [res.body.id]);
      expect(stored.customer_id).toBe(P.buyer1);
      expect(stored.reply_due_at.toISOString()).toBe(new Date(Date.parse(NOW) + INQUIRY_REPLY_WINDOW_MS).toISOString());
      expect(INQUIRY_REPLY_WINDOW_MS).toBe(12 * 3_600_000);
      expect(stored.first_reply_at).toBeNull();
      const jobs = await rows(`SELECT kind, due_at, payload FROM jobs WHERE operation_key = $1`, [`inquiry.reply_deadline:${res.body.id}`]);
      expect(jobs).toHaveLength(1);
      expect(jobs[0].due_at.toISOString()).toBe(stored.reply_due_at.toISOString());
      expect(jobs[0].payload).toEqual({ inquiryId: res.body.id });
    });

    it('is created once for one idempotency key, and the maker is told by id only', async () => {
      const key = randomUUID();
      const first = await inquire(P.buyer1, {}, key);
      const again = await inquire(P.buyer1, {}, key);
      expect(again.body.id).toBe(first.body.id);
      expect(await count('inquiries')).toBe(1);
      const note = await rows(`SELECT kind, payload FROM notifications WHERE recipient_id = $1`, [P.makerA]);
      expect(note).toEqual([{ kind: 'inquiry.received', payload: { inquiryId: first.body.id } }]);
    });

    it('refuses what it should', async () => {
      expect((await inquire(null)).status).toBe(401);
      expect((await inquire(P.buyer1, { makerId: randomUUID() })).status).toBe(404);
      expect((await inquire(P.makerA)).status).toBe(422); // a maker cannot inquire with their own kitchen
      expect((await inquire(P.buyer1, { portions: 0 })).status).toBe(422);
      expect((await inquire(P.buyer1, { neededAt: '2027-01-01T00:00:00.000Z' })).status).toBe(422); // already past
      // Addresses live in fulfillment fields, never in an inquiry.
      expect((await inquire(P.buyer1, { deliveryAddress: { line1: '10 Test Avenue', postalCode: '20910' } })).status).toBe(422);
      expect((await inquire(P.buyer1, { address: '10 Test Avenue' })).status).toBe(422);
      // Plan 07 owns private media. Until a media boundary exists no attachment can be proven accessible.
      const media = await inquire(P.buyer1, { referenceMedia: [randomUUID()] });
      expect(media.status).toBe(422);
      expect(media.body.error.code).toBe('media_not_accessible');
      expect((await inquire(P.buyer1, { notes: 'see https://example.com/cake' })).body.error.code).toBe('link_not_allowed');
      expect(await count('inquiries')).toBe(0);
    });

    it('hides contact details typed into its free-text fields before storing them', async () => {
      const res = await inquire(P.buyer1, { notes: 'ring 410-555-0123', design: 'a@example.com', occasion: 'wedding' });
      expect(res.status).toBe(201);
      const [stored] = await rows('SELECT notes, design, occasion FROM inquiries WHERE id = $1', [res.body.id]);
      expect(stored.notes).toBe(`ring ${MARK}`);
      expect(stored.design).toBe(MARK);
      expect(stored.occasion).toBe('wedding');
      expect(JSON.stringify(res.body)).not.toMatch(/410|example/);
    });

    it('is visible only to its customer and its maker', async () => {
      const id = await newInquiry();
      expect((await api(sb, P.buyer1, 'GET', inquiryPath(id))).body).toMatchObject({ id, role: 'customer', held: 0 });
      expect((await api(sb, P.makerA, 'GET', inquiryPath(id))).body).toMatchObject({ id, role: 'maker' });
      const unknown = await api(sb, P.buyer2, 'GET', inquiryPath(randomUUID()));
      for (const stranger of [P.buyer2, P.makerB, P.support]) {
        const res = await api(sb, stranger, 'GET', inquiryPath(id));
        expect(res.status).toBe(404);
        expect(res.body).toEqual(unknown.body); // no difference between "not yours" and "not there"
      }
    });
  });

  describe('messages', () => {
    it('are exchanged by the two parties only, and a stranger gets a non-disclosing 404', async () => {
      const id = await newInquiry();
      const path = inquiryPath(id);
      const sent = await say(path, P.buyer1, 'Can you do a chocolate cake for 12?');
      expect(sent.status).toBe(201);
      expect(sent.body).toMatchObject({ masked: false, warning: null });
      expect(sent.body.messageId).toEqual(expect.any(String));
      expect((await say(path, P.makerA, 'Yes, 2027-01-20 works.')).status).toBe(201);

      const customerView = (await history(path, P.buyer1)).body;
      expect(customerView.messages.map((m: any) => [m.sender, m.mine, m.text])).toEqual([
        ['customer', true, 'Can you do a chocolate cake for 12?'], ['maker', false, 'Yes, 2027-01-20 works.'],
      ]);
      const makerView = (await history(path, P.makerA)).body;
      expect(makerView.messages.map((m: any) => m.mine)).toEqual([false, true]);
      expect(JSON.stringify(makerView)).not.toContain(P.buyer1); // no person ids on the wire

      const missing = await history(inquiryPath(randomUUID()), P.buyer2);
      for (const stranger of [P.buyer2, P.makerB, P.support]) {
        const read = await history(path, stranger);
        expect([read.status, read.body]).toEqual([404, missing.body]);
        const write = await say(path, stranger, 'hello');
        expect(write.status).toBe(404);
      }
      expect(await count('thread_messages')).toBe(2);
      expect(await count('order_threads')).toBe(1);
    });

    it('replay after a lost response returns the original; a changed body under the same id conflicts', async () => {
      const path = inquiryPath(await newInquiry());
      const clientMessageId = randomUUID();
      const first = await say(path, P.buyer1, 'Is Thursday fine?', clientMessageId);
      expect(first.status).toBe(201);

      // The response was lost and the client retries with a new transport key.
      const replay = await say(path, P.buyer1, 'Is Thursday fine?', clientMessageId);
      expect(replay.status).toBe(200);
      expect(replay.body.messageId).toBe(first.body.messageId);
      // Same transport key and payload replays the saved receipt.
      const key = randomUUID();
      const a = await say(path, P.buyer1, 'Second', randomUUID(), {}, key);
      const clientId = (await rows(`SELECT client_message_id FROM thread_messages WHERE id = $1`, [a.body.messageId]))[0].client_message_id;
      const b = await say(path, P.buyer1, 'Second', clientId, {}, randomUUID());
      expect(b.body.messageId).toBe(a.body.messageId);

      const changed = await say(path, P.buyer1, 'Is Friday fine?', clientMessageId);
      expect(changed.status).toBe(409);
      expect(changed.body.error.code).toBe('client_message_id_reused');
      expect(await count('thread_messages')).toBe(2);

      // The same id from the other party is a different message.
      expect((await say(path, P.makerA, 'Thursday is fine', clientMessageId)).status).toBe(201);
      expect(await count('thread_messages')).toBe(3);
    });

    it('stores one message when the same send arrives twice at once', async () => {
      const path = inquiryPath(await newInquiry());
      const clientMessageId = randomUUID();
      const results = await Promise.all([1, 2, 3].map(() => say(path, P.buyer1, 'Same message', clientMessageId)));
      expect(results.map((r) => r.status).sort()).toEqual([200, 200, 201]);
      expect(new Set(results.map((r) => r.body.messageId)).size).toBe(1);
      expect(await count('thread_messages')).toBe(1);
      expect(await count('order_threads')).toBe(1);
    });

    it('hide contact details before storage, previews and notifications, and warn only the sender', async () => {
      const path = inquiryPath(await newInquiry());
      const sent = await say(path, P.buyer1, 'Pickup 2027-01-20 14:30, order #1042. Call ٠٥٥ ١٢٣ ٤٥٦٧ or a at example dot com');
      expect(sent.status).toBe(201);
      expect(sent.body.masked).toBe(true);
      expect(sent.body.warning).toEqual({
        code: 'contact_hidden', messageKey: 'messages.contact_hidden', text: { en: 'Contact hidden', ar: 'تم إخفاء بيانات التواصل' },
      });

      const expected = `Pickup 2027-01-20 14:30, order #1042. Call ${MARK} or ${MARK}`;
      const [stored] = await rows('SELECT body, masked FROM thread_messages WHERE id = $1', [sent.body.messageId]);
      expect(stored).toEqual({ body: expected, masked: true });
      for (const who of [P.buyer1, P.makerA]) {
        const [m] = (await history(path, who)).body.messages;
        expect([m.text, m.masked]).toEqual([expected, true]);
        expect(m.warning).toBeUndefined(); // the recipient is not warned about the sender's mistake
      }
      const [note] = await rows(`SELECT kind, payload FROM notifications WHERE recipient_id = $1 AND kind = 'message.received'`, [P.makerA]);
      expect(note.payload.preview).toContain('Contact hidden');
      expect(JSON.stringify(note.payload)).not.toMatch(/555|٠٥٥|example/);

      // Nowhere in the database is the original kept.
      const everywhere = JSON.stringify([
        await rows('SELECT * FROM thread_messages'), await rows('SELECT * FROM notifications'),
        await rows('SELECT response FROM commands'), await rows('SELECT * FROM audit_events'), await rows('SELECT * FROM outbox'),
      ]);
      expect(everywhere).not.toMatch(/٠٥٥ ١٢٣|a at example|example dot com/);
    });

    it('refuses external links and attachments it cannot prove accessible, storing nothing', async () => {
      const path = inquiryPath(await newInquiry());
      const link = await say(path, P.buyer1, 'order here https://example.com/shop');
      expect([link.status, link.body.error.code]).toEqual([422, 'link_not_allowed']);
      const media = await say(path, P.buyer1, 'photo attached', randomUUID(), { mediaIds: [randomUUID()] });
      expect([media.status, media.body.error.code]).toEqual([422, 'media_not_accessible']);
      expect((await say(path, P.buyer1, '   ')).status).toBe(422);
      expect((await say(path, P.buyer1, 'x'.repeat(2001))).status).toBe(422);
      expect((await say(path, P.buyer1, 'hi', randomUUID(), { sender: P.makerA })).status).toBe(422);
      expect(await count('thread_messages')).toBe(0);
      expect(await count('notifications', `kind = 'message.received'`)).toBe(0);
    });

    it('keep addresses in fulfillment fields, never in a thread or its views', async () => {
      const orderId = await placeConfirmedOrder(sb, P.buyer1, brownies);
      await say(orderPath(orderId), P.buyer1, 'Please leave it at the door');
      const body = JSON.stringify([(await history(orderPath(orderId), P.makerA)).body, await rows('SELECT payload FROM notifications')]);
      expect(body).not.toMatch(/address|postal|line1/i);
    });
  });

  describe('the first maker reply', () => {
    it('is recorded once, by the maker, and a customer message is never a reply', async () => {
      const id = await newInquiry();
      const path = inquiryPath(id);
      await say(path, P.buyer1, 'Hello?');
      expect((await rows('SELECT first_reply_at FROM inquiries WHERE id = $1', [id]))[0].first_reply_at).toBeNull();
      sb.clock.advance(60_000);
      await say(path, P.makerA, 'Hi there');
      const [first] = await rows('SELECT first_reply_at FROM inquiries WHERE id = $1', [id]);
      expect(first.first_reply_at.toISOString()).toBe(sb.clock.now().toISOString());
      sb.clock.advance(60_000);
      await say(path, P.makerA, 'Anything else?');
      expect((await rows('SELECT first_reply_at FROM inquiries WHERE id = $1', [id]))[0].first_reply_at.toISOString()).toBe(first.first_reply_at.toISOString());
    });

    it('queues one neutral notice for the customer when 12 hours pass with no reply, and never twice', async () => {
      const id = await newInquiry();
      const makerBefore = (await rows(`SELECT status, version FROM makers WHERE id = $1`, [C.makers.a]))[0];
      sb.clock.advance(INQUIRY_REPLY_WINDOW_MS - 1);
      await runDeadline(id).catch(() => undefined);
      expect(await count('notifications', `kind = 'inquiry.reply_overdue'`)).toBe(0); // one millisecond early

      sb.clock.advance(1);
      await runDeadline(id);
      await runDeadline(id); // a duplicate delivery of the same job
      const notes = await rows(`SELECT recipient_id, payload FROM notifications WHERE kind = 'inquiry.reply_overdue'`);
      expect(notes).toEqual([{ recipient_id: P.buyer1, payload: { inquiryId: id } }]);
      // No blame: nothing about the maker changed and nothing was sent to them.
      expect(await count('notifications', `recipient_id = $1 AND kind <> 'inquiry.received'`, [P.makerA])).toBe(0);
      expect((await rows(`SELECT status, version FROM makers WHERE id = $1`, [C.makers.a]))[0]).toEqual(makerBefore);
    });

    it('records the reply once and queues at most one notice when it races the deadline on two connections', async () => {
      for (const replyFirst of [true, false]) {
        const id = await newInquiry();
        sb.clock.advance(INQUIRY_REPLY_WINDOW_MS);
        const reply = () => say(inquiryPath(id), P.makerA, 'Sorry for the wait');
        const deadline = () => runDeadline(id);
        const results = await raceBehindInquiryLock(id, replyFirst ? [reply, deadline] : [deadline, reply]);
        expect(results[replyFirst ? 0 : 1].status).toBe(201);

        expect(await count('thread_messages', `thread_id = (SELECT id FROM order_threads WHERE inquiry_id = $1)`, [id])).toBe(1);
        const [row] = await rows('SELECT first_reply_at FROM inquiries WHERE id = $1', [id]);
        expect(row.first_reply_at).not.toBeNull();
        // Reply first: the customer is not waiting any more, so no notice. Deadline first: exactly one.
        expect(await count('notifications', `kind = 'inquiry.reply_overdue' AND payload->>'inquiryId' = $1`, [id])).toBe(replyFirst ? 0 : 1);
        // A late reply is still the first reply, and is never held against the maker.
        await runDeadline(id);
        expect(await count('notifications', `kind = 'inquiry.reply_overdue' AND payload->>'inquiryId' = $1`, [id])).toBe(replyFirst ? 0 : 1);
      }
    });

    it('is dispatched by the real job registry: one notice through the worker loop, none after a reply', async () => {
      expect(jobHandlers['inquiry.reply_deadline']).toBe(handleInquiryReplyDeadline);
      const waiting = await newInquiry();
      const answered = await newInquiry();
      await say(inquiryPath(answered), P.makerA, 'On it');

      sb.clock.advance(INQUIRY_REPLY_WINDOW_MS - 2000); // one second before the 12 hours run out
      expect(await drain(sb)).toBe(0);
      sb.clock.advance(5_000);
      expect(await drain(sb)).toBe(2); // both jobs run through the registry
      expect(await drain(sb)).toBe(0); // and nothing is left to run twice

      expect(await rows(`SELECT payload->>'inquiryId' AS id, recipient_id FROM notifications WHERE kind = 'inquiry.reply_overdue'`))
        .toEqual([{ id: waiting, recipient_id: P.buyer1 }]);
      expect(await rows(`SELECT status, attempts, last_error FROM jobs WHERE kind = 'inquiry.reply_deadline' ORDER BY operation_key`))
        .toEqual([{ status: 'done', attempts: 1, last_error: null }, { status: 'done', attempts: 1, last_error: null }]);
    });

    it('stays consistent when reply and deadline are simply fired together', async () => {
      const id = await newInquiry();
      sb.clock.advance(INQUIRY_REPLY_WINDOW_MS + 5_000);
      const [reply] = await Promise.all([say(inquiryPath(id), P.makerA, 'Hello'), runDeadline(id)]);
      expect(reply.status).toBe(201);
      expect(await count('thread_messages')).toBe(1);
      expect(await count('notifications', `kind = 'inquiry.reply_overdue'`)).toBeLessThanOrEqual(1);
      expect((await rows('SELECT first_reply_at FROM inquiries WHERE id = $1', [id]))[0].first_reply_at).not.toBeNull();
    });
  });

  describe('an order thread without an inquiry', () => {
    it('works for a confirmed purchase and is shared by customer and maker', async () => {
      const orderId = await placeConfirmedOrder(sb, P.buyer1, brownies);
      const path = orderPath(orderId);
      expect((await history(path, P.buyer1)).body).toMatchObject({ threadId: null, messages: [] });
      expect((await say(path, P.buyer1, 'Is it nut-free?')).status).toBe(201);
      expect((await say(path, P.makerA, 'Yes')).status).toBe(201);
      const view = (await history(path, P.buyer1)).body;
      expect(view.messages.map((m: any) => m.text)).toEqual(['Is it nut-free?', 'Yes']);
      expect(await rows('SELECT inquiry_id, seller_order_id FROM order_threads')).toEqual([{ inquiry_id: null, seller_order_id: orderId }]);
      // An order has no inquiry deadline to satisfy.
      expect(await count('notifications', `kind = 'inquiry.reply_overdue'`)).toBe(0);
    });

    it('serves a preorder in the same way', async () => {
      const orderId = await placeConfirmedOrder(sb, P.buyer1, brownies);
      await withTx(sb.deps.pool, (tx) => tx.query(`UPDATE seller_orders SET order_type = 'preorder' WHERE id = $1`, [orderId]));
      expect((await say(orderPath(orderId), P.makerA, 'Preorder noted')).status).toBe(201);
      expect((await history(orderPath(orderId), P.buyer1)).body.messages).toHaveLength(1);
    });

    it('creates one thread even when both sides send first at the same moment', async () => {
      const orderId = await placeConfirmedOrder(sb, P.buyer1, brownies);
      const results = await Promise.all([
        say(orderPath(orderId), P.buyer1, 'From the customer'), say(orderPath(orderId), P.makerA, 'From the maker'),
        say(orderPath(orderId), P.buyer1, 'Another'), say(orderPath(orderId), P.makerA, 'Another maker line'),
      ]);
      expect(results.map((r) => r.status)).toEqual([201, 201, 201, 201]);
      expect(await count('order_threads', 'seller_order_id = $1', [orderId])).toBe(1);
      expect(await count('thread_messages')).toBe(4);
    });

    it('reuses the thread of an inquiry that became this order', async () => {
      const inquiryId = await newInquiry();
      await say(inquiryPath(inquiryId), P.buyer1, 'About the brownies');
      const orderId = await placeConfirmedOrder(sb, P.buyer1, brownies);
      // The quote ticket sets this link at confirmation; this fixture does what it will do.
      await withTx(sb.deps.pool, (tx) => tx.query('UPDATE inquiries SET seller_order_id = $2 WHERE id = $1', [inquiryId, orderId]));

      await say(orderPath(orderId), P.makerA, 'Yes, confirmed');
      expect(await count('order_threads')).toBe(1);
      expect(await rows('SELECT inquiry_id, seller_order_id FROM order_threads')).toEqual([{ inquiry_id: inquiryId, seller_order_id: orderId }]);
      const viaOrder = (await history(orderPath(orderId), P.buyer1)).body.messages.map((m: any) => m.text);
      const viaInquiry = (await history(inquiryPath(inquiryId), P.buyer1)).body.messages.map((m: any) => m.text);
      expect(viaOrder).toEqual(['About the brownies', 'Yes, confirmed']);
      expect(viaInquiry).toEqual(viaOrder);
    });

    it('gives other makers and unrelated customers a non-disclosing 404', async () => {
      const orderId = await placeConfirmedOrder(sb, P.buyer1, brownies);
      await say(orderPath(orderId), P.buyer1, 'Hello');
      const missing = await history(orderPath(randomUUID()), P.buyer2);
      for (const stranger of [P.buyer2, P.makerB]) {
        const read = await history(orderPath(orderId), stranger);
        expect([read.status, read.body]).toEqual([404, missing.body]);
        expect((await say(orderPath(orderId), stranger, 'Let me in')).status).toBe(404);
      }
      expect(await count('thread_messages')).toBe(1);
    });

    it('shows the maker nothing before the five-minute release', async () => {
      const placed = await checkoutOne(sb, P.buyer1, brownies);
      const orderId = placed.body.orders[0].sellerOrderId as string;
      const path = orderPath(orderId);
      const missing = await history(orderPath(randomUUID()), P.makerA);

      sb.clock.advance(5 * 60_000 - 1); // 4:59.999
      expect((await history(path, P.makerA)).body).toEqual(missing.body);
      expect((await say(path, P.makerA, 'I can see this?')).status).toBe(404);
      const early = await say(path, P.buyer1, 'Early question');
      expect([early.status, early.body.error.code]).toEqual([409, 'thread_not_open']);
      expect(await count('thread_messages')).toBe(0);
      expect(await count('notifications', `recipient_id = $1`, [P.makerA])).toBe(0);

      await releaseToMaker(sb);
      expect((await history(path, P.makerA)).status).toBe(200);
      expect((await say(path, P.buyer1, 'Now it is open')).status).toBe(201);
      expect((await history(path, P.makerA)).body.messages).toHaveLength(1);
    });
  });

  describe('support reads', () => {
    const openCase = async (orderId: string, issue = 'taste') => {
      const [line] = await rows('SELECT id FROM item_snapshots WHERE seller_order_id = $1', [orderId]);
      const [row] = await rows(
        `INSERT INTO support_cases (seller_order_id, issue, line_ids, policy_version, opened_at, handoff_at, support_due_at)
         VALUES ($1, $2, $3, 'sandbox-fixture-v1', $4, $4, $5) RETURNING id`,
        [orderId, issue, [line.id], NOW, '2027-01-05T15:00:00.000Z'],
      );
      return row.id as string;
    };
    const supportRead = (orderId: string, who: string, caseId: string | null, purpose = 'checking a reported safety issue') =>
      history(orderPath(orderId), who, `?${new URLSearchParams({ ...(caseId ? { supportCaseId: caseId } : {}), purpose })}`);

    it('write an audit row, and only for a case on that same order', async () => {
      const orderId = await placeConfirmedOrder(sb, P.buyer1, brownies);
      await say(orderPath(orderId), P.buyer1, 'My number is 410-555-0123');
      const caseId = await openCase(orderId);

      // Staff without a case, or with a case on another order, see nothing and leave no trace.
      const other = await placeConfirmedOrder(sb, P.buyer2, { ...brownies, listingVersionId: C.versions.maamoul, expectedTotalMinor: 1908 });
      const otherCase = await openCase(other);
      const missing = await history(orderPath(randomUUID()), P.support);
      for (const attempt of [await supportRead(orderId, P.support, null), await supportRead(orderId, P.support, otherCase),
        await supportRead(orderId, P.support, randomUUID())]) {
        expect([attempt.status, attempt.body]).toEqual([404, missing.body]);
      }
      expect((await supportRead(orderId, P.buyer2, caseId)).status).toBe(404); // a stranger cannot borrow a case id
      expect((await supportRead(orderId, P.makerB, caseId)).status).toBe(404);
      expect(await count('thread_support_reads')).toBe(0);

      const read = await supportRead(orderId, P.support, caseId);
      expect(read.status).toBe(200);
      expect(read.body.messages.map((m: any) => m.text)).toEqual([`My number is ${MARK}`]);
      const [audit] = await rows('SELECT * FROM thread_support_reads');
      expect(audit).toMatchObject({ actor_id: P.support, support_case_id: caseId, purpose: 'checking a reported safety issue' });
      expect(audit.read_at.toISOString()).toBe(sb.clock.now().toISOString());
      expect(await count('audit_events', `action = 'thread.support_read' AND actor_id = $1`, [P.support])).toBe(1);

      // The purpose is required.
      expect((await history(orderPath(orderId), P.support, `?supportCaseId=${caseId}`)).status).toBe(422);
      expect(await count('thread_support_reads')).toBe(1);
    });

    it('follow the case rules: a safety case is read by compliance, not by ordinary support', async () => {
      const orderId = await placeConfirmedOrder(sb, P.buyer1, brownies);
      await say(orderPath(orderId), P.buyer1, 'It smelled strange');
      const safety = await openCase(orderId, 'safety');
      expect((await supportRead(orderId, P.support, safety)).status).toBe(404);
      expect(await count('thread_support_reads')).toBe(0);
      expect((await supportRead(orderId, P.founderB, safety)).status).toBe(200); // holds COMP
      expect(await rows('SELECT actor_id, support_case_id FROM thread_support_reads')).toEqual([{ actor_id: P.founderB, support_case_id: safety }]);
    });

    it('do not apply to a customer or maker, who read their own thread without any audit row', async () => {
      const orderId = await placeConfirmedOrder(sb, P.buyer1, brownies);
      await say(orderPath(orderId), P.buyer1, 'Hello');
      await history(orderPath(orderId), P.buyer1);
      await history(orderPath(orderId), P.makerA);
      expect(await count('thread_support_reads')).toBe(0);
    });
  });
});
