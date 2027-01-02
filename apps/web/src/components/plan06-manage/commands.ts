import { Subscriptions as S, type ApiClient } from '@sah/contracts';
import { z } from 'zod';

const summary = S.Summary;
const change = [
  z.strictObject({ kind: z.literal('preview'), maker: S.Maker, summary, choice: S.Choice }),
  z.strictObject({ kind: z.literal('confirm'), maker: S.Maker, summary, view: S.FundingPreview }),
] as const;
const stops = (c: z.infer<(typeof change)[number]>) => {
  const { action } = c.kind === 'preview' ? c.choice : c.view.preview.choice;
  return action === 'cancel' || action === 'revoke';
};

/** Anything that can start coverage, a payment or a renewal. One at a time. */
export const MainCommand = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('quote'), maker: S.Maker, selection: S.Selection }),
  z.strictObject({ kind: z.literal('enroll'), maker: S.Maker, view: S.QuoteView, decision: S.Accept }),
  z.strictObject({ kind: z.literal('pay'), maker: S.Maker, invoice: S.Invoice }),
  ...change,
]).refine(c => (c.kind !== 'preview' && c.kind !== 'confirm') || !stops(c));
export type MainCommand = z.infer<typeof MainCommand>;

/** Ending a renewal or earnings permission. Kept apart so a lost payment cannot prevent it. */
export const StopCommand = z.discriminatedUnion('kind', [...change]).refine(stops);
export type StopCommand = z.infer<typeof StopCommand>;
export type PlanCommand = MainCommand | StopCommand;

export type Reply =
  | { kind: 'quote'; value: S.QuoteView } | { kind: 'enroll'; value: S.Enrollment } | { kind: 'pay'; value: S.Payment }
  | { kind: 'preview'; value: S.FundingPreview } | { kind: 'confirm'; value: S.FundingReceipt };

export async function sendCommand(client: ApiClient['subscriptions'], c: PlanCommand, idempotencyKey: string): Promise<Reply> {
  const call = { idempotencyKey };
  switch (c.kind) {
    case 'quote': return { kind: c.kind, value: await client.quote(c.maker, c.selection, call) };
    case 'enroll': return { kind: c.kind, value: await client.enroll(c.maker, c.view, c.decision, call) };
    case 'pay': return { kind: c.kind, value: await client.payWebsite(c.maker, c.invoice, call) };
    case 'preview': return { kind: c.kind, value: await client.preview(c.maker, c.summary, c.choice, call) };
    case 'confirm': return { kind: c.kind, value: await client.confirm(c.maker, c.summary, c.view, { accepted: true }, call) };
  }
}
