import { createHmac } from 'node:crypto';
import { z } from 'zod';
import { isSandboxEnvironment } from '../../config';
import { withTx, type Queryable, type Tx } from '../../db/pool';
import { recordAudit } from '../../platform/audit';
import { DomainError, err } from '../../platform/errors';
import { runIdempotent } from '../../platform/idempotency';
import type { AppDeps } from '../../worker-deps';
import { loadActor, lockActorAuthority, requireAnyRole } from './actor';
import { consumeSignupReferral, discardReferral } from './referral-links';

const uuid = z.uuid().transform(id => id.toLowerCase());
const syntheticIdentity = z.strictObject({
  subjectId: uuid,
  account: z.email().toLowerCase(),
  existing: z.boolean(),
  contexts: z.array(z.string().regex(/^sah_ref_[a-f0-9]{64}$/)),
});
type Identity = z.infer<typeof syntheticIdentity>;
type SyntheticVerifier = () => Identity | undefined;
const verifiers = new WeakMap<AppDeps, SyntheticVerifier>();
const sandbox = (deps: AppDeps) => isSandboxEnvironment(deps.config.APP_ENV) && deps.config.RESTORE_FENCE !== '1'
  && deps.config.PAYMENT_PROVIDER === 'fake' && deps.payments.name === 'fake';

/** A synthetic test harness can attest a stable subject and its guest sessions.
 * There is deliberately no default verifier and no HTTP field for this proof. */
export function setSyntheticSignupVerifier(deps: AppDeps, verifier: SyntheticVerifier) {
  if (!sandbox(deps)) throw err.forbidden();
  verifiers.set(deps, verifier);
}

export function syntheticSignupProof(deps: AppDeps, account: string): Identity | undefined {
  if (!sandbox(deps)) return;
  const proof = syntheticIdentity.safeParse(verifiers.get(deps)?.());
  if (proof.success && proof.data.account === account) return proof.data;
}

/** Called only after both the person and credentials have been inserted in this transaction. */
export async function attributeSignup(tx: Tx, deps: AppDeps, customerId: string, proof: Identity | undefined,
  token: string | undefined, signedIn: boolean) {
  const discard = async () => {
    if (token) await discardReferral(tx, token, deps.clock.now());
  };
  if (!proof || !sandbox(deps)) return discard();

  // A new email or a new person ID alone cannot establish a new platform identity.
  const digest = createHmac('sha256', deps.config.DEV_TOKEN_SECRET)
    .update('sandbox:signup-subject:v1:' + proof.subjectId).digest('hex');
  const auditSubject = digest.slice(0, 32); // PostgreSQL accepts compact UUIDs
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['signup-identity:' + digest]);
  const known = await tx.query(
    `SELECT 1 FROM audit_events WHERE subject_type='signup_identity' AND subject_id=$1 AND action='signup.registered'
     UNION ALL SELECT 1 FROM customer_acquisitions WHERE identity_digest=$2
     UNION ALL SELECT 1 FROM persons WHERE lower(email)=$3 AND id<>$4 LIMIT 1`,
    [auditSubject, digest, proof.account, customerId]);
  // Include ordinary first signups so recreation cannot earn a first referral either.
  if (!known.rowCount) {
    await recordAudit(tx, { actorId: customerId, subjectType: 'signup_identity', subjectId: auditSubject,
      action: 'signup.registered', at: deps.clock.now() });
  }
  if (known.rowCount || proof.existing || signedIn || !token || !proof.contexts.includes(token)) return discard();

  const claim = await consumeSignupReferral(tx, token, proof.contexts, () => deps.clock.now());
  if (!claim) return;
  const { referral, at } = claim;
  const { rows: [pair] } = await tx.query<{ id: string }>(
    `INSERT INTO customer_acquisitions(customer_id,maker_id,link_id,context_id,identity_digest,signup_ref,created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [customerId, referral.makerId, referral.linkId, referral.contextId, digest, 'signup:' + customerId, at]);
  await tx.query(
    `INSERT INTO acquisition_events(acquisition_id,version,kind,customer_id,maker_id,actor_id,reason,evidence_ref,at)
     VALUES ($1,1,'acquired',$2,$3,$2,'Verified signup',$4,$5)`,
    [pair.id, customerId, referral.makerId, referral.contextId, at]);
  await tx.query('INSERT INTO acquisition_accounts(acquisition_id,customer_id,added_version) VALUES ($1,$2,1)', [pair.id, customerId]);
  await recordAudit(tx, { actorId: customerId, subjectType: 'acquisition', subjectId: pair.id,
    action: 'acquisition.acquired', after: { makerId: referral.makerId, version: 1 }, at });
}

interface Pair { id: string; customerId: string; makerId: string; version: number }

// Match the current holder only after eliminating superseded versions. Historical
// order processing can still follow acquisition_accounts for a merged account.
async function currentPairs(db: Queryable, accounts: string[]): Promise<Pair[]> {
  const { rows } = await db.query<Pair>(
    `SELECT a.id,e.customer_id AS "customerId",e.maker_id AS "makerId",e.version
     FROM acquisition_events e JOIN customer_acquisitions a ON a.id=e.acquisition_id
     JOIN referral_contexts c ON c.id=a.context_id
     WHERE e.customer_id=ANY($1) AND e.maker_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM acquisition_events n WHERE n.acquisition_id=e.acquisition_id AND n.version>e.version)
     ORDER BY a.created_at,c.created_at,a.id`, [accounts]);
  return rows;
}

/** Internal order lookup. Entry channel, current link status and purchase count do not affect the pair. */
export async function acquisitionSource(db: Queryable, customerId: string, makerId: string) {
  const [pair] = await currentPairs(db, [customerId]);
  return pair?.makerId === makerId
    ? { source: 'acquired' as const, acquisitionId: pair.id }
    : { source: 'marketplace' as const };
}

const version = z.number().int().nonnegative();
const text = z.string().trim().min(1).max(500).regex(/^[^\u0000-\u001f\u007f]+$/);
const reviewInput = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('correct'), customerId: uuid, makerId: uuid, expectedVersion: version, reason: text, evidenceRef: text }),
  z.strictObject({ kind: z.literal('merge'), customerId: uuid, otherId: uuid, expectedVersion: version, otherExpectedVersion: version,
    reason: text, evidenceRef: text }),
]);
type Review = z.infer<typeof reviewInput>;

async function appendDecision(tx: Tx, prior: Pair, actorId: string, input: Review, at: Date,
  kind: 'corrected' | 'merged' | 'voided') {
  const customerId = kind === 'voided' ? prior.customerId : input.customerId;
  const makerId = kind === 'voided' ? null : input.kind === 'correct' ? input.makerId : prior.makerId;
  const version = prior.version + 1;
  await tx.query(
    `INSERT INTO acquisition_events(acquisition_id,version,kind,customer_id,maker_id,actor_id,reason,evidence_ref,at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [prior.id, version, kind, customerId, makerId, actorId, input.reason, input.evidenceRef, at]);
  await recordAudit(tx, { actorId, action: 'acquisition.' + kind, subjectType: 'acquisition', subjectId: prior.id,
    before: prior, after: { customerId, makerId, version, evidenceRef: input.evidenceRef }, reason: input.reason, at });
  return { acquisitionId: prior.id, version };
}

