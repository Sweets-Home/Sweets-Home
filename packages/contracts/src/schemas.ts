import { z } from 'zod';

const iso = z.string();
const minor = z.number().int();

export const OrderStatus = z.enum(['held', 'maker_pending', 'accepted', 'confirmed', 'completed', 'canceled', 'declined', 'expired']);
export const PaymentStatus = z.enum(['none', 'processing', 'succeeded', 'definite_failure', 'unknown', 'action_required']);
export const NextAction = z.enum(['cancel', 'retry_payment', 'complete_payment_action', 'show_handoff_code', 'confirm_handoff', 'accept', 'decline', 'enter_handoff_code', 'maker_cancel', 'start_delivery']);

export const OrderItem = z.object({
  lineId: z.string(), listingId: z.string(), listingVersionId: z.string(), title: z.string(), quantity: z.number().int(),
  unitPriceMinor: minor, netMinor: minor, ingredients: z.array(z.string()), allergensDeclared: z.array(z.string()), crossContact: z.array(z.string()),
});

export const DeliveryAddress = z.strictObject({ line1: z.string().trim().min(3).max(120), line2: z.string().trim().max(120).optional(), city: z.string().trim().min(1).max(80), region: z.string().trim().min(2).max(40), postalCode: z.string().regex(/^\d{5}$/) });
export const FulfillmentInput = z.discriminatedUnion('method', [z.strictObject({ method: z.literal('pickup') }), z.strictObject({ method: z.literal('delivery'), address: DeliveryAddress })]);
export type FulfillmentInput = z.infer<typeof FulfillmentInput>;
export const DeliveryTerms = z.object({ method: z.literal('delivery'), address: DeliveryAddress, feeMinor: minor.nonnegative(), etaMinutes: z.number().int().positive(), revision: z.number().int().positive() });
export const FulfillmentOptions = z.object({ makerId: z.string(), pickupLocality: z.string(), delivery: z.object({ enabled: z.boolean(), listingIds: z.array(z.string()), postalCodes: z.array(z.string()), feeMinor: minor.nonnegative(), etaMinutes: z.number().int().positive(), revision: z.number().int().positive() }).nullable() });
export const AccountSession = z.object({ personId: z.string(), displayName: z.string(), token: z.string(), expiresAt: iso });

export const Order = z.object({
  id: z.string(), sessionId: z.string(), status: OrderStatus, paymentStatus: PaymentStatus,
  cancellationRequested: z.boolean(), cancelReason: z.string().nullable(),
  maker: z.object({ id: z.string(), publicName: z.string(), locality: z.string() }),
  method: z.enum(['pickup', 'delivery']), dispatchedAt: iso.nullable().optional(), fulfillment: DeliveryTerms.optional(), currency: z.string(), items: z.array(OrderItem),
  totals: z.object({
    netProductMinor: minor, serviceFeeMinor: minor, deliveryMinor: minor, taxMinor: minor, totalMinor: minor,
    commissionMinor: minor.optional(), makerPayableMinor: minor.optional(),
  }),
  deadlines: z.object({ bufferEndsAt: iso, responseDeadlineAt: iso.nullable(), retryDeadlineAt: iso.nullable() }),
  payment: z.object({
    attempts: z.array(z.object({ attemptNo: z.number().int(), status: z.string(), failureCode: z.string().nullable(), providerRef: z.string().nullable(), amountMinor: minor })),
    refunds: z.array(z.object({
      amountMinor: minor, status: z.enum(['due', 'processing', 'settled', 'failed']), reason: z.string(), settledAt: iso.nullable(),
      cardMinor: minor.nonnegative().optional(), creditMinor: minor.positive().optional(),
    }).refine(r => r.creditMinor === undefined ? r.cardMinor === undefined
      : r.cardMinor !== undefined && r.amountMinor === r.cardMinor + r.creditMinor)),
  }),
  pickup: z.object({ instructions: z.string().nullable() }).nullable(),
  version: z.number().int(), createdAt: iso, confirmedAt: iso.nullable(), completedAt: iso.nullable(),
  nextActions: z.array(NextAction), serverNow: iso,
});

