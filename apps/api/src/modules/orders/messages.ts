import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import type { Queryable, Tx } from '../../db/pool';
import { command, created, ok, query, type TxContext } from '../../http/command';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import type { CommandResult } from '../../platform/idempotency';
import { notify } from '../../platform/notifications';
import type { AppDeps } from '../../worker-deps';
import type { Actor } from '../identity/actor';
import { viewRoles } from '../operations/cases/records';
import { getOrder, lockOrder, resolveViewer, type OrderRow } from './repo';
import { uuid } from './validation';

/** Shown in place of every hidden contact detail, and to the sender as the warning. */
export const CONTACT_HIDDEN = 'Contact hidden / تم إخفاء بيانات التواصل';
const MARKER = `[${CONTACT_HIDDEN}]`;
const WARNING = {
  code: 'contact_hidden', messageKey: 'messages.contact_hidden', text: { en: 'Contact hidden', ar: 'تم إخفاء بيانات التواصل' },
} as const;
export const MESSAGE_MAX_CHARS = 2000;

// ---------------------------------------------------------------------------------------------------------------------
// Screening. Pure and length-preserving until the final replacement, so a span found in the folded text is the same span
// in the original. Founder decision 11 (confirmed by one founder; the second is pending): dates and order references are
// allowed, external links are restricted. Decision 10 (also one founder): only the masked text is kept anywhere.
// ---------------------------------------------------------------------------------------------------------------------

