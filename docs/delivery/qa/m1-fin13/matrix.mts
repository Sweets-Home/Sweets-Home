import { requestRefund } from '../../../../apps/api/src/modules/payments/refunds';
import { source } from '../m1-auto-1212/fixture.mts';
import { withOwnedSandboxDatabase } from '../../../../apps/api/src/sandbox/seed-cli';
import { withTx } from '../../../../apps/api/src/db/pool';
import { seedWorld, CATALOG_IDS as C, SANDBOX_IDS as S } from '../../../../apps/api/src/sandbox/seed';
import {
  api,
  createSandbox,
  setupPayment,
  placeConfirmedOrder,
  getOrderAs,
  drain,
} from '../../../../apps/api/src/sandbox/driver';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
const [label, ...modes] = process.argv.slice(2);
assert(label && modes.length && [label, ...modes].every((x) => /^[a-z0-9-]+$/.test(x)));
const dir = new URL('./' + label + '/', import.meta.url);
mkdirSync(dir);
const P = S.people,
  M = S.markets;
for (const mode of modes) {
  const amount = mode.startsWith('cash') ? Number(mode.slice(4)) : 0;
  const big = amount > 0 || mode === 'dual';
  const row: any = { source, mode, at: new Date(), stage: 'start', status: 'BLOCKED', events: [] };
  try {
    await withOwnedSandboxDatabase(async (pool, config, owner) => {
      row.db = owner.dbName;
      await withTx(pool, seedWorld);
      const sb = await createSandbox({ pool, config });
      const sql = async (q: string, args: any[] = []) => (await pool.query(q, args)).rows;
      const people: Record<string, string> = {
        sup: P.support,
        platform: P.founderA,
        buyer: P.buyer1,
        maker: P.makerA,
      };
      try {
        for (const [name, roles] of Object.entries({
          lead: ['LEAD'],
          fin: ['FIN'],
          own: ['OWN'],
          dual: ['LEAD', 'FIN'],
          outside: ['FIN'],
          ops: ['OPS'],
        })) {
          const pid = (people[name] = randomUUID());
          await sql("INSERT INTO persons(id,display_name,email,preferred_language) VALUES($1,$2,$3,'en')", [
            pid,
            'Synthetic ' + name,
            name + '@example.test',
          ]);
          for (const role of roles)
            await sql('INSERT INTO role_grants(person_id,role,market_id,granted_at) VALUES($1,$2,$3,$4)', [
              pid,
              role,
              role === 'OWN' ? null : name === 'outside' ? M.london : M.pilot,
              sb.clock.now(),
            ]);
        }

        if (big)
          assert.equal(
            (
              await api(sb, P.makerA, 'POST', '/v1/listings/' + C.listings.brownies + '/stock', {
                quantity: 14,
                reason: 'Isolated boundary fixture',
              })
            ).body.onHand,
            15,
          );
        await setupPayment(sb, P.buyer1);
        if (mode === 'delayed') sb.fake.deferFees = true;
        const id = (row.order = await placeConfirmedOrder(sb, P.buyer1, {
          makerId: C.makers.a,
          makerPersonId: P.makerA,
          listingVersionId: C.versions.brownies,
          quantity: big ? 15 : 1,
          expectedTotalMinor: big ? 31800 : 2120,
        }));
        const call = async (who: string, tag: string, url: string, body?: any, key?: string) => {
          const r = await api(sb, people[who], body ? 'POST' : 'GET', url, body, { idempotencyKey: key });
          const v = r.body.error ?? r.body;
          row.events.push({
            who,
            tag,
            http: r.status,
            code: v.code,
            state: v.status,
            aggregate: v.aggregateMinor,
            slots: v.requiredSlots,
            revision: v.revision,
            remaining: v.refundableMinor,
            request: v.requestId,
            replayed: r.headers['idempotent-replayed'],
            imported: v.imported,
            matched: v.matched,
            run: v.runId,
          });
          return r;
        };
        const propose = (n: number, kind = 'manual-refunds') =>
          call('sup', 'propose-' + n, '/v1/ops/approvals/' + kind, {
            orderId: id,
            amountMinor: n,
            reason: 'Synthetic adjustment',
          });
        const decide = (who: string, a: any, key?: string) =>
          call(
            who,
            'decision',
            '/v1/ops/approvals/' + a.requestId + '/decisions',
            { termsHash: a.termsHash, decision: 'approve' },
            key,
          );
        const count = () => sb.fake.calls.createRefund.length;
        const state = async () => {
          await drain(sb);
          await drain(sb);
          return count();
        };
        const pi = (await sql('SELECT provider_object_id AS ref FROM payment_attempts'))[0].ref;
        row.payment = pi;
        row.stage = 'exercise';
        if (mode === 'delayed') {
          const version = (await getOrderAs(sb, P.makerA, id)).body.version;
          assert.equal(
            (
              await api(sb, P.makerA, 'POST', '/v1/orders/' + id + '/maker-cancel', {
                expectedVersion: version,
                reason: 'Synthetic cancellation',
                disposition: 'waste',
              })
            ).status,
            200,
          );
          await drain(sb);
          const tx = (
            await sb.fake.listTransactions({ from: new Date('2026-12-07'), to: new Date('2026-12-08') })
          ).find((t) => t.objectId === pi)!;
          row.transaction = tx.transactionId;
          const run = async () => {
            const r = await call('platform', 'import', '/v1/ops/reconciliation/runs', {
              marketId: M.pilot,
              localDate: '2026-12-07',
            });
            assert.equal(r.status, 200);
            return r.body;
          };
          const owed = async () =>
            (await api(sb, P.makerA, 'GET', '/v1/maker/statement')).body.totals.ledgerOwedToMakerMinor;
          row.amounts = [await owed()];
          assert.equal(row.amounts[0], 0);
          sb.clock.advance(300000);
          assert.equal((await run()).matched, 2);
          assert.equal((await run()).importedNew, 0);
          row.amounts.push(await owed());
          const list = sb.fake.listTransactions.bind(sb.fake);
          let release!: () => void, started!: () => void;
          const gate = new Promise<void>((r) => (release = r)),
            seen = new Promise<void>((r) => (started = r));
          sb.fake.listTransactions = async (range) => {
            sb.fake.listTransactions = list;
            const old = await list(range);
            started();
            await gate;
            return old;
          };
          const delayed = run();
          try {
            await Promise.race([
              seen,
              delayed.then(() => {
                throw Error('missing report');
              }),
            ]);
            for (const [fee, delta] of [
              [70, -21],
              [75, 5],
            ]) {
              sb.clock.advance(60000);
              sb.fake.setFee(tx.transactionId, fee);
              const report = await run();
              const issue = report.openExceptions[0];
              assert.equal(issue.actualMinor, 2120 - fee);
              const explain = () =>
                call('platform', 'explain', '/v1/ops/reconciliation/exceptions/' + issue.id + '/explain', {
                  explanation: 'Synthetic correction',
                  feeCorrectionMinor: delta,
                });
              assert.equal((await explain()).status, 200);
              assert.equal((await explain()).status, 409);
              assert.equal((await run()).importedNew, 0);
              row.amounts.push(await owed());
            }
          } finally {
            release();
            await delayed;
          }
          assert.equal((await delayed).openExceptions.length, 0);
          row.amounts.push(await owed());
          assert.deepEqual(row.amounts, [0, -91, -70, -75, -75]);
          row.fees = await sql(
            'SELECT o.fee_minor,o.net_minor FROM provider_balance_observations o JOIN provider_balance_movements m ON m.id=o.movement_id WHERE m.transaction_id=$1 ORDER BY o.fee_minor',
            [tx.transactionId],
          );
          assert.deepEqual(
            row.fees.map((t) => t.fee_minor + t.net_minor),
            [2120, 2120, 2120],
          );
        } else if (mode === 'roles' || mode === 'parallel') {
          const run = (who: string) =>
            call(who, 'run', '/v1/ops/reconciliation/runs', { marketId: M.pilot, localDate: '2026-12-07' });
          if (mode === 'roles') {
            sb.fake.overrideCurrency(pi, 'GBP');
            const stray = await sb.fake.createCharge({
              operationKey: 'synthetic-stray',
              currency: 'USD',
              amountMinor: 700,
              customerRef: 'cus_synthetic',
              paymentMethodRef: 'pm_fake_visa',
              metadata: {},
            });
            sb.fake.setReportedAt(stray.objectId, new Date('2026-12-07T04:00:00Z'));
            const report = (await run('platform')).body;
            const missing = report.openExceptions.find((x: any) => x.kind === 'missing_internal');
            assert(
              missing &&
                missing.ownerRole === 'FIN' &&
                missing.ownerId === P.founderA &&
                missing.marketId === null,
            );
            assert(
              report.openExceptions.some((x: any) => x.kind === 'currency_mismatch' && x.sellerOrderId === id),
            );
            row.issues = report.openExceptions.map((x: any) => [x.id, x.kind, x.marketId, x.ownerRole]);
            for (const who of Object.keys(people)) {
              const f = who === 'platform',
                scoped = ['fin', 'own', 'dual', 'platform'].includes(who);
              const result = await run(who);
              const base = '/v1/ops/reconciliation/exceptions';
              const q = await call(who, 'queue', base + '?queue=unattributed');
              const list = await call(who, 'market', base + '?marketId=' + M.pilot);
              const trail = await call(who, 'trail', '/v1/ops/orders/' + id + '/money-trail');
              for (const x of [result, q, list, trail])
                if (!f)
                  assert(
                    !JSON.stringify(x.body).includes(missing.id) &&
                      !JSON.stringify(x.body).includes(stray.objectId),
                  );
              assert.equal(q.status, f ? 200 : 403);
              assert.equal(list.status, scoped ? 200 : 403);
              if (scoped && who !== 'own') {
                assert.equal(result.status, 200);
                assert.equal(result.body.imported, f);
                assert.equal(result.body.matched, 0);
              } else assert([403, 404].includes(result.status));
              assert.equal(trail.status, scoped || who === 'ops' ? 200 : 403);
              if (!f)
                assert.equal(
                  (
                    await call(who, 'explain-stray', base + '/' + missing.id + '/explain', {
                      explanation: 'Synthetic review',
                      feeCorrectionMinor: 1,
                    })
                  ).status,
                  403,
                );
            }
          } else {
            const tx = (
              await sb.fake.listTransactions({ from: new Date('2026-12-07'), to: new Date('2026-12-08') })
            ).find((t) => t.objectId === pi)!;
            assert.equal((await run('platform')).body.matched, 1);
            sb.fake.setFee(tx.transactionId, 92);
            const runs = await Promise.all([run('platform'), run('platform')]);
            const issues = runs.map((r) => r.body.openExceptions[0]);
            row.issue = issues[0].id;
            assert.equal(issues[1].id, row.issue);
            const explain = (who: string) =>
              call(who, 'explain', '/v1/ops/reconciliation/exceptions/' + row.issue + '/explain', {
                explanation: 'Synthetic observed difference',
                feeCorrectionMinor: 1,
              });
            assert.equal((await explain('sup')).status, 403);
            const replies = await Promise.all([explain('fin'), explain('platform')]);
            assert.deepEqual(replies.map((x) => x.status).sort(), [200, 409]);
            assert.equal((await run('platform')).body.openExceptions.length, 0);
            assert.equal((await sql("SELECT id FROM journals WHERE kind='reconciliation_correction'")).length, 1);
          }
        } else {
          for (const person of [P.buyer1, P.makerA])
            assert.equal(
              (await api(sb, person, 'POST', '/v1/orders/' + id + '/handoffs/confirm', {})).status,
              200,
            );
          await drain(sb);
          assert.equal((await getOrderAs(sb, P.buyer1, id)).body.status, 'completed');
          if (mode === 'alloc') {
            const a = (await propose(1200)).body;
            assert.equal((await decide('sup', a)).body.status, 'approved');
            sb.fake.scriptRefunds('fail');
            assert.equal(await state(), 1);
            const attemptId = (await sql('SELECT id FROM payment_attempts WHERE seller_order_id=$1', [id]))[0].id;
            const other = (row.other = await placeConfirmedOrder(sb, P.buyer1, {
              makerId: C.makers.a,
              makerPersonId: P.makerA,
              listingVersionId: C.versions.maamoul,
              expectedTotalMinor: 1908,
            }));
            const alloc = (sellerOrderId: string) =>
              withTx(pool, (tx) =>
                requestRefund(tx, {
                  sellerOrderId,
                  attemptId,
                  amountMinor: 920,
                  reason: 'Synthetic competing claims',
                  currency: 'USD',
                  remedyKey: randomUUID(),
                  now: sb.clock.now(),
                }),
              );
            await assert.rejects(alloc(other), /refund_capture_mismatch/);
            row.otherRejected = true;
            const lock = await pool.connect();
            let both;
            try {
              await lock.query('BEGIN');
              await lock.query('SELECT id FROM payment_attempts WHERE id=$1 FOR UPDATE', [attemptId]);
              const pid = (await lock.query('SELECT pg_backend_pid() pid')).rows[0].pid;
              both = Promise.allSettled([alloc(id), alloc(id)]);
              for (let i = 0; i < 80; i++) {
                const w = await sql(
                  "SELECT pid,pg_blocking_pids(pid) blockers FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query ILIKE '%payment_attempts%FOR UPDATE%'",
                );
                if (w.length === 2 && w.some((e) => e.blockers.includes(pid))) {
                  row.lock = { pid, waiters: w };
                  break;
                }
                await wait(50);
              }
            } finally {
              await lock.query('ROLLBACK');
              lock.release();
            }
            const outcomes = await both!;
            assert(row.lock);
            row.outcomes = outcomes.map((x) => x.status).sort();
            assert.deepEqual(row.outcomes, ['fulfilled', 'rejected']);
            assert.match(String(outcomes.find((x) => x.status === 'rejected')!.reason), /refund_exceeds_capture/);
            assert.equal(await state(), 2);
            row.reserved = await sql('SELECT amount_minor FROM refund_reservations ORDER BY amount_minor');
            assert.deepEqual(row.reserved, [{ amount_minor: 920 }, { amount_minor: 1200 }]);
          } else if (amount || mode === 'dual') {
            const n = amount || 7501;
            const a = (await propose(n)).body;
            assert.deepEqual(
              a.requiredSlots,
              n <= 1500
                ? [['SUP', 'LEAD', 'OWN']]
                : n <= 7500
                  ? [['LEAD', 'OWN']]
                  : [n > 25000 ? ['OWN'] : ['LEAD', 'OWN'], ['FIN']],
            );
            const remote = await decide('outside', a);
            assert.equal(remote.status, 404);
            assert(!remote.body.error.termsHash && !remote.body.error.aggregateMinor);
            assert.equal((await decide(n > 25000 ? 'lead' : n > 1500 ? 'sup' : 'ops', a)).status, 403);
            const actor = mode === 'dual' ? 'dual' : n > 25000 ? 'own' : n > 1500 ? 'lead' : 'sup';
            const sign = await decide(actor, a);
            assert.equal(sign.body.status, n > 7500 ? 'pending' : 'approved');
            if (n > 7500) {
              assert.equal((await decide(actor, a)).body.error.code, 'same_person_already_approved');
              assert.equal(await state(), 0);
              assert.equal((await decide('fin', a)).body.status, 'approved');
            }
            assert.equal(count(), 0);
            assert.equal(await state(), 1);
          } else if (mode === 'race') {
            const lock = await pool.connect();
            let both;
            try {
              await lock.query('BEGIN');
              await lock.query('SELECT id FROM seller_orders WHERE id=$1 FOR UPDATE', [id]);
              const pid = (await lock.query('SELECT pg_backend_pid() pid')).rows[0].pid;
              both = Promise.all([propose(1000), propose(1000)]);
              for (let i = 0; i < 80; i++) {
                const w = await sql(
                  "SELECT pid,pg_blocking_pids(pid) blockers FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query ILIKE '%seller_orders%FOR UPDATE%'",
                );
                if (w.length >= 2) {
                  row.lock = { pid, waiters: w };
                  break;
                }
                await wait(50);
              }
            } finally {
              await lock.query('ROLLBACK');
              lock.release();
            }
            const proposals = (await both!).map((x) => x.body).sort((a, b) => a.aggregateMinor - b.aggregateMinor);
            assert(row.lock);
            assert.deepEqual(
              proposals.map((x) => x.aggregateMinor),
              [1000, 2000],
            );
            const [first, second] = proposals;
            assert.equal((await decide('sup', second)).status, 403);
            const changed = await decide('sup', first);
            assert.equal(changed.body.error.code, 'terms_changed');
            assert.equal(changed.body.error.aggregateMinor, 2000);
            assert.equal((await decide('sup', { ...first, termsHash: changed.body.error.termsHash })).status, 403);
            assert.equal(await state(), 0);
          } else if (mode === 'same') {
            const a = (await propose(500, 'goodwill-credits')).body;
            await propose(500);
            const key = randomUUID();
            const stale = await decide('sup', a, key);
            assert.equal(stale.status, 409);
            assert.equal(stale.body.error.aggregateMinor, 1000);
            assert.deepEqual(stale.body.error.requiredSlots, a.requiredSlots);
            const replay = await decide('sup', a, key);
            assert.deepEqual(replay.body, stale.body);
            assert.equal(replay.headers['idempotent-replayed'], 'true');
            assert.equal(
              (await decide('sup', { ...a, termsHash: stale.body.error.termsHash })).body.status,
              'approved',
            );
            assert.equal(await state(), 0);
            row.credits = await sql('SELECT amount_minor FROM customer_credits');
            assert.deepEqual(row.credits, [{ amount_minor: 500 }]);
          } else if (mode === 'reserved') {
            const a = (await propose(1200)).body;
            assert.equal((await decide('sup', a)).body.status, 'approved');
            sb.fake.scriptRefunds('fail');
            assert.equal(await state(), 1);
            for (const n of [1000, 1200]) assert.equal((await propose(n)).body.error.refundableMinor, 920);
            const b = (await propose(500, 'goodwill-credits')).body;
            assert.equal(b.aggregateMinor, 1700);
            assert.equal((await decide('sup', b)).status, 403);
            const failed = (await sql("SELECT id FROM refunds WHERE status='failed'"))[0].id;
            const retry = (who: string, k: string) =>
              call(
                who,
                'retry',
                '/v1/ops/refunds/' + failed + '/retry',
                { reason: 'Synthetic verified failure' },
                k,
              );
            const key = randomUUID();
            assert.equal((await retry('sup', randomUUID())).status, 403);
            assert.equal((await retry('fin', randomUUID())).status, 403);
            const [x, y] = await Promise.all([retry('platform', key), retry('platform', key)]);
            assert.equal(x.status, 201);
            assert.equal(y.status, 201);
            assert.deepEqual(x.body, y.body);
            assert.equal(await state(), 2);
          } else throw Error('unknown');
        }
        row.stage = 'readback';
      } finally {
        row.stock = await sql('SELECT held,on_hand FROM stock_items WHERE listing_id=$1', [C.listings.brownies]);
        row.refunds = await sql(
          'SELECT r.id,r.status,r.provider_object_id,r.reservation_id,s.amount_minor FROM refunds r JOIN refund_reservations s ON s.id=r.reservation_id ORDER BY r.attempt_no',
        );
        row.journals = await sql(
          'SELECT j.id,j.kind,sum(p.amount_minor) balance FROM journals j JOIN postings p ON p.journal_id=j.id GROUP BY j.id ORDER BY j.id',
        );
        row.decisions = await sql(
          'SELECT request_id,revision,slot_index,role,person_id FROM approval_decisions ORDER BY request_id,revision,slot_index',
        );
        await sb.app.close();
      }
      if (mode === 'reserved') {
        assert.deepEqual(
          row.refunds.map((x: any) => x.status),
          ['superseded', 'settled'],
        );
        assert.equal(row.refunds[0].reservation_id, row.refunds[1].reservation_id);
      }
      assert(row.journals.length && row.journals.every((j: any) => Number(j.balance) === 0));
      if (big) {
        assert.equal(row.refunds[0].amount_minor, amount || 7501);
        assert.equal(row.refunds[0].status, 'settled');
        assert.deepEqual(row.stock, [{ held: 0, on_hand: 0 }]);
      }
    });
    row.status = 'PASS';
  } catch (e: any) {
    row.error = [
      e.name,
      e.code,
      e.stack
        ?.split('\n')
        .find((l: string) => l.includes('matrix.mts:'))
        ?.split('matrix.mts:')
        .pop(),
    ];
    process.exitCode = 1;
  }
  writeFileSync(new URL(mode + '.json', dir), JSON.stringify(row, null, 2) + '\n', { flag: 'wx' });
  console.log(mode, row.status, row.error ?? '');
  if (row.status !== 'PASS' && row.stage === 'start') break;
}
