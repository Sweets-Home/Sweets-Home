import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { createPool } from '../../../../apps/api/src/db/pool';
import { createRunDatabase, retainRunDatabase } from '../../../../apps/api/test/helpers/run-db';
import { assertRunIdentity } from '../../../../apps/api/src/ops/truncate';
import { controlTotals } from '../../../../apps/api/src/ops/control-totals';
import {
  accept,
  api,
  checkoutOne,
  createSandbox,
  drain,
  getOrderAs,
} from '../../../../apps/api/src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS as S } from '../../../../apps/api/src/sandbox/seed';
export async function restore({ sb, owner, row, ap, web, b, m, dir, id, item }: any) {
  const P = S.people;
  row.stage = 'second';
  // The original order is confirmed. Queue another capture and a cancellation refund.
  const result = await checkoutOne(sb, P.buyer1, {
    makerId: C.makers.a,
    listingVersionId: C.versions.maamoul,
    expectedTotalMinor: 1908,
  });
  const pending = (row.pending = result.body.orders[0].sellerOrderId);
  sb.clock.advance(300000);
  await drain(sb);
  assert.equal((await accept(sb, P.makerA, pending)).status, 202);
  const v = (await getOrderAs(sb, P.makerA, id)).body.version;
  assert.equal(
    (
      await api(sb, P.makerA, 'POST', '/v1/orders/' + id + '/maker-cancel', {
        expectedVersion: v,
        reason: 'Synthetic recovery',
        disposition: 'return_to_stock',
      })
    ).status,
    200,
  );
  await sb.app.close();
  const original = sb.deps.pool;
  await assertRunIdentity(original, owner);
  row.before = await controlTotals(original);
  const target = await createRunDatabase(),
    pool = createPool(target.url, 10);
  row.target = target.dbName;
  try {
    await assertRunIdentity(pool, target);
    row.stage = 'copy';
    const docker = (args: string[], input?: Buffer) =>
      execFileSync('docker', args, { input, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
    const service = docker(['ps', '--filter', 'name=ocp-mobile-', '--format', '{{.Names}} {{.Ports}}'])
      .toString()
      .split('\n')
      .filter((line) => line.includes('127.0.0.1:' + new URL(owner.url).port + '->5432/tcp'));
    assert.equal(service.length, 1);
    const name = service[0].split(' ')[0];
    assert(/^ocp-mobile-[0-9a-f-]{36}$/.test(name));
    const archive = docker([
      'exec',
      name,
      'pg_dump',
      '-U',
      'postgres',
      '-Fc',
      '--exclude-table=public.test_run_identity',
      owner.dbName,
    ]);
    docker(
      [
        'exec',
        '-i',
        name,
        'pg_restore',
        '-U',
        'postgres',
        '--no-owner',
        '--no-privileges',
        '--single-transaction',
        '--exit-on-error',
        '-d',
        target.dbName,
      ],
      archive,
    );
    await assertRunIdentity(pool, target);
    row.copy = await controlTotals(pool);
    assert.deepEqual(row.copy, row.before);
    for (const fence of ['1', '0'] as const) {
      row.stage = 'fence-' + fence;
      const app = await createSandbox({
        pool,
        clock: sb.clock,
        fake: sb.fake,
        config: { ...sb.deps.config, DATABASE_URL: target.url, RESTORE_FENCE: fence },
      });
      try {
        await app.app.listen({ host: '127.0.0.1', port: ap });
        await drain(app);
        await drain(app);
        const totals = await controlTotals(pool);
        if (fence === '1') {
          row.fenced = totals;
          assert.deepEqual(totals, row.copy);
          assert.equal(sb.fake.calls.createRefund.length, 0);
          continue;
        }
        row.after = totals;
        assert.equal(sb.fake.chargeCount(), 2);
        assert.equal(sb.fake.calls.createRefund.length, 1);
        const paid = (await getOrderAs(app, P.buyer1, pending)).body;
        assert.equal(paid.status, 'confirmed');
        assert.equal(paid.totals.totalMinor, 1908);
        const refunded = (await getOrderAs(app, P.buyer1, id)).body.payment.refunds;
        assert.equal(refunded.length, 1);
        assert.equal(refunded[0].amountMinor, 2120);
        assert.equal(refunded[0].status, 'settled');
        for (const [key, order, title] of [
          ['refunded', id, 'Canceled'],
          ['confirmed', pending, 'Confirmed'],
        ]) {
          for (const [person, page] of [
            ['buyer', b],
            ['maker', m],
          ] as const) {
            await page.goto(web + '/en/orders/' + order);
            await page
              .getByRole('heading', {
                name: person === 'maker' && order === pending ? 'Confirmed: ready for pickup' : title,
                exact: true,
              })
              .waitFor();
            const receipt = page.locator('.receipt');
            assert((await receipt.innerText()).includes(order === pending ? '19.08' : '21.20'));
            await page.locator('main').screenshot({ path: dir + '/restore-' + key + '-' + person + '.png' });
          }
        }
        assert.deepEqual(await controlTotals(original), row.before);
      } finally {
        await app.app.close();
      }
    }
  } finally {
    await pool.end();
    await retainRunDatabase(target.dbName, target);
  }
}
