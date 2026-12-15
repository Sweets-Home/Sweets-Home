import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { withOwnedSandboxDatabase } from './src/sandbox/seed-cli';
import { CATALOG_IDS as C, SANDBOX_IDS as S, seedWorld } from './src/sandbox/seed';
import { api, createSandbox, drain, getOrderAs, placeConfirmedOrder, setupPayment } from './src/sandbox/driver';
import { withTx } from './src/db/pool';
import { jobHandlers } from './src/jobs/registry';
import { routeModules } from './src/routes';
import { caseRoutes } from './src/modules/operations/cases/routes';
import { EXTERNAL_EFFECT_JOB_KINDS } from './src/platform/jobs';

const mode = process.argv[2];
assert(['baseline', 'registered', 'browser', 'native'].includes(mode));
const folder = process.env.QA_OUTPUT!;
const tree = process.env.QA_TREE!;
assert(/^[a-f0-9]{40}$/.test(tree));
assert.equal(process.env.APP_ENV, 'test');
assert.equal(process.env.PAYMENT_PROVIDER, 'fake');
assert.equal(process.env.KEEP_TEST_DB, '1');
const connection = new URL(process.env.DATABASE_URL_TEST_ADMIN!);
assert.equal(connection.hostname, '127.0.0.1');
assert.equal(connection.pathname, '/postgres');
process.env.DATABASE_URL = connection.href;
process.env.BUILD_ID = 'qa-' + tree.slice(0, 10);
process.env.DEV_TOKEN_SECRET = randomUUID();
process.env.HANDOFF_CODE_SECRET = randomUUID();
if (mode === 'browser') {
  const { freePort } = await import('./browser.mts');
  process.env.CORS_ORIGINS = 'http://127.0.0.1:' + await freePort();
}
const result = await withOwnedSandboxDatabase(async (pool, config, owner) => {
  await withTx(pool, seedWorld);
  const sb = await createSandbox({ pool, config });
  const P = S.people;
  try {
    const registration = {
      cases: routeModules.includes(caseRoutes),
      timer: !!jobHandlers['case.deadline'],
      fenced: (EXTERNAL_EFFECT_JOB_KINDS as readonly string[]).includes('payout.send'),
    };
    const expected = mode !== 'baseline';
    assert.deepEqual(registration, { cases: expected, timer: expected, fenced: expected });
    await setupPayment(sb, P.buyer1);
    const orderId = await placeConfirmedOrder(sb, P.buyer1, { makerId: C.makers.a, makerPersonId: P.makerA,
      listingVersionId: C.versions.brownies, expectedTotalMinor: 2120 });
    for (const person of [P.buyer1, P.makerA]) {
      assert.equal((await api(sb, person, 'POST', '/v1/orders/' + orderId + '/handoffs/confirm', {})).status, 200);
    }
    const receipt = (await getOrderAs(sb, P.buyer1, orderId)).body;
    assert.equal(receipt.status, 'completed');
    const lineId = receipt.items[0].lineId;
    const list = '/v1/orders/' + orderId + '/cases';
    const initial = await api(sb, P.buyer1, 'GET', list);
    const info = { mode, tree, db: owner.dbName, registration, orderId, initialStatus: initial.status };
    if (!expected) {
      assert.equal(initial.status, 404);
      return info;
    }
    assert.equal(initial.status, 200);
    assert.deepEqual(initial.body.cases, []);
    if (mode === 'native') {
      const { existsSync } = await import('node:fs');
      const { setTimeout: sleep } = await import('node:timers/promises');
      const url = await sb.app.listen({ host: '127.0.0.1', port: 0 });
      const ready = { ...info, url, build: process.env.BUILD_ID };
      await writeFile(join(folder, 'ready.json'), JSON.stringify(ready));
      console.log(JSON.stringify(ready));
      const end = Date.now() + 60 * 60 * 1000;
      while (Date.now() < end && !existsSync(join(folder, 'stop'))) await sleep(1000);
      const final = await api(sb, P.buyer1, 'GET', list);
      assert.equal(final.status, 200);
      return { ...info, caseIds: final.body.cases.map((item: { caseId: string }) => item.caseId) };
    }
    if (mode === 'browser') {
      const { exercise } = await import('./browser.mts');
      return { ...info, ...await exercise(sb, orderId, folder) };
    }
    const statement = 'Synthetic missing portion after pickup';
    const idempotencyKey = randomUUID();
    const open = () => api(sb, P.buyer1, 'POST', list, { issue: 'missing_item', lineIds: [lineId], statement },
      { idempotencyKey });
    const first = await open();
    assert.equal(first.status, 201);
    assert.deepEqual((await open()).body, first.body);
    const { caseId } = first.body;
    const path = '/v1/cases/' + caseId;
    const get = (person: string) => api(sb, person, 'GET', path);
    for (const person of [P.buyer2, P.makerB]) assert.equal((await get(person)).status, 404);
    const maker = await get(P.makerA);
    assert.equal(maker.status, 200);
    assert(!JSON.stringify(maker.body).includes(statement));
    assert.equal((await get(P.buyer1)).body.events[0].details.statement, statement);
    assert.equal((await api(sb, P.makerA, 'POST', path + '/actions',
      { type: 'statement', expectedVersion: 1, statement: 'Synthetic packing slip attached' })).status, 200);
    const before = (await get(P.buyer1)).body;
    assert.equal(before.events.length, 2);
    assert(!JSON.stringify(before).includes('Synthetic packing slip'));
    sb.clock.advance(73 * 3600000);
    await drain(sb);
    const after = (await get(P.buyer1)).body;
    assert.equal(after.status, before.status);
    assert.equal(after.version, before.version);
    assert(!after.decision);
    const done = await pool.query("SELECT count(*)::int AS n FROM jobs WHERE kind='case.deadline' AND status='done' AND operation_key LIKE $1", ['case.deadline:' + caseId + ':%']);
    assert(done.rows[0].n > 0);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM refunds')).rows[0].n, 0);
    return { ...info, caseId, status: after.status, completedTimers: done.rows[0].n, refunds: 0 };
  } finally { await sb.app.close(); }
}, true);
await writeFile(join(folder, 'result.json'), JSON.stringify(result.value, null, 2) + '\n');
console.log(JSON.stringify(result.value));
