import type { FastifyInstance, FastifyRequest } from 'fastify';
import { createHmac } from 'node:crypto';
import { z } from 'zod';
import { withTx, type Queryable } from '../../db/pool';
import { created, executeCommand, query, requirePerson, type TxContext } from '../../http/command';
import { err } from '../../platform/errors';
import { digest } from '../../platform/idempotency';
import { enqueueJob, RetryLater, type JobHandler } from '../../platform/jobs';
import { notify } from '../../platform/notifications';
import type { AppDeps } from '../../worker-deps';
import { isWellFormed, screenMessage, screenOrRefuse } from './messages';
import { uuid } from './validation';

/** Plan 03 R09.01: a maker has 12 hours to give the first reply. Running out is never held against them. */
export const INQUIRY_REPLY_WINDOW_MS = 12 * 3_600_000;

/** Free text is stored only after contact details are hidden and external links refused (founder decisions 10 and 11). */
const text = (max: number) => z.string().trim().min(1).max(max).refine(isWellFormed, { message: 'invalid_text' }).optional();

export const InquiryBody = z.strictObject({
  makerId: uuid,
  occasion: text(100),
  portions: z.number().int().min(1).max(1000).optional(),
  design: text(500),
  flavor: text(200),
  referenceMedia: z.array(uuid).max(10).optional(),
  neededAt: z.iso.datetime({ offset: true }).optional(),
  handoff: z.enum(['pickup', 'delivery']).optional(),
  notes: text(2000),
  allergyNotes: text(1000),
});

const FREE_TEXT = ['occasion', 'design', 'flavor', 'notes', 'allergyNotes'] as const;

/** The idempotency receipt digests the screened text, so it never holds a number that was hidden from the maker. */
const inquiryDigest = (body: z.infer<typeof InquiryBody>, now: Date) => {
  const out: Record<string, unknown> = { ...body };
  for (const key of FREE_TEXT) if (body[key] !== undefined) out[key] = screenMessage(body[key]!, { now }).text;
  return out;
};

/**
 * What the receipt digests instead of the body. It outlives erasure, and a short allergy note behind a plain digest could be found by
 * trying the likely ones, so the note goes in under the server's secret, as the allergy preferences do.
 */
const sealedInquiry = (body: z.infer<typeof InquiryBody>, now: Date, secret: string, personId: string) => {
  const screened = inquiryDigest(body, now);
  if (body.allergyNotes === undefined) return screened;
  return { ...screened, allergyNotes: createHmac('sha256', secret).update(`inquiry-allergy-notes:${personId}:${screened.allergyNotes}`).digest('hex') };
};

/** Whether this request was already answered with a receipt from before P03-05, whose digest is plain. Nothing writes that form any more. */
async function hasPlainReceipt(deps: AppDeps, req: FastifyRequest, personId: string, now: Date): Promise<boolean> {
  const { success, data: body } = InquiryBody.safeParse(req.body);
  const key = req.headers['idempotency-key'];
  if (!success || body.allergyNotes === undefined || typeof key !== 'string') return false;
  const { rowCount } = await deps.pool.query(
    `SELECT 1 FROM commands WHERE actor_id = $1 AND verb = 'inquiry.create' AND idempotency_key = $2 AND body_digest = $3`,
    [personId, key, digest({ params: req.params, body: inquiryDigest(body, now) })]);
  return rowCount === 1;
}

interface InquiryRow {
  id: string; customerId: string; makerId: string; marketId: string; occasion: string | null; portions: number | null;
  design: string | null; flavor: string | null; referenceMedia: string[]; neededAt: Date | null; handoff: 'pickup' | 'delivery' | null;
  notes: string | null; allergyNotes: string | null; replyDueAt: Date; firstReplyAt: Date | null; sellerOrderId: string | null;
  version: number; createdAt: Date; makerPersonId: string;
}

const COLUMNS = `i.id, i.customer_id AS "customerId", i.maker_id AS "makerId", i.market_id AS "marketId", i.occasion, i.portions,
  i.design, i.flavor, i.reference_media AS "referenceMedia", i.needed_at AS "neededAt", i.handoff, i.notes, i.allergy_notes AS "allergyNotes",
  i.reply_due_at AS "replyDueAt", i.first_reply_at AS "firstReplyAt", i.seller_order_id AS "sellerOrderId", i.version,
  i.created_at AS "createdAt", m.person_id AS "makerPersonId"`;

/** Only the two parties see an inquiry. No address, no person ids. `held` is always 0: an inquiry reserves nothing. */
function view(row: InquiryRow, role: 'customer' | 'maker') {
  return {
    id: row.id, role, held: 0, makerId: row.makerId, occasion: row.occasion, portions: row.portions, design: row.design,
    flavor: row.flavor, referenceMedia: row.referenceMedia, neededAt: row.neededAt, handoff: row.handoff, notes: row.notes,
    allergyNotes: row.allergyNotes, replyDueAt: row.replyDueAt, firstReplyAt: row.firstReplyAt, orderId: row.sellerOrderId,
    version: row.version, createdAt: row.createdAt,
  };
}

