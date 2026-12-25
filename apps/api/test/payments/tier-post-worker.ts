import { randomUUID } from 'node:crypto';
import { loadConfig } from '../../src/config';
import { createPool, withTx } from '../../src/db/pool';
import { apply } from '../../src/modules/ledger/tiers/post';
import { FakePaymentProvider } from '../../src/modules/payments/fake-provider';
import { assertRunIdentity, ownRun } from '../../src/ops/truncate';
import { FakeClock } from '../../src/platform/clock';

export interface Work {
  command: Parameters<typeof apply>[2];
  at: string;
  stop: boolean;
}

// Test-only, one IPC request per process. No command-line inputs or polling.
async function run({ command, at, stop }: Work) {
  const url = process.env.DATABASE_URL_TEST;
  if (!process.send || !url || process.env.APP_ENV !== 'test' || process.env.PAYMENT_PROVIDER !== 'fake'
    || process.env.RESTORE_FENCE === '1') throw new Error('owned test worker required');
  const owner = ownRun();
  const config = loadConfig({ APP_ENV: 'test', PAYMENT_PROVIDER: 'fake', DATABASE_URL: url,
    DEV_TOKEN_SECRET: randomUUID(), HANDOFF_CODE_SECRET: randomUUID() });
  const pool = createPool(url, 1);
  const clock = new FakeClock(at);
  const payments = new FakePaymentProvider({ now: () => clock.now() });
  const receipt = await withTx(pool, async tx => {
    await assertRunIdentity(tx, owner);
    return apply(tx, { config, pool, clock, payments }, command);
  });
  // withTx has received COMMIT. Simulate a lost result before any reply or cleanup.
  if (stop && receipt.created) process.exit(73);
  await pool.end();
  process.send(receipt, () => process.disconnect());
}

process.once('message', (work: Work) => {
  // Do not echo test database settings or command data on failure.
  run(work).catch(() => process.exit(1));
});
