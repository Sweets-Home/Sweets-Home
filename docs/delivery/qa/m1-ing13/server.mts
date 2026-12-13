import { source } from '../m1-auto-1212/fixture.mts';
import { withOwnedSandboxDatabase } from '../../../../apps/api/src/sandbox/seed-cli';
import { seedWorld, SANDBOX_IDS } from '../../../../apps/api/src/sandbox/seed';
import { withTx } from '../../../../apps/api/src/db/pool';
import { createSandbox, setupPayment } from '../../../../apps/api/src/sandbox/driver';
import { once } from 'node:events';

process.env.BUILD_ID = 'ingredient-' + source.slice(0, 8);
await withOwnedSandboxDatabase(async (pool, config) => {
  await withTx(pool, seedWorld);
  const sb = await createSandbox({ pool, config });
  try {
    await setupPayment(sb, SANDBOX_IDS.people.buyer1);
    await sb.app.listen({ host: '127.0.0.1', port: 33831 });
    console.log(process.env.BUILD_ID, 'ready. Press Enter after review.');
    await once(process.stdin, 'data');
    process.stdin.pause();
    const { rows } = await pool.query('SELECT count(*) AS orders FROM seller_orders');
    console.log('Seller orders', rows[0].orders);
  } finally {
    await sb.app.close();
  }
});