const INVISIBLE = /[\u0000-\u0008\u000B-\u001F\u007F\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;
const BLANK = '\uE000';

/** One UTF-16 unit in, one out: Arabic-Indic, Persian and full-width digits and the usual look-alike separators. */
function foldUnit(ch: string): string {
  const c = ch.charCodeAt(0);
  if (c >= 0x660 && c <= 0x669) return String.fromCharCode(48 + c - 0x660);
  if (c >= 0x6f0 && c <= 0x6f9) return String.fromCharCode(48 + c - 0x6f0);
  if (c >= 0xff10 && c <= 0xff19) return String.fromCharCode(48 + c - 0xff10);
  if (c === 0xff20 || c === 0xfe6b) return '@';
  if (c === 0xff0e || c === 0x66b || c === 0x66c || c === 0x2024 || c === 0x3002) return '.';
  if (c === 0xff0d || c === 0x2212 || (c >= 0x2010 && c <= 0x2015)) return '-';
  if (c === 0xa0 || c === 0x202f || c === 0x2009 || c === 0x3000) return ' ';
  return ch;
}

type Span = [start: number, end: number];

function matches(re: RegExp, text: string, keep: (m: RegExpExecArray) => boolean = () => true): Span[] {
  const out: Span[] = [];
  for (const m of text.matchAll(re)) if (keep(m as RegExpExecArray)) out.push([m.index!, m.index! + m[0].length]);
  return out;
}

function blank(text: string, spans: Span[]): string {
  let out = text;
  for (const [a, b] of spans) out = out.slice(0, a) + BLANK.repeat(b - a) + out.slice(b);
  return out;
}

function merge(spans: Span[]): Span[] {
  const sorted = [...spans].sort((x, y) => x[0] - y[0]);
  const out: Span[] = [];
  for (const s of sorted) {
    const last = out[out.length - 1];
    if (last && s[0] <= last[1]) last[1] = Math.max(last[1], s[1]); else out.push([s[0], s[1]]);
  }
  return out;
}

const TLD = 'com|net|org|edu|gov|io|co|me|info|biz|us|uk|ca|de|fr|sa|ae|eg|kw|qa|bh|om|jo|lb|app|dev|xyz|online|site|store|shop';
// What a safe number looks like. Dates are kept; the date test refuses a month or day that cannot exist.
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const ORDER_TAG = /#[A-Za-z0-9][A-Za-z0-9-]{1,}/g;
const DATE_YMD = /(?<!\d)(\d{4})([-/.])(\d{1,2})\2(\d{1,2})(?!\d|[-/.]\d)/g;
const DATE_DMY = /(?<!\d)(\d{1,2})([-/.])(\d{1,2})\2(\d{2}|\d{4})(?!\d|[-/.]\d)/g;
const validDate = (y: number, a: number, b: number) => y >= 1900 && y <= 2199 && a >= 1 && b >= 1 && a <= 31 && b <= 31 && Math.min(a, b) <= 12;
const keepYmd = (m: RegExpExecArray) => validDate(+m[1], +m[4], +m[3]) && +m[3] <= 12;
const keepDmy = (m: RegExpExecArray) => validDate(m[4].length === 2 ? 2000 + +m[4] : +m[4], +m[1], +m[3]);

const LOCAL = String.raw`[\p{L}\p{N}._%+\-]+`;
const LABEL = String.raw`[\p{L}\p{N}\-]+`;
const AT_WORD = String.raw`(?: ?[\[({<] ?at ?[\])}>] ?| at )`;
const DOT_WORD = String.raw`(?: ?[\[({<] ?dot ?[\])}>] ?| dot | ?\. ?)`;
const EMAIL_TIGHT = new RegExp(`${LOCAL}@${LABEL}(?:\\.${LABEL})+`, 'gu');
const EMAIL_SPACED = new RegExp(`${LOCAL} ?@ ?${LABEL}(?: ?\\. ?${LABEL})* ?\\. ?(?:${TLD})(?![\\p{L}\\p{N}])`, 'giu');
const EMAIL_WORDS = new RegExp(`${LOCAL}${AT_WORD}${LABEL}(?:${DOT_WORD}${LABEL})*${DOT_WORD}(?:${TLD})(?![\\p{L}\\p{N}])`, 'giu');
// Seven digits or more, joined by at most a few separator characters, whatever the digit system.
const PHONE = /(?<!\d)(?:\+|00)?\(?\d(?:[ ().\-/]{0,3}\d){6,}\)?(?!\d)/g;

const SHORTENERS = String.raw`bit\.ly|goo\.gl|t\.co|tinyurl\.com|wa\.me|t\.me|instagr\.am|youtu\.be|fb\.me|ig\.me|linktr\.ee`;
const LINK = new RegExp([
  String.raw`\b[a-z][a-z0-9+.\-]{1,15}://`,
  String.raw`\b(?:mailto|tel|sms|javascript|data|file|whatsapp):`,
  String.raw`\bwww\d?\.`,
  String.raw`(?<![\p{L}\p{N}@._\-])(?:${SHORTENERS})(?![\p{L}\p{N}])`,
  String.raw`(?<![\p{L}\p{N}@._\-])(?:[a-z0-9][a-z0-9\-]*\.)+(?:com|net|org|edu|gov|io|app|dev|xyz|tv|info|biz|online|site|store|shop|link|page)(?![\p{L}\p{N}\-])`,
].join('|'), 'iu');

export interface Screened { text: string; masked: boolean; rejected: 'link_not_allowed' | null }

export function screenMessage(input: string): Screened {
  const clean = input.replace(INVISIBLE, '');
  let folded = '';
  for (let i = 0; i < clean.length; i++) folded += foldUnit(clean[i]);

  const safe = [...matches(UUID, folded), ...matches(ORDER_TAG, folded), ...matches(DATE_YMD, folded, keepYmd), ...matches(DATE_DMY, folded, keepDmy)];
  const afterSafe = blank(folded, safe);
  const emails = [...matches(EMAIL_TIGHT, afterSafe), ...matches(EMAIL_SPACED, afterSafe), ...matches(EMAIL_WORDS, afterSafe)];
  const afterEmails = blank(afterSafe, emails);
  const phones = matches(PHONE, afterEmails, (m) => (m[0].match(/\d/g) ?? []).length >= 7);

  const hidden = merge([...emails, ...phones]);
  let text = '';
  let at = 0;
  for (const [a, b] of hidden) { text += clean.slice(at, a) + MARKER; at = b; }
  text = (text + clean.slice(at)).trim();
  return { text, masked: hidden.length > 0, rejected: LINK.test(text) ? 'link_not_allowed' : null };
}

/** Free text from a person, ready to store: contact details hidden, external links refused. */
export function screenOrRefuse(input: string): Screened {
  const screened = screenMessage(input);
  if (screened.rejected) throw err.invalid(screened.rejected);
  return screened;
}

// ---------------------------------------------------------------------------------------------------------------------
// Threads
// ---------------------------------------------------------------------------------------------------------------------

type Role = 'customer' | 'maker';
interface ThreadRow { id: string; inquiryId: string | null; sellerOrderId: string | null }
interface Party { role: Role; customerId: string; makerId: string; marketId: string; makerPersonId: string }

const sendBody = z.strictObject({
  clientMessageId: uuid,
  text: z.string().max(MESSAGE_MAX_CHARS),
  mediaIds: z.array(uuid).max(10).optional(),
});
const readQuery = z.strictObject({
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  supportCaseId: uuid.optional(),
  purpose: z.string().trim().min(1).max(200).optional(),
});

const threadColumns = `id, inquiry_id AS "inquiryId", seller_order_id AS "sellerOrderId"`;

/** Who may use a thread. Everyone else, and a maker before the order is released to them, sees "not found". */
async function inquiryParty(db: Queryable, personId: string, inquiryId: string): Promise<Party & { sellerOrderId: string | null }> {
  // Parties never change after creation, so this check needs no lock.
  const { rows: [row] } = await db.query<{ customerId: string; makerId: string; marketId: string; makerPersonId: string; sellerOrderId: string | null }>(
    `SELECT i.customer_id AS "customerId", i.maker_id AS "makerId", i.market_id AS "marketId", m.person_id AS "makerPersonId",
            i.seller_order_id AS "sellerOrderId"
     FROM inquiries i JOIN makers m ON m.id = i.maker_id WHERE i.id = $1`, [inquiryId]);
  if (!row) throw err.notFound('inquiry_not_found');
  const role = row.customerId === personId ? 'customer' : row.makerPersonId === personId ? 'maker' : null;
  if (!role) throw err.notFound('inquiry_not_found');
  return { ...row, role };
}

async function partyOf(db: Queryable, order: OrderRow, role: Role): Promise<Party> {
  const { rows: [m] } = await db.query<{ personId: string }>('SELECT person_id AS "personId" FROM makers WHERE id = $1', [order.makerId]);
  return { role, customerId: order.customerId, makerId: order.makerId, marketId: order.marketId, makerPersonId: m.personId };
}

async function orderParty(db: Queryable, order: OrderRow, actor: Actor): Promise<Party> {
  return partyOf(db, order, await resolveViewer(db, order, actor));
}

/** The thread of an inquiry that became this order, before the thread itself records the order. */
async function findConvertedThread(db: Queryable, orderId: string): Promise<ThreadRow | null> {
  const { rows: [i] } = await db.query<{ id: string }>('SELECT id FROM inquiries WHERE seller_order_id = $1', [orderId]);
  return i ? findThread(db, { inquiryId: i.id, orderId: null }) : null;
}

const SENDABLE = ['maker_pending', 'accepted', 'confirmed', 'completed'];

/** Before release the maker must not learn the order exists, so a customer cannot open a thread yet either. */
function assertOpen(order: OrderRow, sending: boolean) {
  if (order.status === 'held' || !order.responseDeadlineAt) throw err.conflict('thread_not_open');
  if (sending && !SENDABLE.includes(order.status)) throw err.conflict('thread_closed', { status: order.status });
}

/** The one thread of a conversation, found by either parent. A thread reached through one parent gains the other's link. */
async function findThread(db: Queryable, link: { inquiryId: string | null; orderId: string | null }): Promise<ThreadRow | null> {
  const { rows } = await db.query<ThreadRow>(
    `SELECT ${threadColumns} FROM order_threads
     WHERE ($1::uuid IS NOT NULL AND inquiry_id = $1) OR ($2::uuid IS NOT NULL AND seller_order_id = $2)
     ORDER BY created_at, id LIMIT 1`, [link.inquiryId, link.orderId]);
  return rows[0] ?? null;
}

/** Call only while holding the lock on the parent row, so two first senders cannot each create a thread. */
async function ensureThread(tx: Tx, p: Party, link: { inquiryId: string | null; orderId: string | null }, actorId: string, now: Date): Promise<ThreadRow> {
  const found = await findThread(tx, link);
  if (!found) {
    const { rows } = await tx.query<ThreadRow>(
      `INSERT INTO order_threads (maker_id, market_id, customer_id, inquiry_id, seller_order_id, actor_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${threadColumns}`,
      [p.makerId, p.marketId, p.customerId, link.inquiryId, link.orderId, actorId, now]);
    return rows[0];
  }
  const inquiryId = found.inquiryId ?? link.inquiryId;
  const sellerOrderId = found.sellerOrderId ?? link.orderId;
  if (inquiryId !== found.inquiryId || sellerOrderId !== found.sellerOrderId) {
    await tx.query('UPDATE order_threads SET inquiry_id = $2, seller_order_id = $3 WHERE id = $1', [found.id, inquiryId, sellerOrderId]);
  }
  return { id: found.id, inquiryId, sellerOrderId };
}

interface MessageRow { id: string; senderId: string; body: string; mediaIds: string[]; masked: boolean; createdAt: Date; clientMessageId: string }
const messageColumns = `id, sender_id AS "senderId", body, media_ids AS "mediaIds", masked, created_at AS "createdAt", client_message_id AS "clientMessageId"`;

const receipt = (threadId: string, m: MessageRow) => ({
  messageId: m.id, threadId, masked: m.masked, warning: m.masked ? WARNING : null, createdAt: m.createdAt,
});

const preview = (text: string) => { const chars = [...text]; return chars.length > 80 ? `${chars.slice(0, 79).join('')}…` : text; };

/** Appends one message under the lock the caller holds on the parent row. Replays by clientMessageId return the first message. */
async function appendMessage(
  ctx: TxContext, party: Party, thread: ThreadRow, body: z.infer<typeof sendBody>, subject: { orderId?: string; inquiryId?: string },
): Promise<CommandResult> {
  const { tx, actor, now } = ctx;
  const sender = party.role;
  const media = body.mediaIds ?? [];
  // Plan 07 owns private media storage. Until it publishes a check the sender can pass, nothing attached can be shown to be theirs.
  if (media.length) throw err.invalid('media_not_accessible');
  const screened = screenOrRefuse(body.text);
  if (!screened.text) throw err.invalid('message_empty');

  const { rows: [prior] } = await tx.query<MessageRow>(
    `SELECT ${messageColumns} FROM thread_messages WHERE sender_id = $1 AND thread_id = $2 AND client_message_id = $3`,
    [actor.personId, thread.id, body.clientMessageId]);
  if (prior) {
    // The stored text is already masked, so a retry is the same message when it screens to the same text.
    if (prior.body !== screened.text || prior.mediaIds.length) throw err.conflict('client_message_id_reused');
    return ok(receipt(thread.id, prior));
  }

  const { rows: [m] } = await tx.query<MessageRow>(
    `INSERT INTO thread_messages (thread_id, market_id, sender_id, client_message_id, body, media_ids, masked, created_at)
     VALUES ($1, $2, $3, $4, $5, '{}', $6, $7) RETURNING ${messageColumns}`,
    [thread.id, party.marketId, actor.personId, body.clientMessageId, screened.text, screened.masked, now]);

  if (sender === 'maker' && thread.inquiryId) {
    // The first maker message ends the wait. Later ones, and a reply that came after the deadline, change nothing.
    await tx.query('UPDATE inquiries SET first_reply_at = $2 WHERE id = $1 AND first_reply_at IS NULL', [thread.inquiryId, now]);
  }
  await notify(tx, {
    recipientId: sender === 'customer' ? party.makerPersonId : party.customerId, eventKey: `message.received:${m.id}`, kind: 'message.received',
    payload: { threadId: thread.id, messageId: m.id, ...subject, preview: preview(screened.text) }, now,
  });
  return created(receipt(thread.id, m));
}

function view(rows: MessageRow[], party: Party, viewerId: string | null) {
  return rows.map((m) => {
    const fromCustomer = m.senderId === party.customerId;
    return {
      id: m.id, sender: fromCustomer ? 'customer' : 'maker', mine: viewerId !== null && m.senderId === viewerId,
      text: m.body, masked: m.masked, mediaIds: m.mediaIds, createdAt: m.createdAt,
    };
  });
}

async function readHistory(
  db: Queryable, thread: ThreadRow | null, party: Party, viewerId: string | null, q: z.infer<typeof readQuery>, now: Date,
) {
  if (!thread) return { threadId: null, messages: [], nextCursor: null, serverNow: now };
  const limit = q.limit ?? 50;
  let after: [string, string] | null = null;
  if (q.cursor) {
    const [at, id] = Buffer.from(q.cursor, 'base64url').toString('utf8').split('|');
    if (!at || !uuid.safeParse(id).success || Number.isNaN(Date.parse(at))) throw err.invalid('invalid_cursor');
    after = [at, id];
  }
  const { rows } = await db.query<MessageRow>(
    `SELECT ${messageColumns} FROM thread_messages WHERE thread_id = $1 AND ($2::timestamptz IS NULL OR (created_at, id) > ($2, $3::uuid))
     ORDER BY created_at, id LIMIT $4`, [thread.id, after?.[0] ?? null, after?.[1] ?? null, limit + 1]);
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  const nextCursor = rows.length > limit && last ? Buffer.from(`${last.createdAt.toISOString()}|${last.id}`).toString('base64url') : null;
  return { threadId: thread.id, messages: view(page, party, viewerId), nextCursor, serverNow: now };
}

/** A support person reads a thread only through a case on this same order, and every read is logged. */
async function supportRead(ctx: TxContext, order: OrderRow, q: z.infer<typeof readQuery>) {
  const { tx, actor, now } = ctx;
  const gone = () => err.notFound('order_not_found');
  if (!q.supportCaseId) throw gone();
  const { rows: [row] } = await tx.query<{ issue: Parameters<typeof viewRoles>[0] }>(
    'SELECT issue FROM support_cases WHERE id = $1 AND seller_order_id = $2', [q.supportCaseId, order.id]);
  if (!row) throw gone();
  const roles: readonly string[] = viewRoles(row.issue).filter((r) => r !== 'FIN');
  const grant = actor.grants.find((g) => roles.includes(g.role) && (!g.marketId || g.marketId === order.marketId));
  if (!grant) throw gone();
  if (!q.purpose) throw err.invalid('purpose_required');

  const thread = await findThread(tx, { inquiryId: null, orderId: order.id }) ?? await findConvertedThread(tx, order.id);
  const party = await partyOf(tx, order, 'customer');
  if (thread) {
    await tx.query(
      `INSERT INTO thread_support_reads (thread_id, market_id, actor_id, grant_id, support_case_id, purpose, read_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $7)`, [thread.id, order.marketId, actor.personId, grant.id, q.supportCaseId, q.purpose, now]);
    await recordAudit(tx, {
      actorId: actor.personId, action: 'thread.support_read', subjectType: 'order_thread', subjectId: thread.id, marketId: order.marketId,
      after: { supportCaseId: q.supportCaseId, role: grant.role }, reason: q.purpose, at: now,
    });
  }
  return readHistory(tx, thread, party, null, q, now);
}

export function registerMessageRoutes(app: FastifyInstance, deps: AppDeps) {
  // ---- inquiry threads -----------------------------------------------------------------------------------------------
  app.get('/v1/inquiries/:inquiryId/messages', query(deps, async ({ tx, actor, now }, { params, query: raw }) => {
    const inquiryId = uuid.parse(params.inquiryId);
    const party = await inquiryParty(tx, actor.personId, inquiryId);
    return readHistory(tx, await findThread(tx, { inquiryId, orderId: party.sellerOrderId }), party, actor.personId, readQuery.parse(raw), now);
  }));

  app.post('/v1/inquiries/:inquiryId/messages', command(deps, 'inquiry.message', sendBody, async (ctx, { params, body }) => {
    const inquiryId = uuid.parse(params.inquiryId);
    const party = await inquiryParty(ctx.tx, ctx.actor.personId, inquiryId);
    // The inquiry row is the lock for its thread, its first reply and its deadline.
    const { rows: [locked] } = await ctx.tx.query<{ sellerOrderId: string | null }>(
      'SELECT seller_order_id AS "sellerOrderId" FROM inquiries WHERE id = $1 FOR UPDATE', [inquiryId]);
    const thread = await ensureThread(ctx.tx, party, { inquiryId, orderId: locked.sellerOrderId }, ctx.actor.personId, ctx.now);
    return appendMessage(ctx, party, thread, body, { inquiryId });
  }));

  // ---- order threads: confirmed ready and preorder purchases, with or without an inquiry --------------------------------
  app.get('/v1/orders/:orderId/messages', query(deps, async (ctx, { params, query: raw }) => {
    const { tx, actor, now } = ctx;
    const order = await getOrder(tx, uuid.parse(params.orderId));
    const q = readQuery.parse(raw);
    const isParty = order.customerId === actor.personId
      || await resolveViewer(tx, order, actor).then(() => true, () => false);
    if (!isParty) return supportRead(ctx, order, q);
    const party = await orderParty(tx, order, actor);
    assertOpen(order, false);
    return readHistory(tx, await findThread(tx, { inquiryId: null, orderId: order.id }) ?? await findConvertedThread(tx, order.id),
      party, actor.personId, q, now);
  }));

  app.post('/v1/orders/:orderId/messages', command(deps, 'order.message', sendBody, async (ctx, { params, body }) => {
    const { tx, actor, now } = ctx;
    const orderId = uuid.parse(params.orderId);
    const visible = await getOrder(tx, orderId);
    const party = await orderParty(tx, visible, actor); // 404 for anyone but its customer and, once released, its maker
    // Lock order first, then the converted inquiry if any, then the thread: one thread per order whoever sends first.
    const order = await lockOrder(tx, orderId);
    assertOpen(order, true);
    const { rows: [inquiry] } = await tx.query<{ id: string }>('SELECT id FROM inquiries WHERE seller_order_id = $1 FOR UPDATE', [orderId]);
    const thread = await ensureThread(tx, party, { inquiryId: inquiry?.id ?? null, orderId }, actor.personId, now);
    return appendMessage(ctx, party, thread, body, { orderId });
  }));
}