export const PublicListing = z.object({
  listingId: z.string(), versionId: z.string(), title: z.string(), description: z.string(), priceMinor: minor, currency: z.string(), portion: z.string(),
  ingredients: z.array(z.string()), allergensDeclared: z.array(z.string()), crossContact: z.array(z.string()), storage: z.string(),
  methods: z.array(z.string()), orderTypes: z.array(z.string()), available: z.number().int(),
  maker: z.object({ id: z.string(), publicName: z.string(), locality: z.string() }),
});

export const Market = z.object({
  id: z.string(), code: z.string(), name: z.string(), currency: z.string(), currencyExponent: z.number().int(), timezone: z.string(),
  languages: z.array(z.string()), checkoutEnabled: z.boolean(),
}).passthrough();

export const Discovery = z.object({ market: Market.strip(), listings: z.array(PublicListing) });

/** R2: what changed, with its values, so both clients can say it before the buyer accepts (A07, DL-38). */
export const TermChange = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('price'), listingId: z.string(), title: z.string(), beforeMinor: minor, afterMinor: minor }),
  z.object({ kind: z.literal('allergens'), listingId: z.string(), title: z.string(), added: z.array(z.string()), removed: z.array(z.string()), crossContactAdded: z.array(z.string()), crossContactRemoved: z.array(z.string()) }),
  z.object({ kind: z.literal('pickup'), before: z.object({ method: z.string(), locality: z.string(), deliveryMinor: minor.optional(), etaMinutes: z.number().int().nullable().optional() }), after: z.object({ method: z.string(), locality: z.string(), deliveryMinor: minor.optional(), etaMinutes: z.number().int().nullable().optional() }) }),
  z.object({ kind: z.literal('item_details'), listingId: z.string(), title: z.string(), beforeTitle: z.string(), beforeVersionId: z.string(), afterVersionId: z.string() }),
]);

/** One maker's server-priced terms. The buyer accepts exactly these; the server re-checks them at admission (A07). */
export const Offer = z.object({
  offerId: z.string(), digest: z.string(), expiresAt: iso, makerId: z.string(), currency: z.string(),
  fulfillment: DeliveryTerms.optional(), changes: z.array(TermChange), pickup: z.object({ method: z.string(), locality: z.string() }),
  lines: z.array(z.object({
    listingId: z.string(), listingVersionId: z.string(), title: z.string(), quantity: z.number().int(), unitPriceMinor: minor, netMinor: minor,
    serviceFeeMinor: minor, allergensDeclared: z.array(z.string()), crossContact: z.array(z.string()), available: z.number().int(),
  })),
  netProductMinor: minor, serviceFeeMinor: minor, deliveryMinor: minor, taxMinor: minor, totalMinor: minor,
});
export const Preview = z.object({
  marketId: z.string(), offers: z.array(Offer),
  unavailable: z.array(z.object({ makerId: z.string(), code: z.string() }).passthrough()),
  totals: z.array(z.object({ currency: z.string(), totalMinor: minor })),
});
const basketDigest = z.string().regex(/^[a-f0-9]{64}$/);

export const CheckoutRevision = z.object({
  clientIntentId: z.string(),
  makerId: z.string(),
  offerDigest: z.string(),
});

export const CheckoutDifference = z.enum(['payment_method', 'contents', 'terms', 'allergens', 'pickup', 'price']);

export const CheckoutOrder = z.object({
  sellerOrderId: z.string(),
  makerId: z.string(),
  status: OrderStatus,
  currentStatus: OrderStatus.nullable(),
  totalMinor: minor,
  chargedMinor: minor.nonnegative(),
  bufferEndsAt: iso,
});

export const CheckoutRejection = z.object({
  makerId: z.string().nullable(),
  code: z.string(),
  previousTotalMinor: minor.optional(),
  changes: z.array(TermChange).optional(),
  offer: Offer.optional(),
}).passthrough();

export const CheckoutNeedsAttention = z.object({
  makerId: z.string().trim().min(1),
  status: z.literal('needs_attention'),
  chargedMinor: z.literal(0),
});

