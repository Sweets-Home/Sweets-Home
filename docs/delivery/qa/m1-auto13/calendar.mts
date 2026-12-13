import assert from 'node:assert/strict';
import { api, accept, checkoutOne, drain, setupPayment } from '../../../../apps/api/src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS as S } from '../../../../apps/api/src/sandbox/seed';
export async function calendar({ sb, row }: any) {
  const P = S.people;
  const samples: any = {
    spring: ['2026-03-08T05:00:00Z', '2026-03-09T03:59:59.999Z', '2026-03-09T04:00:00Z'],
    fall: [
      '2026-11-01T04:00:00Z',
      '2026-11-01T05:30:00Z',
      '2026-11-01T06:30:00Z',
      '2026-11-02T04:59:59.999Z',
      '2026-11-02T05:00:00Z',
    ],
    december: ['2026-12-07T23:59:00Z', '2026-12-08T00:01:00Z', '2026-12-08T04:59:00Z', '2026-12-08T05:01:00Z'],
  };
  const times: string[] = samples[row.mode];
  sb.clock.set(new Date(Date.parse(times[0]) - 360000).toISOString());
  for (const actor of [P.buyer1, P.buyer2]) await setupPayment(sb, actor);
  row.sales = [];
  row.runs = [];
  const events = times
    .flatMap((time, i) => [
      { i, at: Date.parse(time) - 300000, charge: false },
      { i, at: Date.parse(time), charge: true },
    ])
    .sort((a, b) => a.at - b.at);
  for (const { i, at, charge } of events) {
    sb.clock.set(new Date(at).toISOString());
    await drain(sb);
    row.stage = (charge ? 'capture' : 'submit') + i;
    if (!charge) {
      const actor = i % 2 ? P.buyer2 : P.buyer1;
      const placed = await checkoutOne(sb, actor, {
        makerId: C.makers.a,
        listingVersionId: C.versions.maamoul,
        expectedTotalMinor: 1908,
      });
      assert.equal(placed.status, 201);
      row.sales[i] = { id: placed.body.orders[0].sellerOrderId, at: times[i] };
    } else {
      const id = row.sales[i].id;
      assert.equal((await accept(sb, P.makerA, id)).status, 202);
      await drain(sb);
      const a = (
        await sb.deps.pool.query(
          'SELECT amount_minor,status,provider_object_id FROM payment_attempts WHERE seller_order_id=$1',
          [id],
        )
      ).rows[0];
      assert.equal(a.status, 'succeeded');
      assert.equal(a.amount_minor, 1908);
      Object.assign(row.sales[i], a);
    }
  }
  sb.clock.advance(2 * 86400000);
  const day = times[0].slice(0, 10),
    following = times.at(-1)!.slice(0, 10);
  for (const date of [day, day, following, following]) {
    row.stage = 'import ' + date;
    const r = await api(sb, P.founderA, 'POST', '/v1/ops/reconciliation/runs', {
      marketId: S.markets.pilot,
      localDate: date,
    });
    assert.equal(r.status, 200);
    const { runId, rangeFrom, rangeTo, importedFrom, importedTo, matched, importedNew, openExceptions, ledger } =
      r.body;
    row.runs.push({
      runId,
      date,
      rangeFrom,
      rangeTo,
      importedFrom,
      importedTo,
      matched,
      importedNew,
      open: openExceptions.length,
      ledger,
    });
    assert.equal(matched, date === day ? times.length - 1 : 1);
    assert.equal(openExceptions.length, 0);
    assert.equal(Date.parse(rangeFrom) - Date.parse(importedFrom), 7200000);
    assert.equal(Date.parse(importedTo) - Date.parse(rangeTo), 7200000);
    for (const account of ledger)
      assert.equal(account.openingMinor + account.movementsMinor, account.closingMinor);
    if (row.runs.length % 2 === 0) {
      assert.equal(importedNew, 0);
      assert.deepEqual(ledger, row.runs.at(-2).ledger);
    }
    if (date === following)
      for (const account of ledger)
        assert.equal(
          account.openingMinor,
          row.runs[0].ledger.find((l: any) => l.account === account.account)?.closingMinor ?? 0,
        );
  }
}
