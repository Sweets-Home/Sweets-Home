/** Read-only typed-client proof for all three current native/human orders. No credentials/config exports. */
import { source } from './environment.mts';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createApiClient, ApiError } from '../../../../packages/contracts/src/client';
import { createPool } from '../../../../apps/api/src/db/pool';
const directory = new URL('./native/', import.meta.url);
const session = JSON.parse(await readFile(new URL('active-session.json', directory), 'utf8'));
assert.equal(session.source, source); assert.equal(session.provider, 'fake'); assert.equal(session.runId, 'a29f943addfe');
assert.equal(session.apiUrl, 'http://127.0.0.1:33741');
const guest = createApiClient({ baseUrl: session.apiUrl, getToken: () => null });
async function as(id: string) { const login = await guest.signIn(id); return createApiClient({ baseUrl: session.apiUrl, getToken: () => login.token }); }
const buyer1 = await as('00000000-0000-4000-8000-000000000021');
const buyer2 = await as('00000000-0000-4000-8000-000000000022');
const finance = await as('00000000-0000-4000-8000-000000000001');
const maker = await as('00000000-0000-4000-8000-000000000011');
const histories = [await buyer1.intents(), await buyer2.intents()];
assert.equal(histories[0].intents.length, 1); assert.equal(histories[1].intents.length, 2);
const observations=[]; const denied=[];
for (const [index,history] of histories.entries()) {
  const owner = index===0 ? buyer1 : buyer2;
  const other = index===0 ? buyer2 : buyer1;
  for (const intent of history.intents) {
    await assert.rejects(other.intent(intent.clientIntentId),e=>e instanceof ApiError && e.status===404);
    denied.push({ intentId:intent.clientIntentId,otherBuyerStatus:404 });
    const receipt=await owner.intent(intent.clientIntentId);
    for (const entry of receipt.orders) {
      await assert.rejects(other.order(entry.sellerOrderId),e=>e instanceof ApiError && e.status===404);
      const order=await owner.order(entry.sellerOrderId);
      const trail=await finance.ops.moneyTrail(order.id);
      observations.push({ buyer:index+1,clientIntentId:intent.clientIntentId,orderId:order.id,status:order.status,
        totalMinor:order.totals.totalMinor,payment:order.payment,otherBuyerOrderStatus:404,
        charges:trail.charges.map(x=>({ providerObjectId:x.providerObjectId,status:x.status,amountMinor:x.amountMinor })),
        refunds:trail.refunds.map(x=>({ providerRefundId:x.providerRefundId,status:x.status,amountMinor:x.amountMinor })),
        journals:trail.journals,makerPayable:trail.makerPayable,adjustments:trail.adjustments });
    }
  }
}
const pool=createPool(`postgres://sah:sah_local_only@127.0.0.1:56321/${session.dbName}`,1);
try {
  assert.equal((await pool.query('SELECT run_id FROM test_run_identity')).rows[0].run_id,session.runId);
  const stock=(await pool.query('SELECT listing_id,on_hand,held,on_hand-held AS available FROM stock_items ORDER BY listing_id')).rows;
  const balances=(await pool.query('SELECT journal_id,currency,sum(amount_minor)::int AS balance FROM postings GROUP BY journal_id,currency ORDER BY journal_id')).rows;
  assert.ok(balances.every(x=>x.balance===0));
  const report={status:'PASS',source,runId:session.runId,observedAt:new Date().toISOString(),
    surface:'Read-only API/SQL verification; no new phone actions',observations,denied,stock,balances,makerStatement:await maker.statement()};
  await writeFile(new URL('additional-order-audit.json',directory),JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  console.log(JSON.stringify({status:'PASS',orders:observations.map(x=>({id:x.orderId,status:x.status,charges:x.charges,refunds:x.refunds,payable:x.makerPayable})),
    crossBuyerReceiptDenials:denied.length,crossBuyerOrderDenials:observations.length,unbalancedJournals:0,stock}));
} finally { await pool.end(); }