/** The authoritative intent view returned on submission, lookup and history. */
export const CheckoutResult = z.object({
  clientIntentId: z.string(),
  sessionId: z.string(),
  marketId: z.string(),
  createdAt: iso,
  basketDigest,
  basketContentsDigest: basketDigest.optional(),
  paymentMethodRef: z.string().optional(),
  status: z.enum(['processing', 'complete', 'needs_attention']),
  lookup: z.string().optional(),
  orders: z.array(CheckoutOrder),
  rejected: z.array(CheckoutRejection),
  pendingMakers: z.array(z.string().nullable()),
  needsAttention: z.array(CheckoutNeedsAttention).optional(),
  claimedBy: z.string().optional(),
  equivalent: z.boolean().optional(),
  revises: CheckoutRevision.optional(),
  revisedBy: z.array(CheckoutRevision).optional(),
}).superRefine((result, context) => {
  if (result.status !== 'needs_attention') return;
  if (!result.needsAttention?.length) {
    context.addIssue({
      code: z.ZodIssueCode.custom, path: ['needsAttention'],
      message: 'A recovery receipt must identify at least one affected maker',
    });
  }
  if (result.pendingMakers.length) {
    context.addIssue({
      code: z.ZodIssueCode.custom, path: ['pendingMakers'],
      message: 'A terminal recovery receipt cannot include pending makers',
    });
  }
});

export const IntentBodyChanged = z.object({
  clientIntentId: z.string(),
  differs: z.array(z.enum(['payment_method', 'contents', 'terms'])).min(1),
});

export const PurchaseInProgress = z.object({
  purchase: CheckoutResult,
  differs: z.array(CheckoutDifference).min(1),
});

export const IntentList = z.object({ intents: z.array(CheckoutResult), nextCursor: z.string().nullable(), serverNow: iso });
export const RecentIntents = z.object({ matches: z.array(CheckoutResult), since: iso, serverNow: iso });
const postedInstant = z.iso.datetime({ offset: true });
const JournalLine = z.object({
  journalId: z.string(), kind: z.string(), economicEventKey: z.string(),
  providerRef: z.string().nullable(), postedAt: postedInstant,
});
const MakerPayable = z.object({ status: z.string(), amountMinor: minor, eligibleAt: postedInstant.nullable() });
const MakerAdjustment = z.object({ amountMinor: minor, reason: z.string(), createdAt: postedInstant });

/** A08: one order's charges, refunds, provider balance transactions, journals and reconciliation runs. */
export const MoneyTrail = z.object({
  orderId: z.string(), marketId: z.string().optional(), status: OrderStatus, totalMinor: minor,
  charges: z.array(z.object({ providerObjectId: z.string().nullable(), amountMinor: minor, status: z.string() }).passthrough()),
  refunds: z.array(z.object({
    providerRefundId: z.string().nullable(), amountMinor: minor, status: z.string(),
    creditMinor: minor.positive().optional(), obligationMinor: minor.positive().optional(),
  }).passthrough().refine(r => r.creditMinor === undefined ? r.obligationMinor === undefined
    : r.amountMinor >= 0 && r.obligationMinor === r.amountMinor + r.creditMinor &&
      (r.amountMinor > 0 || r.providerRefundId === null))),
  providerTransactions: z.array(z.object({ transactionId: z.string(), kind: z.string(), amountMinor: minor, feeMinor: minor, netMinor: minor, currency: z.string().optional() }).passthrough()),
  journals: z.array(JournalLine).optional(),
  makerPayable: MakerPayable.nullable().optional(),
  adjustments: z.array(MakerAdjustment).optional(),
  reconciliationRuns: z.array(z.object({ runId: z.string(), localDate: z.string() }).passthrough()),
  openExceptions: z.array(z.object({ id: z.string(), kind: z.string() }).passthrough()),
}).passthrough();

export const AcceptResult = z.object({ operationId: z.string(), operationUrl: z.string(), order: Order });

export const Statement = z.object({
  currency: z.string(),
  lines: z.array(z.object({
    sellerOrderId: z.string(), createdAt: iso, orderStatus: OrderStatus, productNetMinor: minor, commissionMinor: minor, deliveryMinor: minor,
    makerPayableMinor: minor, payableStatus: z.enum(['pending', 'earned', 'reversed']), payableMinor: minor, eligibleAt: iso.nullable(),
    providerRef: z.string().nullable(), earningReason: z.string(),
  })),
  adjustments: z.array(z.object({ sellerOrderId: z.string().nullable(), amountMinor: minor, reason: z.string(), createdAt: iso })),
  totals: z.object({ pendingMinor: minor, earnedMinor: minor, adjustmentsMinor: minor, ledgerOwedToMakerMinor: minor }),
});

