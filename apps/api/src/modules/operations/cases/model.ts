import { z } from 'zod';
import type { StaffRole } from '@sah/domain';
import { SANDBOX_IDS } from '../../../sandbox/seed';
import { uuid } from '../../orders/validation';

const note = z.string().trim().min(3).max(2000).refine(s => !s.includes('\0'));
// Opaque identifiers only. Reading a case never dereferences a client-supplied URL.
const reference = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const attachments = z.array(z.strictObject({
  kind: z.enum(['photo', 'message', 'specification', 'record']), reference,
})).max(12);
const statement = { statement: note, evidence: attachments.default([]) };
export const intake = z.strictObject({
  issue: z.enum(['missing_item', 'opening', 'safety', 'visible_defect', 'taste']),
  lineIds: z.array(uuid).min(1).max(100).refine(lines => new Set(lines).size === lines.length),
  timeSensitive: z.boolean().default(false), ...statement,
});

const version = { expectedVersion: z.number().int().positive() };
const reason = { ...version, reason: note };
export const action = z.union([
  z.strictObject({ ...version, type: z.literal('statement'), ...statement }),
  z.strictObject({ ...reason, type: z.literal('assess_safety'), scope: z.enum(['item', 'store']), communication: note }),
  z.strictObject({ ...reason, type: z.literal('assess_safety'), scope: z.literal('batch'), batchRef: reference,
    affectedOrderIds: z.array(uuid).min(1).max(200), communication: note }),
  z.strictObject({ ...reason, type: z.literal('decide'), outcome: z.literal('no_remedy') }),
  z.strictObject({ ...reason, type: z.literal('decide'), outcome: z.literal('owed'), owedRemedyId: uuid }),
  z.strictObject({ ...reason, type: z.literal('decide'), outcome: z.literal('maker_debit'),
    amountMinor: z.number().int().positive().max(2_147_483_647),
    corroboration: z.strictObject({ kind: z.literal('record'), reference }) }),
  z.strictObject({ ...reason, type: z.literal('finance_review') }),
  z.strictObject({ ...reason, type: z.literal('withdraw') }),
  z.strictObject({ ...reason, type: z.literal('release') }),
  z.strictObject({ ...reason, type: z.literal('execute') }),
  z.strictObject({ ...version, type: z.literal('accept') }),
  z.strictObject({ ...reason, type: z.literal('object') }),
  z.strictObject({ ...reason, type: z.literal('appeal') }),
  z.strictObject({ ...reason, type: z.literal('review'), outcome: z.enum(['reverse', 'uphold']) }),
  z.strictObject({ ...reason, type: z.literal('close') }),
  z.strictObject({ ...reason, type: z.literal('reopen'), evidence: attachments.min(1).optional() }),
]);

export type Intake = z.infer<typeof intake>;
export type Action = z.infer<typeof action>;
export type CaseRole = StaffRole | 'customer' | 'maker';
export type Status = 'open' | 'escalated' | 'assessed' | 'awaiting_finance' | 'awaiting_maker'
  | 'awaiting_execution' | 'under_review' | 'reversed' | 'decided' | 'verifying' | 'closed';

export interface Signer {
  personId: string; grantId: string; founder: boolean; role: StaffRole; at: string;
  marketId?: string | null; expiresAt?: string | null;
}
export interface Decision {
  outcome: 'no_remedy' | 'maker_debit' | 'owed';
  amountMinor: number;
  signers: Signer[];
  release?: Signer;
  executor?: Signer;
  retryApprovedFor?: string;
  termsHash?: string;
  aggregateMinor?: number;
  owedRemedyId?: string;
  objectionDeadline?: string;
  makerResponse?: 'accepted' | 'objected';
  priorReviewers?: string[];
  reversed?: boolean;
}

// A release is a separate authorization. It never fills a slot in the approval matrix.
export function decisionAuthorities(decision: Decision) {
  const authorities = [...decision.signers];
  if (decision.release) authorities.push(decision.release);
  if (decision.executor) authorities.push(decision.executor);
  return authorities;
}

// Additional platform Owners are not members of the sandbox's founding pair.
export function isNamedFounder(personId: string) {
  return personId === SANDBOX_IDS.people.founderA || personId === SANDBOX_IDS.people.founderB;
}

export function decisionParticipants(decision: Decision, foundersOnly = false) {
  const original = decisionAuthorities(decision).filter(s => !foundersOnly || s.founder);
  const participants = [...original.map(s => s.personId), ...(decision.priorReviewers ?? [])];
  // Earlier events may have counted any Owner as a founder, including in prior reviews.
  return new Set(foundersOnly ? participants.filter(isNamedFounder) : participants);
}

export interface State {
  status: Status;
  makerReplied?: boolean;
  reviewed?: boolean;
  decision?: Decision;
  review?: {
    mode: 'independent' | 'joint_reconsideration';
    dueAt: string;
    failedAttemptId?: string;
    votes: (Signer & { outcome: 'reverse' | 'uphold' })[];
  };
}
export interface CaseHeader {
  caseId: string; orderId: string; issue: Intake['issue']; lineIds: string[]; policyVersion: string;
  openedAt: Date; handoffAt: Date | null; intakeDue: Date | null; makerDue: Date | null; supportDue: Date;
}
export interface CaseRow extends CaseHeader { version: number; state: State }
export const hour = 3_600_000;
