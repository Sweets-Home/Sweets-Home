import { basketDigest } from '@sah/domain';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrate } from '../../src/db/migrate';
import { createPool, withTx, type Pool } from '../../src/db/pool';
import { settleAdmissions } from '../../src/modules/orders/checkout';
import { accept, api, drain, releaseToMaker, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS, seedPeopleAndMarkets, seedWorld } from '../../src/sandbox/seed';
import { createRunDatabase, dropRunDatabase } from '../helpers/run-db';
import { freshWorld } from '../helpers/sandbox';

// P03-FIX-3 · A repeat that was refused and the repeats after it are one wish, and the makers of a purchase are found by an index.

const P = SANDBOX_IDS.people;
const MARKET = SANDBOX_IDS.markets.pilot;
const MIN = 60_000;
type Row = Record<string, any>;
type Reply = { status: number; body: any };

describe('a purchase that went through, and a repeat of it that was refused', () => {
  let sb: Sandbox;
  let db: Pool;

  const call = (person: string | null, method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown): Promise<Reply> => api(sb, person, method, url, body);
  async function expectStatus(result: Promise<Reply> | Reply, status: number) {
    const response = await result;
    expect(response.status, JSON.stringify(response.body)).toBe(status);
    return response.body;
  }
  async function refused(result: Promise<Reply> | Reply, status: number, code: string) {
    const body = await expectStatus(result, status);
    expect(body.error.code, JSON.stringify(body)).toBe(code);
    return body.error as Row;
  }
  const rows = async (sql: string, ...values: unknown[]) => (await db.query(sql, values)).rows as Row[];
  const cancel = async (id: string) => expectStatus(call(P.buyer1, 'POST', `/v1/orders/${id}/cancel`,
    { expectedVersion: (await rows('SELECT version FROM seller_orders WHERE id = $1', id))[0].version }), 200);

  const decline = async (person: string, id: string) => expectStatus(call(person, 'POST', `/v1/orders/${id}/decline`,
    { expectedVersion: (await rows('SELECT version FROM seller_orders WHERE id = $1', id))[0].version, reason: 'Oven broken' }), 200);
  /** Ends what is open and passes the 30 minutes, so that the next round starts afresh. */
  const clear = async () => {
    for (const { id, status, maker_id } of await rows(`SELECT id, status, maker_id FROM seller_orders WHERE status IN ('held', 'maker_pending')`)) {
      if (status === 'held') await cancel(id);
      else await decline(maker_id === C.makers.a ? P.makerA : P.makerB, id);
    }
    sb.clock.advance(31 * MIN);
  };

  /** What one maker is asked for. */
  interface Part { makerId: string; person: string; listing: string; quantity: number }
  const A: Part = { makerId: C.makers.a, person: P.makerA, listing: C.listings.maamoul, quantity: 1 };
  const B: Part = { makerId: C.makers.b, person: P.makerB, listing: C.listings.ghorayeba, quantity: 1 };
  const moreA: Part = { ...A, quantity: 2 };

  const basket = async (...parts: Part[]): Promise<Row[]> => {
    const sellers = await Promise.all(parts.map(async ({ makerId, listing, quantity }) => ({ makerId, lines: [{ quantity, listingVersionId: (await rows(
      'SELECT v.id FROM listing_versions v JOIN listings l ON l.id = v.listing_id AND v.version = l.published_version WHERE l.id = $1', listing))[0].id }] })));
    const body = await expectStatus(call(P.buyer1, 'POST', '/v1/checkout/preview', { marketId: MARKET, sellers }), 200);
    expect(body.unavailable ?? []).toEqual([]);
    return body.offers;
  };
  const submit = (offers: Row[], over: Row = {}) => call(P.buyer1, 'POST', '/v1/checkouts', {
    marketId: MARKET, clientIntentId: randomUUID(), basketDigest: basketDigest(offers as any),
    offers: offers.map((offer) => ({ offerId: offer.offerId, digest: offer.digest })), ...over,
  });
  let price = 3000;
  const reprice = async (...parts: Part[]) => {
    price += 1;
    for (const { person, listing } of parts) {
      await expectStatus(call(person, 'PUT', `/v1/listings/${listing}`, { priceMinor: price }), 200);
      await expectStatus(call(person, 'POST', `/v1/listings/${listing}/publish`, {}), 200);
    }
  };
  const tick = () => sb.clock.advance(1000);

  const buy = async (...parts: Part[]): Promise<Row> => {
    const receipt = await expectStatus(submit(await basket(...parts)), 201);
    expect(receipt.orders).toHaveLength(parts.length);
    expect(receipt.claimedBy).toBeUndefined();
    tick();
    return receipt;
  };
  /** A repeat with the current prices, ready to send. */
  const repeating = async (purchase: Row, ...parts: Part[]) => {
    const offers = await basket(...parts);
    return () => submit(offers, { repeatOf: purchase.clientIntentId });
  };
  const repeated = async (purchase: Row, ...parts: Part[]): Promise<Row> => {
    const receipt = await expectStatus((await repeating(purchase, ...parts))(), 201);
    expect(receipt.orders).toHaveLength(parts.length);
    tick();
    return receipt;
  };
  /** Repeats that every maker answers with a new price. They all carry the same new terms. */
  const refusedRepeats = async (count: number, purchase: Row, ...parts: Part[]): Promise<Row[]> => {
    const late: Row[][] = [];
    for (let n = 0; n < count; n += 1) late.push(await basket(...parts));
    await reprice(...parts);
    const errors: Row[] = [];
    for (const offers of late) {
      const error = await refused(submit(offers, { repeatOf: purchase.clientIntentId }), 409, 'checkout_rejected');
      expect([error.orders, error.rejected.length]).toEqual([[], parts.length]);
      errors.push(error);
      tick();
    }
    return errors;
  };
  const refusedRepeat = async (purchase: Row, ...parts: Part[]) => (await refusedRepeats(1, purchase, ...parts))[0];
  /** Accepts the new terms that `purchase` holds from one maker, as an old screen would. */
  const revise = (purchase: Row, { makerId }: Part) => {
    const { offer } = purchase.rejected.find((entry: Row) => entry.makerId === makerId);
    return submit([offer], { revises: { clientIntentId: purchase.clientIntentId, makerId, offerDigest: offer.digest } });
  };
  const accepted = async (purchase: Row, part: Part): Promise<Row> => {
    const receipt = await expectStatus(revise(purchase, part), 201);
    expect(receipt.orders).toHaveLength(1);
    tick();
    return receipt;
  };

  const replaced = async (attempt: Promise<Reply> | Reply, by: Row) =>
    expect(await refused(attempt, 409, 'checkout_revision_not_available')).toMatchObject({ replacedBy: by.clientIntentId });
  /** A repeat that is refused because the same was bought. It names `by`, with a reason that the apps can show. */
  const stopped = async (attempt: Promise<Reply> | Reply, by: Row) => expect(await refused(attempt, 409, 'purchase_in_progress'))
    .toMatchObject({ purchase: { clientIntentId: by.clientIntentId }, differs: expect.arrayContaining([expect.any(String)]) });

  /** Runs `action`, lets the makers accept whatever it ordered, and counts the orders at each maker and all charges. */
  async function sold(action: () => Promise<unknown>) {
    const known = (await rows('SELECT id FROM seller_orders')).map((row) => row.id);
    const charges = sb.fake.chargeCount();
    await action();
    await settleAdmissions();
    const orders = await rows('SELECT id, maker_id FROM seller_orders WHERE NOT id = ANY($1::uuid[])', known);
    await releaseToMaker(sb);
    for (const { id, maker_id } of orders) expect((await accept(sb, maker_id === A.makerId ? P.makerA : P.makerB, id)).status).toBe(202);
    await drain(sb);
    const atA = orders.filter((order) => order.maker_id === A.makerId).length;
    return { A: atA, B: orders.length - atA, charges: sb.fake.chargeCount() - charges };
  }
  const counted = (atA: number, atB: number) => ({ A: atA, B: atB, charges: atA + atB });
  /** So many orders at each maker of the case. */
  const each = (makers: Part[], count: number) => counted(count, makers.includes(B) ? count : 0);

  /** Sends the requests together, held at the lock that every purchase of this customer takes, so that they queue up in this order. */
  async function inOrder(...requests: (() => Promise<Reply>)[]): Promise<Reply[]> {
    const holder = await db.connect();
    const running: Promise<Reply>[] = [];
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`checkout:purchases:${P.buyer1}:${MARKET}`]);
      for (const request of requests) {
        running.push(request());
        await vi.waitFor(async () => {
          const [{ waiting }] = await rows(`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
          expect(waiting).toBe(running.length);
        }, { timeout: 8000, interval: 10 });
      }
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    return Promise.all(running);
  }
  /** Sends two requests, one after the other or together. In both cases the first is decided first. */
  const pair = async (together: boolean, first: () => Promise<Reply>, second: () => Promise<Reply>) => {
    if (together) return inOrder(first, second);
    const reply = await first();
    tick();
    return [reply, await second()];
  };

  beforeAll(async () => {
    ({ sb } = await freshWorld({ clockIso: '2027-01-04T15:00:00.000Z' }));
    db = sb.deps.pool;
    await setupPayment(sb, P.buyer1);
    for (const { person, listing } of [A, B]) {
      await expectStatus(call(person, 'POST', `/v1/listings/${listing}/stock`, { quantity: 400, reason: 'Synthetic batch for this suite' }), 200);
    }
  }, 240_000);
  afterAll(async () => { await sb?.app.close(); });
  // Each case starts after the 30 minutes of the one before, and without its open orders: those count for as long as they are open.
  beforeEach(clear);

  describe.each([['one maker', [A]], ['two makers', [A, B]]] as [string, Part[]][])('with %s', (_, makers) => {
    it.each([false, true])('sells the second order once when it is repeated again and the old terms are accepted after that (together: %s)', async (together) => {
      expect(await sold(async () => {
        const once = await buy(...makers);
        const failed = await refusedRepeat(once, ...makers);
        const [retry, ...terms] = [await repeating(once, ...makers), ...makers.map((maker) => () => revise(failed, maker))];
        const [bought, late] = await pair(together, retry, terms[0]);
        const receipt = await expectStatus(bought, 201);
        expect(receipt.orders).toHaveLength(makers.length);
        await replaced(late, receipt);
        for (const term of terms) await replaced(term(), receipt);
      })).toEqual(each(makers, 2));
    });

    it.each([false, true])('sells it once when the old terms are accepted and it is then repeated again (together: %s)', async (together) => {
      expect(await sold(async () => {
        const once = await buy(...makers);
        const failed = await refusedRepeat(once, ...makers);
        const [terms, late] = await pair(together, () => revise(failed, A), await repeating(once, ...makers));
        const receipt = await expectStatus(terms, 201);
        await stopped(late, receipt);
        if (makers.includes(B)) await accepted(failed, B); // the rest of the same wish
      })).toEqual(each(makers, 2));
    });

    it('sells one more on purpose when the purchase that the refusal names is repeated, whatever became of its order', async () => {
      for (const state of ['open', 'canceled', 'declined'] as const) {
        const once = await buy(...makers);
        const receipt = await accepted(await refusedRepeat(once, ...makers), A);
        const [{ sellerOrderId: id }] = receipt.orders;
        if (state === 'canceled') await cancel(id);
        if (state === 'declined') {
          await releaseToMaker(sb);
          await decline(P.makerA, id);
        }
        await stopped((await repeating(once, ...makers))(), receipt);
        const more = await repeated(receipt, ...makers);
        expect(more.clientIntentId).not.toBe(receipt.clientIntentId);
        await repeated(once, ...makers); // the last thing the customer did was to buy one more, so this is again one more
        await clear();
      }
    });

    it.each(['first', 'second'] as const)('sells it once when the next repeat was refused too and both terms are accepted, those of the %s one first', async (which) => {
      expect(await sold(async () => {
        const once = await buy(...makers);
        const both = await refusedRepeats(2, once, ...makers);
        const [one, other] = which === 'first' ? both : [...both].reverse();
        const receipt = await accepted(one, A);
        await replaced(revise(other, A), receipt);
        if (makers.includes(B)) await replaced(revise(other, B), receipt);
        for (const purchase of [once, ...both]) await stopped((await repeating(purchase, ...makers))(), receipt);
        if (makers.includes(B)) await accepted(one, B);
      })).toEqual(each(makers, 2));
    });

    it('sells it once when both terms are accepted together', async () => {
      expect(await sold(async () => {
        const both = await refusedRepeats(2, await buy(...makers), ...makers);
        const replies = await Promise.all(both.map((purchase) => revise(purchase, A)));
        expect(replies.map((reply) => reply.status).sort()).toEqual([201, 409]);
      })).toEqual(counted(2, makers.length - 1));
    });

    it.each([false, true])('sells it once when the refused repeat is itself repeated, before or after another repeat (together: %s)', async (together) => {
      for (const from of ['purchase', 'refused repeat'] as const) {
        const once = await buy(...makers);
        expect(await sold(async () => {
          const failed = await refusedRepeat(once, ...makers);
          const requests = [await repeating(once, ...makers), await repeating(failed, ...makers)];
          if (from === 'refused repeat') requests.reverse();
          const [first, second] = await pair(together, requests[0], requests[1]);
          const receipt = await expectStatus(first, 201);
          await stopped(second, receipt);
          await replaced(revise(failed, A), receipt);
          await repeated(receipt, ...makers);
        })).toEqual(each(makers, 2)); // one for the wish, and one more on purpose
        await clear();
      }
    });

    it('sells it once at the end of a chain of refused repeats, whatever they named', async () => {
      expect(await sold(async () => {
        const once = await buy(...makers);
        const [first, second] = await refusedRepeats(2, once, ...makers);
        const third = await refusedRepeat(first, ...makers);
        const last = await refusedRepeat(once, ...makers);
        const receipt = await repeated(once, ...makers);
        for (const failed of [first, second, third, last]) {
          await replaced(revise(failed, A), receipt);
          await stopped((await repeating(failed, ...makers))(), receipt);
        }
      })).toEqual(each(makers, 2));
    });

    it('sells it once when no repeat went through, by any of the terms', async () => {
      for (const which of [0, 1, 2]) {
        const once = await buy(...makers);
        const tries = await refusedRepeats(3, once, ...makers);
        const receipt = await accepted(tries[which], A);
        for (const other of tries.filter((__, n) => n !== which)) await replaced(revise(other, A), receipt);
        await clear();
      }
    });

    it('can still be repeated on purpose more than once, also after a refused repeat and its retry', async () => {
      expect(await sold(async () => {
        const once = await buy(...makers);
        await repeated(once, ...makers);
        await repeated(once, ...makers);
        await refusedRepeat(once, ...makers);
        await repeated(once, ...makers);
        await repeated(once, ...makers);
      })).toEqual(each(makers, 5));
    });

    it('takes a repeat that is refused after another went through as a wish of its own', async () => {
      expect(await sold(async () => {
        const once = await buy(...makers);
        const old = await refusedRepeat(once, ...makers);
        const second = await repeated(once, ...makers);
        const failed = await refusedRepeat(once, ...makers);
        await replaced(revise(old, A), second);
        const third = await accepted(failed, A);
        if (makers.includes(B)) await accepted(failed, B);
        else { // and so is one that repeats accepted terms
          await accepted(await refusedRepeat(third, A), A);
        }
      })).toEqual(makers.includes(B) ? counted(3, 3) : counted(4, 0));
    });

    it('may be repeated for a wish that is still open, although the one before was bought by accepted terms', async () => {
      expect(await sold(async () => {
        const once = await buy(...makers);
        const failed = await refusedRepeat(once, ...makers);
        const receipt = await repeated(failed, ...makers);
        const next = await refusedRepeat(receipt, ...makers);
        const last = await repeated(once, ...makers);
        await replaced(revise(next, A), last);
        await replaced(revise(failed, A), receipt); // each names what came of its own wish
      })).toEqual(each(makers, 3));
    });

    it('is the same wish when the next repeat names another purchase in the line, as the refusals tell the customer to', async () => {
      expect(await sold(async () => {
        const once = await buy(...makers);
        const second = await repeated(once, ...makers);
        const failed = await refusedRepeat(once, ...makers);
        await stopped(submit(await basket(...makers)), second);
        const third = await repeated(second, ...makers);
        await replaced(revise(failed, A), third);
      })).toEqual(each(makers, 3));
    });

    it('forgets the accepted terms 30 minutes after their order is finished, and not while it is open', async () => {
      const once = await buy(...makers);
      const receipt = await accepted(await refusedRepeat(once, ...makers), A);
      sb.clock.advance(31 * MIN);
      await stopped((await repeating(once, ...makers))(), receipt);
      await cancel(receipt.orders[0].sellerOrderId);
      await repeated(once, ...makers);
    });

    it('counts an order that the maker declined or the customer cancelled as the retry', async () => {
      const once = await buy(...makers);
      const failed = await refusedRepeat(once, ...makers);
      const receipt = await repeated(once, ...makers);
      for (const { sellerOrderId } of receipt.orders) await cancel(sellerOrderId);
      await replaced(revise(failed, A), receipt);
      await repeated(receipt, ...makers);
    });

    it('goes by the order in which the server took them, not by the clock of the server that did', async () => {
      const once = await buy(...makers);
      const failed = await refusedRepeat(once, ...makers);
      sb.clock.advance(-1500); // the retry reaches a server whose clock is behind
      const receipt = await repeated(once, ...makers);
      await replaced(revise(failed, A), receipt);
    });

    it('is the same wish when the basket is bought afresh after the refused repeat, because the first purchase is long finished', async () => {
      for (const withRepeat of [true, false]) {
        const once = await buy(...makers);
        for (const { sellerOrderId } of once.orders) await cancel(sellerOrderId);
        sb.clock.advance(31 * MIN);
        const failed = withRepeat ? await refusedRepeat(once, ...makers) : undefined;
        const fresh = await buy(...makers);
        if (failed) {
          await replaced(revise(failed, A), fresh);
          await stopped((await repeating(once, ...makers))(), fresh);
          await repeated(fresh, ...makers);
        } else await repeated(once, ...makers); // nothing was refused, so this asks for one more
        await clear();
      }
    });
  });

  /** Sends a basket that sells nothing, so that it was tried before and can be repeated from a purchase of another basket. */
  const tried = async (...parts: Part[]) => {
    await expectStatus(submit((await basket(...parts)).map((offer) => ({ ...offer, digest: 'd'.repeat(64) }))), 409);
    tick();
  };

  it('goes by the order in which the server took them, also within one millisecond', async () => {
    for (let round = 0; round < 5; round += 1) {
      const once = await buy(A);
      const failed = await refusedRepeat(once, A);
      sb.clock.advance(-1000);
      const receipt = await repeated(once, A);
      await replaced(revise(failed, A), receipt);
      await clear();
    }
  });

  it('counts accepted terms after the refusal they came from, also when the server that took them has a clock that is behind', async () => {
    const once = await buy(A, B);
    const failed = await refusedRepeat(once, A, B);
    sb.clock.advance(-1500);
    const receipt = await accepted(failed, A);
    await accepted(await refusedRepeat(receipt, A, B), A); // one more after that, so a wish of its own
  });

  it('asks for one more each time a purchase is repeated, whatever became of an older one or of another line of the same basket', async () => {
    const first = await buy(A);
    await clear();
    const second = await buy(A); // a line of its own
    await repeated(second, A);
    await repeated(first, A);
    await repeated(second, A);
    await clear();
    const third = await buy(A);
    await refusedRepeat(third, A);
    await repeated(third, A);
    await repeated(first, A);
  });

  it('forgets how a finished purchase came about: from a refused repeat, or as a retry of a refused purchase', async () => {
    const again = await repeated(await refusedRepeat(await buy(A), A), A);
    await clear();
    await buy(A);
    await repeated(again, A);
    await clear();

    const late = await basket(A);
    await reprice(A);
    const old = await refused(submit(late), 409, 'checkout_rejected');
    tick();
    const one = await repeated(old, A);
    await clear();
    await repeated(old, A);
    await repeated(one, A);
  });

  describe('with another basket', () => {
    it('is a wish of its own for the maker that already sold one more, also when the other maker is asked for the first time', async () => {
      expect(await sold(async () => {
        await tried(A, B);
        const once = await buy(A);
        await repeated(once, A);
        const failed = await refusedRepeat(once, A, B);
        await accepted(failed, A);
        await accepted(failed, B);
      })).toEqual(counted(3, 1));
    });

    it('is still held back by accepted terms after a part of it was refused by itself', async () => {
      await tried(B);
      const once = await buy(A, B);
      const receipt = await accepted(await refusedRepeat(once, A, B), A);
      await refusedRepeat(once, B);
      await stopped((await repeating(once, A, B))(), receipt);
    });

    it('is not mixed up with a repeat of another purchase that sold more of the same', async () => {
      const [once, big] = [await buy(A), await buy(moreA)];
      const failed = await refusedRepeat(once, A);
      await repeated(big, moreA);
      const receipt = await repeated(once, A);
      await replaced(revise(failed, A), receipt);
    });

    it('holds back only the maker that the next repeat bought', async () => {
      expect(await sold(async () => {
        const once = await buy(A, B);
        const failed = await refusedRepeat(once, A, B);
        await refusedRepeat(once, A); // so that this basket was tried before, and can be repeated from the bigger one
        const receipt = await repeated(once, A);
        await replaced(revise(failed, A), receipt);
        await accepted(failed, B);
      })).toEqual(counted(2, 2));
    });

    it('holds back the maker that the next repeat bought, also when the refused one asked for more makers than the purchase', async () => {
      for (const next of [[A], [A, B]]) {
        expect(await sold(async () => {
          const once = await buy(A);
          await expectStatus(submit((await basket(A, B)).map((offer) => ({ ...offer, digest: 'd'.repeat(64) }))), 409); // tried before, sold nothing
          const failed = await refusedRepeat(once, A, B);
          const receipt = await repeated(once, ...next);
          await replaced(revise(failed, A), receipt);
          if (next.includes(B)) await replaced(revise(failed, B), receipt);
          else await accepted(failed, B);
        })).toEqual(counted(2, 1));
        await clear();
      }
    });

    it('sells it once when the terms are accepted first and the purchase is then repeated, by itself or with the other maker', async () => {
      for (const next of [[A], [A, B]]) {
        expect(await sold(async () => {
          const once = await buy(A);
          await expectStatus(submit((await basket(A, B)).map((offer) => ({ ...offer, digest: 'd'.repeat(64) }))), 409);
          const failed = await refusedRepeat(once, A, B);
          const receipt = await accepted(failed, A);
          await stopped((await repeating(once, ...next))(), receipt);
          await repeated(receipt, ...next);
        })).toEqual(counted(3, next.length - 1));
        await clear();
      }
    });

    it('still repeats the whole purchase after the terms for a part of it were accepted, because that is another basket', async () => {
      expect(await sold(async () => {
        const once = await buy(A, B);
        await expectStatus(submit((await basket(A)).map((offer) => ({ ...offer, digest: 'd'.repeat(64) }))), 409);
        await accepted(await refusedRepeat(once, A), A);
        await repeated(once, A, B);
      })).toEqual(counted(3, 2));
    });

    it('counts more of the same food as the same, and less of it as other food', async () => {
      const once = await buy(A, B);
      for (const part of [A, moreA]) await expectStatus(submit((await basket(part)).map((offer) => ({ ...offer, digest: 'd'.repeat(64) }))), 409);
      const big = await buy(moreA);
      tick();
      const [failed, failedBig] = [await refusedRepeat(once, A), await refusedRepeat(big, moreA)];
      const receipt = await repeated(big, moreA);
      await replaced(revise(failedBig, A), receipt);
      expect((await expectStatus(submit(await basket(A), { repeatOf: once.clientIntentId }), 201)).orders).toHaveLength(1);
      expect(failed.rejected).toHaveLength(1);
    });
  });

  describe('refused only in part', () => {
    it('does not take the rest of the first purchase for the retry of its repeat', async () => {
      expect(await sold(async () => {
        const late = await basket(A, B);
        await reprice(B);
        const once = await expectStatus(submit(late), 201); // only A sells
        tick();
        const failed = await refusedRepeat(once, A, B);
        const current = await refused(revise(once, B), 409, 'checkout_rejected'); // the price has changed since
        tick();
        await accepted(current, B);
        const receipt = await repeated(once, A, B);
        await replaced(revise(failed, B), receipt);
      })).toEqual(counted(2, 2));
    });

    it('is the same wish for the maker who refused, however often the other one sold more in between', async () => {
      const moreB: Part = { ...B, quantity: 2 };
      await tried(A);
      await tried(A, moreB);
      const late = await basket(A, B);
      await reprice(B);
      const once = await expectStatus(submit(late), 201); // only A sells
      tick();
      await repeated(once, A, B);
      const part = await repeated(once, A);
      const receipt = await repeated(part, A, moreB); // for B this still tries what the first purchase did not sell
      await replaced(revise(once, B), receipt);
    });

    it('still sells the rest of a repeat that went through in part, beside the next repeat', async () => {
      expect(await sold(async () => {
        const once = await buy(A, B);
        const late = await repeating(once, A, B);
        await reprice(B);
        const mixed = await expectStatus(late(), 201);
        expect(mixed).toMatchObject({ orders: [{ makerId: A.makerId }], rejected: [{ makerId: B.makerId }] });
        tick();
        await repeated(once, A, B);
        await accepted(mixed, B); // three of each were asked for
      })).toEqual(counted(3, 3));
    });

    it('sells the rest once when the next repeat asks for only that', async () => {
      expect(await sold(async () => {
        const once = await buy(A, B);
        await expectStatus(submit((await basket(B)).map((offer) => ({ ...offer, digest: 'd'.repeat(64) }))), 409);
        const late = await repeating(once, A, B);
        await reprice(B);
        const mixed = await expectStatus(late(), 201);
        tick();
        const receipt = await repeated(once, B);
        await replaced(revise(mixed, B), receipt);
      })).toEqual(counted(2, 2));
    });
  });

  it('is decided in one pass, also after 300 refused repeats of one purchase', async () => {
    const once = await buy(A);
    const failed = await refusedRepeat(once, A);
    await withTx(db, async (tx) => {
      await tx.query('CREATE TEMP TABLE copy ON COMMIT DROP AS SELECT n, gen_random_uuid() AS id FROM generate_series(1, 300) n');
      const from = [failed.clientIntentId];
      await tx.query(
        `INSERT INTO checkout_sessions (id, customer_id, market_id, client_intent_id, body_digest, payment_method_ref, basket_digest, basket_contents_digest,
           terms_digests, status, created_at, processing_receipt, repeat_of_session_id)
         SELECT c.id, s.customer_id, s.market_id, c.id, s.body_digest, s.payment_method_ref, s.basket_digest, s.basket_contents_digest,
           s.terms_digests, 'complete', s.created_at + c.n * interval '1 millisecond', s.processing_receipt, s.repeat_of_session_id
         FROM copy c, checkout_sessions s WHERE s.client_intent_id = $1`, from);
      await tx.query(
        `INSERT INTO checkout_children (session_id, child_key, maker_id, offer_id, status, outcome, created_at, decided_at)
         SELECT c.id, c.id::text, k.maker_id, k.offer_id, 'rejected', k.outcome, k.created_at, k.decided_at
         FROM copy c, checkout_children k JOIN checkout_sessions s ON s.id = k.session_id WHERE s.client_intent_id = $1`, from);
      await tx.query(
        `INSERT INTO purchase_claims (customer_id, market_id, basket_contents_digest, generation, session_id, basket_digest, created_at)
         SELECT h.customer_id, h.market_id, h.basket_contents_digest, h.generation + c.n, c.id, s.basket_digest, s.created_at
         FROM copy c, checkout_sessions s JOIN purchase_claim_heads h USING (customer_id, market_id, basket_contents_digest) WHERE s.client_intent_id = $1`, from);
      await tx.query(
        `UPDATE purchase_claim_heads h SET generation = h.generation + 300 FROM checkout_sessions s
         WHERE s.client_intent_id = $1 AND (h.customer_id, h.market_id, h.basket_contents_digest) = (s.customer_id, s.market_id, s.basket_contents_digest)`, from);
    });
    tick();
    const started = performance.now();
    const receipt = await repeated(once, A);
    await replaced(revise(failed, A), receipt);
    await stopped((await repeating(failed, A))(), receipt);
    expect(performance.now() - started).toBeLessThan(5000); // far above the measured time, far below what a walk for each copy takes
  }, 60_000);
});

describe('migration 038', () => {
  const dir = fileURLToPath(new URL('../../src/db/migrations/', import.meta.url));
  const FILE = '038_checkout_children_session.sql';
  const plan = async (pool: Pool, sql: string, id: string) =>
    (await pool.query(`EXPLAIN ${sql}`, [id])).rows.map((row) => row['QUERY PLAN']).join('\n');

  // 037 belongs to another ticket. It may be there or not, and it may also arrive later.
  it.each(['036', '037'])('adds the index to a database at %s, changes no row, and gives up when the table stays in use', async (last) => {
    const database = await createRunDatabase();
    const pool = createPool(database.url, 5);
    try {
      await pool.query('CREATE TABLE schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
      const files = (await readdir(dir)).filter((name) => name.endsWith('.sql')).sort();
      expect(files).toContain(FILE);
      for (const file of files.filter((name) => name.slice(0, 3) <= last)) {
        const sql = await readFile(path.join(dir, file), 'utf8');
        await withTx(pool, async (tx) => {
          await tx.query(sql);
          await tx.query('INSERT INTO schema_migrations (id) VALUES ($1)', [file]);
        });
      }
      await withTx(pool, seedPeopleAndMarkets);
      await withTx(pool, seedWorld);
      // Purchases with a refused offer that no maker is known for: the indexes from 006 leave those rows out.
      await pool.query(
        `INSERT INTO checkout_sessions (customer_id, market_id, client_intent_id, body_digest, payment_method_ref, basket_digest, basket_contents_digest,
           terms_digests, status, created_at)
         SELECT $1, $2, gen_random_uuid(), repeat('a', 64), 'pm_synthetic', repeat('b', 64), repeat('c', 64), '{}', 'complete', now() FROM generate_series(1, 4000)`,
        [P.buyer1, MARKET]);
      await pool.query(
        `INSERT INTO checkout_children (session_id, child_key, status, outcome, created_at, decided_at)
         SELECT id, id::text || ':' || n, 'rejected', '{"code":"offer_not_found"}', now(), now() FROM checkout_sessions, generate_series(1, 2) n`);
      await pool.query('ANALYZE checkout_children');
      const stored = async () => (await pool.query('SELECT md5(string_agg(c::text, $1 ORDER BY id)) AS all FROM checkout_children c', ['|'])).rows[0].all;
      const before = await stored();
      const { rows: [{ id }] } = await pool.query('SELECT id FROM checkout_sessions LIMIT 1');
      const reads = [ // as intentView, refreshSession and the claim check read them
        'SELECT c.* FROM checkout_children c LEFT JOIN seller_orders o ON o.id = c.seller_order_id WHERE c.session_id = $1 ORDER BY c.maker_id, c.child_key',
        `SELECT 1 FROM checkout_sessions s WHERE s.id = $1 AND EXISTS (SELECT 1 FROM checkout_children c WHERE c.session_id = s.id AND c.status = 'needs_attention')`,
        'SELECT DISTINCT session_id FROM checkout_children WHERE session_id = ANY(ARRAY[$1::uuid])',
      ];
      for (const sql of reads) expect(await plan(pool, sql, id)).toContain('Seq Scan on checkout_children');

      // One purchase being written holds the table. The migration waits 5 seconds, changes nothing and can be run again.
      const sql = await readFile(path.join(dir, FILE), 'utf8');
      const holder = await pool.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('LOCK TABLE checkout_children IN ROW EXCLUSIVE MODE');
        const started = Date.now();
        const outcome = await Promise.race([
          withTx(pool, (tx) => tx.query(sql)).then(() => 'migrated', (error) => error.message as string),
          new Promise<string>((resolve) => { setTimeout(() => resolve('still waiting'), 15_000); }),
        ]);
        expect(outcome).toContain('canceling statement due to lock timeout');
        expect(Date.now() - started).toBeGreaterThan(4000);
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
      }
      const index = async () => (await pool.query(
        `SELECT indexdef FROM pg_indexes WHERE tablename = 'checkout_children' AND indexdef ~ '\\(session_id\\)$'`)).rows;
      expect(await index()).toEqual([]);

      expect(await migrate(pool)).toContain(FILE);
      expect(await index()).toHaveLength(1);
      expect(await migrate(pool)).toEqual([]);
      expect(await stored()).toBe(before);
      await pool.query('ANALYZE checkout_children');
      for (const read of reads) {
        const used = await plan(pool, read, id);
        expect(used).toContain('checkout_children_session');
        expect(used).not.toContain('Seq Scan on checkout_children');
      }
    } finally {
      await pool.end();
      await dropRunDatabase(database.dbName, database);
    }
  }, 120_000);
});