export const Me = z.object({
  personId: z.string(), displayName: z.string(), preferredLanguage: z.enum(['en', 'ar']),
  grants: z.array(z.object({ role: z.string(), marketId: z.string().nullable(), expiresAt: iso.nullable() })),
});
/** Minimal identity and market returned by the authenticated owned-maker endpoint. */
export const OwnedMaker = z.object({ id: z.uuid(), personId: z.uuid(), marketId: z.uuid() });
export const Personas = z.object({ personas: z.array(z.object({ id: z.string(), displayName: z.string(), preferredLanguage: z.enum(['en', 'ar']) })) });
export const Session = z.object({ personId: z.string(), token: z.string() });
export const Health = z.object({ status: z.literal('ok'), build: z.string(), environment: z.string() });
export const PaymentSetup = z.object({ provider: z.enum(['fake', 'stripe']), customerRef: z.string(), setupId: z.string(), clientSecret: z.string() });
export const HandoffCodeResult = z.object({ status: z.literal('completed'), method: z.string().nullable(), alreadyCompleted: z.boolean() });
export const HandoffConfirmResult = z.object({ status: z.enum(['pending_other_party', 'completed']), confirmedBy: z.array(z.string()) });
const scopeId = z.string().min(1).refine((id) => id === id.trim());
export const CheckoutAttention = z.object({
  childId: z.uuid(), clientIntentId: z.uuid(), makerId: scopeId, marketId: scopeId,
  since: postedInstant, status: z.literal('needs_attention'), chargedMinor: z.literal(0),
});
export const CheckoutAttentionResolution = z.object({
  childId: z.uuid(), status: z.enum(['admitted', 'rejected']),
});
export const PaymentReview = z.object({
  unresolvedPayments: z.array(z.object({ id: z.string(), sellerOrderId: z.string(), status: z.string(), since: iso }).passthrough()),
  refundsNeedingAttention: z.array(z.object({ id: z.string() }).passthrough()),
  deadJobs: z.array(z.object({ id: z.string(), kind: z.string() }).passthrough()),
  handoffReviews: z.array(z.object({ sellerOrderId: z.string() }).passthrough()),
  pendingApprovals: z.array(z.object({ id: z.string() }).passthrough()),
  reconciliationExceptions: z.array(z.object({ id: z.string(), kind: z.string() }).passthrough()),
  checkoutAttention: z.array(CheckoutAttention).refine(
    (rows) => new Set(rows.map(({ childId }) => childId)).size === rows.length, 'Duplicate checkout attention child',
  ).optional(),
});
export const ReconciliationRun = z.object({
  runId: z.string(), marketId: z.string(), localDate: z.string(), timeZone: z.string(), rangeFrom: postedInstant, rangeTo: postedInstant, imported: z.boolean(), matched: z.int().nonnegative(),
  openExceptions: z.array(z.object({ id: z.string(), kind: z.string() }).passthrough()),
}).passthrough();
export const Timeline = z.object({ orderId: z.string(), marketId: z.string().optional(), status: OrderStatus, paymentStatus: PaymentStatus, entries: z.array(z.object({ source: z.string(), type: z.string(), at: iso }).passthrough()) });
export const PaymentAction = z.object({ provider: z.enum(['fake', 'stripe']), clientSecret: z.string(), paymentMethodRef: z.string(), until: iso });
export const Operation202 = z.object({ operationId: z.string().nullable() }).passthrough();

