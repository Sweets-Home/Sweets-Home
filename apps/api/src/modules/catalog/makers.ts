import { isSandboxEnvironment, type Config } from '../../config';
import type { Queryable, Tx } from '../../db/pool';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import type { Actor } from '../identity/actor';
import { provisionBasic } from '../orders/subscription-entitlements/facts';
import { getMarket } from '../markets/markets';

export interface MakerRow {
  id: string;
  personId: string;
  marketId: string;
  publicName: string;
  locality: string;
  kitchenType: string | null;
  status: 'draft' | 'active' | 'restricted';
  providerStatus: 'not_started' | 'pending' | 'enabled';
  version: number;
}

export interface KitchenAddress { line1: string; city: string; region: string; postalCode: string }
export interface MakerPrivateDetails { kitchenAddress: KitchenAddress | null; pickupInstructions: string | null }
export interface MakerDraftPatch {
  publicName?: string;
  locality?: string;
  kitchenType?: string | null;
  pickupInstructions?: string | null;
  kitchenAddress?: KitchenAddress | null;
}

const COLUMNS = `id, person_id AS "personId", market_id AS "marketId", public_name AS "publicName", locality,
  kitchen_type AS "kitchenType", status, provider_status AS "providerStatus", version`;
const LOCK = { share: 'FOR SHARE', update: 'FOR UPDATE' } as const;

export async function getMaker(db: Queryable, makerId: string): Promise<MakerRow> {
  const { rows } = await db.query<MakerRow>(`SELECT ${COLUMNS} FROM makers WHERE id = $1`, [makerId]);
  if (!rows[0]) throw err.notFound('maker_not_found');
  return rows[0];
}

export async function getMakerByPerson(db: Queryable, personId: string, lock?: keyof typeof LOCK): Promise<MakerRow | null> {
  const { rows } = await db.query<MakerRow>(
    `SELECT ${COLUMNS} FROM makers WHERE person_id = $1 ${lock ? LOCK[lock] : ''}`, [personId],
  );
  return rows[0] ?? null;
}

export async function requireOwnMaker(db: Queryable, actor: Actor, lock?: keyof typeof LOCK): Promise<MakerRow> {
  const maker = await getMakerByPerson(db, actor.personId, lock);
  if (!maker) throw err.notFound('maker_not_found');
  return maker;
}

export async function getOwnPrivateDetails(tx: Tx, actor: Actor): Promise<MakerPrivateDetails> {
  const { rows } = await tx.query<MakerPrivateDetails>(
    `SELECT d.kitchen_address AS "kitchenAddress", d.pickup_instructions AS "pickupInstructions"
     FROM maker_private_details d JOIN makers m ON m.id = d.maker_id WHERE m.person_id = $1`,
    [actor.personId],
  );
  return rows[0] ?? { kitchenAddress: null, pickupInstructions: null };
}

export async function createMakerDraft(tx: Tx, actor: Actor, input: {
  marketId: string; publicName: string; locality: string; kitchenType: string | null; now: Date;
}, options?: { subscriptionEntitlements:boolean }): Promise<string> {
  await getMarket(tx, input.marketId);
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO makers (person_id, market_id, public_name, locality, kitchen_type, created_at)
     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (person_id) DO NOTHING RETURNING id`,
    [actor.personId, input.marketId, input.publicName, input.locality, input.kitchenType, input.now],
  );
  if (!rows[0]) throw err.conflict('maker_exists');
  const { id } = rows[0];
  await recordAudit(tx, {
    actorId: actor.personId, action: 'maker.draft_created', subjectType: 'maker', subjectId: id,
    marketId: input.marketId, at: input.now,
  });
  if (options?.subscriptionEntitlements === true) await provisionBasic(tx,id,input.marketId,input.now);
  return id;
}

export async function updateMakerDraft(tx: Tx, actor: Actor, patch: MakerDraftPatch, now: Date): Promise<MakerRow> {
  const maker = await requireOwnMaker(tx, actor, 'update');
  const locality = patch.locality ?? maker.locality;
  const kitchenType = patch.kitchenType === undefined ? maker.kitchenType : patch.kitchenType;
  const addressChanged = patch.kitchenAddress !== undefined;
  const address = patch.kitchenAddress ? JSON.stringify(patch.kitchenAddress) : null;
  const { rows } = await tx.query<MakerRow>(
    `UPDATE makers SET public_name = $2, locality = $3, kitchen_type = $4, version = version + 1,
       guidance_context_revision = guidance_context_revision + CASE
         WHEN locality IS DISTINCT FROM $3 OR kitchen_type IS DISTINCT FROM $4
           OR ($5 AND $6::jsonb IS DISTINCT FROM (SELECT kitchen_address FROM maker_private_details WHERE maker_id = $1))
         THEN 1 ELSE 0 END
     WHERE id = $1 RETURNING ${COLUMNS}`,
    [maker.id, patch.publicName ?? maker.publicName, locality, kitchenType, addressChanged, address],
  );
  const instructionsChanged = patch.pickupInstructions !== undefined;
  if (instructionsChanged || addressChanged) {
    await tx.query(
      `INSERT INTO maker_private_details (maker_id, kitchen_address, pickup_instructions, updated_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (maker_id) DO UPDATE SET
         kitchen_address = CASE WHEN $5 THEN EXCLUDED.kitchen_address ELSE maker_private_details.kitchen_address END,
         pickup_instructions = CASE WHEN $6 THEN EXCLUDED.pickup_instructions ELSE maker_private_details.pickup_instructions END,
         updated_at = EXCLUDED.updated_at`,
      [maker.id, address, patch.pickupInstructions ?? null, now, addressChanged, instructionsChanged],
    );
  }
  await recordAudit(tx, {
    actorId: actor.personId, action: 'maker.draft_updated', subjectType: 'maker', subjectId: maker.id,
    marketId: maker.marketId, after: { fields: Object.keys(patch) }, at: now,
  });
  return rows[0];
}

type ProviderConfig = Pick<Config, 'APP_ENV' | 'PAYMENT_PROVIDER'>;

export function canSetSandboxProviderStatus(config: ProviderConfig): boolean {
  return isSandboxEnvironment(config.APP_ENV) && config.PAYMENT_PROVIDER === 'fake';
}

/** Synthetic stand-in. Provider operations and credentials stay outside catalog. */
export async function setProviderStatus(tx: Tx, actor: Actor, config: ProviderConfig, input: {
  status: MakerRow['providerStatus']; now: Date;
}): Promise<void> {
  if (!canSetSandboxProviderStatus(config)) throw err.notFound();
  const maker = await requireOwnMaker(tx, actor, 'update');
  if (maker.providerStatus === input.status) return;
  await tx.query('UPDATE makers SET provider_status = $2, version = version + 1 WHERE id = $1', [maker.id, input.status]);
  await recordAudit(tx, {
    actorId: actor.personId, action: 'maker.sandbox_provider_status_set', subjectType: 'maker',
    subjectId: maker.id, marketId: maker.marketId, after: { status: input.status }, at: input.now,
  });
}