async function loadFor(db: Queryable, personId: string, id: string) {
  const { rows: [row] } = await db.query<InquiryRow>(
    `SELECT ${COLUMNS} FROM inquiries i JOIN makers m ON m.id = i.maker_id WHERE i.id = $1`, [id]);
  const role = row && (row.customerId === personId ? 'customer' : row.makerPersonId === personId ? 'maker' : null);
  if (!row || !role) throw err.notFound('inquiry_not_found');
  return view(row, role);
}

/** Returns the id alone. The command's receipt keeps what this returns, and allergy notes are health data that must not be copied there. */
export async function createInquiry(ctx: TxContext, input: z.infer<typeof InquiryBody>): Promise<{ inquiryId: string }> {
  const { tx, actor, now } = ctx;
  const { rows: [maker] } = await tx.query<{ id: string; marketId: string; personId: string; status: string; marketState: string }>(
    `SELECT m.id, m.market_id AS "marketId", m.person_id AS "personId", m.status, k.state AS "marketState"
     FROM makers m JOIN markets k ON k.id = m.market_id WHERE m.id = $1`, [input.makerId]);
  if (!maker || maker.status !== 'active') throw err.notFound('maker_not_found');
  if (maker.personId === actor.personId) throw err.invalid('own_kitchen');
  if (maker.marketState !== 'active') throw err.conflict('intake_closed');
  // Plan 07 owns private media. With no storage boundary yet, a reference cannot be shown to belong to this sender.
  if (input.referenceMedia?.length) throw err.invalid('media_not_accessible');
  const neededAt = input.neededAt ? new Date(input.neededAt) : null;
  if (neededAt && neededAt <= now) throw err.invalid('needed_at_past');

  const clean = (value: string | undefined) => (value === undefined ? null : screenOrRefuse(value, { now }).text || null);
  const replyDueAt = new Date(now.getTime() + INQUIRY_REPLY_WINDOW_MS);
  const { rows: [row] } = await tx.query<{ id: string }>(
    `INSERT INTO inquiries (customer_id, maker_id, market_id, occasion, portions, design, flavor, needed_at, handoff, notes, allergy_notes,
                            reply_due_at, actor_id, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $1, $13) RETURNING id`,
    [actor.personId, maker.id, maker.marketId, clean(input.occasion), input.portions ?? null, clean(input.design), clean(input.flavor),
      neededAt, input.handoff ?? null, clean(input.notes), clean(input.allergyNotes), replyDueAt, now]);

  await enqueueJob(tx, {
    kind: 'inquiry.reply_deadline', operationKey: `inquiry.reply_deadline:${row.id}`, payload: { inquiryId: row.id }, dueAt: replyDueAt, now,
  });
  await notify(tx, { recipientId: maker.personId, eventKey: `inquiry.received:${row.id}`, kind: 'inquiry.received', payload: { inquiryId: row.id }, now });
  return { inquiryId: row.id };
}

/** A receipt holds the inquiry's id. One written before P03-05 holds the whole view, whose `id` is the same thing. */
const savedInquiry = z.union([z.object({ inquiryId: uuid }), z.object({ id: uuid }).transform(({ id }) => ({ inquiryId: id }))]);

/**
 * Runs when the 12 hours end. It takes the inquiry lock before reading the clock, so a first reply either lands before it
 * (nothing to say) or after it (one neutral notice for the customer, which is the only effect). The maker gets nothing, and
 * no score, tier or restriction is touched: a late reply is still the first reply and carries no penalty.
 */
export const handleInquiryReplyDeadline: JobHandler = async (job, deps, lease) => {
  const inquiryId = uuid.parse(job.payload.inquiryId);
  await lease.withLease(async (tx) => {
    const { rows: [row] } = await tx.query<{ customerId: string; replyDueAt: Date; firstReplyAt: Date | null }>(
      `SELECT customer_id AS "customerId", reply_due_at AS "replyDueAt", first_reply_at AS "firstReplyAt"
       FROM inquiries WHERE id = $1 FOR UPDATE`, [inquiryId]);
    if (!row || row.firstReplyAt) return;
    const now = deps.clock.now();
    if (now < row.replyDueAt) throw new RetryLater('reply window still open', row.replyDueAt.getTime() - now.getTime());
    await notify(tx, {
      recipientId: row.customerId, eventKey: `inquiry.reply_overdue:${inquiryId}`, kind: 'inquiry.reply_overdue', payload: { inquiryId }, now,
    });
  });
};

export function registerInquiryRoutes(app: FastifyInstance, deps: AppDeps) {
  app.post('/v1/inquiries', async (req, reply) => {
    const personId = requirePerson(req);
    const now = deps.clock.now();
    const plain = await hasPlainReceipt(deps, req, personId, now);
    const result = await executeCommand(deps, req, 'inquiry.create', InquiryBody, async (ctx, { body }) => created(await createInquiry(ctx, body)),
      { digestBody: (body) => (plain ? inquiryDigest(body, now) : sealedInquiry(body, now, deps.config.DEV_TOKEN_SECRET, personId)) });
    const { inquiryId } = savedInquiry.parse(result.body);
    const view = await withTx(deps.pool, (tx) => loadFor(tx, personId, inquiryId));
    return reply.code(result.statusCode).header('idempotent-replayed', String(result.replayed)).header('cache-control', 'no-store').send(view);
  });
  app.get('/v1/inquiries/:inquiryId', query(deps, async ({ tx, actor }, { params }) =>
    loadFor(tx, actor.personId, uuid.parse(params.inquiryId))));
}