/** Internal sandbox adjudication only. This changes attribution, never credentials or grants. */
export async function reviewAcquisition(deps: AppDeps, actorId: string, key: string, raw: unknown) {
  if (!sandbox(deps)) throw err.forbidden();
  const input = reviewInput.parse(raw);
  if (!/^[^,\s]{8,200}$/.test(key)) throw err.invalid('idempotency_key_required');
  const accounts = [input.customerId];
  if (input.kind === 'merge') {
    if (input.otherId === input.customerId) throw err.invalid('same_account');
    accounts.push(input.otherId);
  }
  return withTx(deps.pool, async tx => {
    requireAnyRole(await loadActor(tx, actorId, deps.clock.now()), ['OWN'], null);
    const requireOwner = async () => {
      const { actor, now } = await lockActorAuthority(tx, actorId, () => deps.clock.now());
      requireAnyRole(actor, ['OWN'], null);
      return now;
    };
    const cmd = { actorId, verb: 'acquisition.review', key, body: raw, now: deps.clock.now() };
    const result = await runIdempotent(tx, cmd, async () => {
      for (const account of accounts.sort()) {
        await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['plan05-acquisition:' + account]);
      }
      const people = await tx.query('SELECT id FROM persons WHERE id=ANY($1) ORDER BY id FOR KEY SHARE', [accounts]);
      if (people.rowCount !== accounts.length) throw err.notFound();
      if (input.kind === 'correct') {
        const maker = await tx.query('SELECT id FROM makers WHERE id=$1 FOR KEY SHARE', [input.makerId]);
        if (!maker.rowCount) throw err.notFound();
      }
      const now = await requireOwner();
      const pairs = await currentPairs(tx, accounts);
      const current = (id: string) => pairs.find(p => p.customerId === id)?.version ?? 0;
      if (current(input.customerId) !== input.expectedVersion ||
          (input.kind === 'merge' && current(input.otherId) !== input.otherExpectedVersion)) {
        throw err.conflict('acquisition_changed');
      }
      const [first, later] = pairs;
      if (!first) throw err.notFound('acquisition_not_found');
      if (input.kind === 'correct') {
        if (input.makerId === first.makerId) throw err.conflict('unchanged_acquisition');
        return { statusCode: 200, body: await appendDecision(tx, first, actorId, input, now, 'corrected') };
      }
      // Do not resurrect a retired holder or split an already merged group.
      const retired = await tx.query(
        'SELECT 1 FROM acquisition_accounts WHERE customer_id=ANY($1) LIMIT 1',
        [accounts.filter(id => !current(id))]);
      if (retired.rowCount) throw err.conflict('account_already_merged');
      if (later) await appendDecision(tx, later, actorId, input, now, 'voided');
      const receipt = await appendDecision(tx, first, actorId, input, now, 'merged');
      await tx.query(
        `INSERT INTO acquisition_accounts(acquisition_id,customer_id,added_version)
         SELECT $1,id,$2 FROM (
           SELECT unnest($3::uuid[]) AS id UNION SELECT customer_id FROM acquisition_accounts WHERE acquisition_id=$4
         ) members ON CONFLICT DO NOTHING`, [first.id, receipt.version, accounts, later?.id ?? null]);
      return { statusCode: 200, body: receipt };
    }).catch(async (error: unknown) => {
      // A lookup or idempotency check may have waited past grant expiry.
      if (error instanceof DomainError) await requireOwner();
      throw error;
    });
    // The first receipt insert can wait too. A denial here rolls the entire
    // correction or merge back, including its evidence and stored receipt.
    await requireOwner();
    return result;
  });
}
