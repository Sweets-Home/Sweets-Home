import { z } from 'zod';
import { withTx, type Tx } from '../db/pool';
import { currentSetting } from '../modules/identity/governance/records';
import { queueWeekClose } from '../modules/ledger/tiers/close';
import { weekBounds, weekScope, type WeekKey } from '../modules/ledger/tiers/weeks';
import { governingPolicy } from '../modules/markets/tier-policy';
import { uuid } from '../modules/orders/validation';
import { fakeSandboxEnabled } from '../sandbox/offset-clock';
import { SANDBOX_IDS } from '../sandbox/seed';
import type { Deps } from './deps';
import { RetryLater } from './jobs';

const request = z.strictObject({
  makerIds: z.array(uuid).min(1).max(100),
  localStart: z.iso.date().refine(day => new Date(day + 'T00:00:00Z').getUTCDay() === 1, 'expected a Monday'),
});

async function enqueue(tx: Tx, key: WeekKey, now: Date, end: Date) {
  if (await queueWeekClose(tx, key, now)) return 1;
  // A retry can legitimately move the due time, never the job identity.
  const { rows: [existing] } = await tx.query<{ status: string }>(`SELECT status FROM jobs WHERE operation_key=$1 AND kind='tier.close'
    AND payload=$2::jsonb AND (due_at=$3 OR (attempts>0 AND due_at>$3))`,
  ['tier.close:' + key.makerId + ':' + key.localStart, JSON.stringify(key), end]);
  if (!existing) throw new Error('week close job conflict');
  if (existing.status === 'dead' || existing.status === 'done') {
    // A worker may have committed its version since the scope read.
    const closed = await tx.query(`SELECT 1 FROM maker_weeks WHERE maker_id=$1 AND local_start=$2
      AND ends_at=$3 AND state='closed' LIMIT 1`, [key.makerId, key.localStart, end]);
    if (!closed.rowCount) throw new Error('terminal week close requires reconciliation');
  }
  return 0;
}

/** One explicitly selected elapsed pilot week. The registered worker owns
 * calculation and publication. Late corrections still use qualification.changed. */
export async function scheduleProjectionWeeks(deps: Deps, input: z.input<typeof request>) {
  if (!fakeSandboxEnabled(deps.config)) throw new Error('Week scheduling fenced');
  const { FakePaymentProvider } = await import('../modules/payments/fake-provider');
  function assertEnabled() {
    if (!fakeSandboxEnabled(deps.config) || !(deps.payments instanceof FakePaymentProvider)) {
      throw new Error('Week scheduling fenced');
    }
  }
  assertEnabled();
  const { makerIds, localStart } = request.parse(input);
  const ids = [...new Set(makerIds)];
  const pilot = SANDBOX_IDS.markets.pilot;

  async function write(tx: Tx) {
    assertEnabled();
    const { rows } = await tx.query<{ id: string; active: boolean; activated: Date | null }>(`
      SELECT id,status='active' AND suspension_request_id IS NULL AS active,activated_at AS activated
      FROM makers WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE`, [ids]);
    if (rows.length !== ids.length) throw new Error('unknown maker');
    const { rows: [market] } = await tx.query<{ active: boolean; timezone: string }>(`
      SELECT state='active' AS active,timezone FROM markets WHERE id=$1 AND code='US-MD-PILOT'
        AND country='US' AND region='MD' AND currency='USD' AND timezone='America/New_York' FOR SHARE`, [pilot]);
    if (!market) throw new Error('invalid pilot market');
    const { startsAt, endsAt } = weekBounds(localStart, market.timezone);
    const now = deps.clock.now();
    if (!(now >= endsAt)) throw new RetryLater('week has not ended');
    const opening = await governingPolicy(tx, pilot, startsAt);

    let queued = 0;
    for (const maker of rows) {
      const key = { makerId: maker.id, localStart };
      const week = await weekScope(tx, key);
      if (week.marketId !== pilot || week.currency !== 'USD' || week.timezone !== market.timezone
        || +week.startsAt !== +startsAt || +week.endsAt !== +endsAt) throw new Error('invalid pilot week');
      const policy = week.prior?.policyId ?? opening?.policyId;
      if (!policy || (week.prior && !week.prior.policies.includes(policy)) ||
        !(await tx.query('SELECT 1 FROM tier_policies WHERE id=$1 AND created_at<=$2', [policy, startsAt])).rowCount) {
        throw new RetryLater('missing opening policy');
      }

      if (week.prior) {
        if (week.prior.watermarkAt > now) throw new RetryLater('invalid week watermark');
        if ((await tx.query("SELECT 1 FROM maker_weeks WHERE id=$1 AND state='closed'", [week.prior.id])).rowCount) continue;
      } else {
        // A suspension or market pause today cannot erase a historical completion.
        const history = await tx.query(`SELECT 1 FROM qualification_events WHERE maker_id=$1
          AND completed_at>=$2 AND completed_at<$3 AND recorded_at<=$4 LIMIT 1`, [maker.id, startsAt, endsAt, now]);
        if (!history.rowCount) {
          const restriction = await currentSetting(tx, 'suspend:' + maker.id);
          if (!market.active || !maker.active || !maker.activated || maker.activated >= endsAt
            || (restriction && restriction.status !== 'lifted')) throw new Error('ineligible empty week');
        }
      }
      queued += await enqueue(tx, key, now, endsAt);
    }
    assertEnabled();
    return { queued };
  }

  for (let attempt = 1; ; attempt++) {
    assertEnabled();
    try {
      return await withTx(deps.pool, write);
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (attempt >= 3 || (code !== '40P01' && code !== '40001')) throw error;
    }
  }
}