export type OrderStatus = z.infer<typeof OrderStatus>;
export type PaymentStatus = z.infer<typeof PaymentStatus>;
export type NextAction = z.infer<typeof NextAction>;
export type OrderItem = z.infer<typeof OrderItem>;
export type Order = z.infer<typeof Order>;
export type PublicListing = z.infer<typeof PublicListing>;
export type Market = z.infer<typeof Market>;
export type Discovery = z.infer<typeof Discovery>;
export type TermChange = z.infer<typeof TermChange>;
export type Offer = z.infer<typeof Offer>;
export type Preview = z.infer<typeof Preview>;
export type CheckoutRevision = z.infer<typeof CheckoutRevision>;
export type CheckoutDifference = z.infer<typeof CheckoutDifference>;
export type CheckoutOrder = z.infer<typeof CheckoutOrder>;
export type CheckoutRejection = z.infer<typeof CheckoutRejection>;
export type CheckoutNeedsAttention = z.infer<typeof CheckoutNeedsAttention>;
export type CheckoutResult = z.infer<typeof CheckoutResult>;
export type IntentBodyChanged = z.infer<typeof IntentBodyChanged>;
export type PurchaseInProgress = z.infer<typeof PurchaseInProgress>;
export type IntentList = z.infer<typeof IntentList>;
export type RecentIntents = z.infer<typeof RecentIntents>;
export type MoneyTrail = z.infer<typeof MoneyTrail>;
export type AcceptResult = z.infer<typeof AcceptResult>;
export type Statement = z.infer<typeof Statement>;
export type Me = z.infer<typeof Me>;
export type OwnedMaker = z.infer<typeof OwnedMaker>;
export type Personas = z.infer<typeof Personas>;
export type Session = z.infer<typeof Session>;
export type Health = z.infer<typeof Health>;
export type PaymentSetup = z.infer<typeof PaymentSetup>;
export type HandoffCodeResult = z.infer<typeof HandoffCodeResult>;
export type HandoffConfirmResult = z.infer<typeof HandoffConfirmResult>;
export type PaymentReview = z.infer<typeof PaymentReview>;
export type CheckoutAttention = z.infer<typeof CheckoutAttention>;
export type CheckoutAttentionResolution = z.infer<typeof CheckoutAttentionResolution>;
export type ReconciliationRun = z.infer<typeof ReconciliationRun>;
export type Timeline = z.infer<typeof Timeline>;
export type PaymentAction = z.infer<typeof PaymentAction>;
export type Operation202 = z.infer<typeof Operation202>;

// The richer discovery route is opt-in. Legacy Discovery intentionally retains its original card shape.
const searchText = z.string().trim().regex(/^[^\u0000\ud800-\udfff]*$/u);
const searchPrice = z.int().min(0).max(1_000_000);
export const DiscoveryFilters = z.strictObject({
  q: searchText.max(120).optional(), region: searchText.min(2).max(40).optional(),
  postalCode: z.string().regex(/^\d{5}$/).optional(), method: z.enum(['pickup', 'delivery']).optional(),
  quantity: z.int().min(1).max(999).optional(), date: z.iso.date().optional(),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
  utcOffset: z.string().regex(/^(Z|[+-](0\d|1[0-8]):[0-5]\d)$/).optional(),
  limit: z.int().min(1).max(100).optional(), offset: z.int().min(0).max(2147483647).optional(),
  area: searchText.min(1).max(80).optional(), minPriceMinor: searchPrice.optional(),
  maxPriceMinor: searchPrice.optional(), alternatives: z.literal(true).optional(),
}).refine(v => (v.minPriceMinor ?? 0) <= (v.maxPriceMinor ?? Infinity)
  && (!v.time || !!v.date) && (!v.utcOffset || !!v.time) && (!v.postalCode || v.method === 'delivery'));
export type DiscoveryFilters = z.infer<typeof DiscoveryFilters>;

const trustCard = z.strictObject({
  ...PublicListing.shape, listingId: z.uuid(), versionId: z.uuid(), priceMinor: z.int().nonnegative(),
  maker: z.strictObject({ ...PublicListing.shape.maker.shape, id: z.uuid() }), available: z.int().nonnegative(),
  matchingPriceMinor: z.int().nonnegative().optional(),
  offer: z.strictObject({ method: z.literal('pickup'), date: z.iso.date().nullable(), priceMinor: z.int().nonnegative() }).optional(),
  recommended: z.literal(true).optional(), verifiedReviewCount: z.int().min(10).optional(),
}).refine(v => v.recommended ? v.available > 0 && v.verifiedReviewCount !== undefined : v.verifiedReviewCount === undefined);
export const TrustDiscovery = z.strictObject({
  market: z.strictObject({ ...Market.shape, id: z.uuid(), currency: z.string().regex(/^[A-Z]{3}$/) }),
  listings: z.array(trustCard), alternatives: z.array(trustCard).optional(),
}).refine(page => {
  const all = [...page.listings, ...page.alternatives ?? []];
  return all.every(card => card.currency === page.market.currency) && new Set(all.map(card => card.listingId)).size === all.length;
});
export type TrustDiscovery = z.infer<typeof TrustDiscovery>;
