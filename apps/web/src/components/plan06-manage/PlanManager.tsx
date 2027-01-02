'use client';

import { Subscriptions as S, type ApiClient } from '@sah/contracts';
import { useCallback, useState } from 'react';
import { useApi } from '../../lib/api';
import { useLocale } from '../../lib/locale';
import { useRead } from '../../lib/read';
import { useSubscriptionCommand, type CommandOutcome } from '../../lib/subscription-commands';
import { MakerSubscriptionPanel } from '../plan06/MakerSubscriptionPanel';
import { OfferReview } from '../plan06-offer/OfferReview';
import { MainCommand, sendCommand, StopCommand, type PlanCommand, type Reply } from './commands';
import { ChangeReview, PayReview, Receipt, Recovery } from './Reviews';
import { usePlanText } from './text';
import styles from './manage.module.css';

/** The maker's own plan: current state, explicit choices and recovery. The server decides which choices exist. */
export function PlanManager() {
  const { client, person, ownedMaker, market, marketId, restoring, isSessionCurrent, storage } = useApi();
  const key = useSessionKey(isSessionCurrent);
  if (restoring || !person || !ownedMaker || !market || !isSessionCurrent() || ownedMaker.personId !== person.personId
    || ownedMaker.marketId !== marketId || market.id !== marketId || market.currency !== 'USD' || market.currencyExponent !== 2) return null;
  return <Manager key={key} actorId={person.personId} makerId={ownedMaker.id} marketId={marketId} zone={market.timezone}
    client={client.subscriptions} scope={storage.scope} isSessionCurrent={isSessionCurrent}/>;
}

/** Changes with every session, so no open review or receipt reaches the next account. */
function useSessionKey(session: () => boolean) {
  const [current, setCurrent] = useState({ session, key: 0 });
  if (current.session === session) return current.key;
  const next = { session, key: current.key + 1 };
  setCurrent(next);
  return next.key;
}

type Open =
  | { kind: 'offer'; view: S.QuoteView; startedAtMs: number }
  | { kind: 'change'; summary: S.Summary; view: S.FundingPreview }
  | { kind: 'pay'; summary: S.Summary; invoice: S.Invoice }
  | { kind: 'receipt'; receipt: S.Preference };

function Manager({ actorId, makerId, marketId, zone, client, scope, isSessionCurrent }: {
  actorId: string; makerId: string; marketId: string; zone: string; client: ApiClient['subscriptions']; scope: string; isSessionCurrent: () => boolean;
}) {
  const [maker] = useState<S.Maker>({ actorId, makerId, marketId, currency: 'USD' });
  const { locale, dir } = useLocale();
  const t = usePlanText(zone);
  const { say } = t;

  const load = useCallback(async (paying?: S.Invoice) => {
    // After a lost payment the client needs its invoice first, then the summary
    // it will compare with, before it permits a repeat or a stop.
    if (paying) await client.invoice(maker, paying.invoice.invoiceId);
    const summary = await client.get(maker);
    return { summary, statement: await client.statement(maker) };
  }, [client, maker]);
  const { value, error, pending: reading, reload } = useRead(useCallback(() => load(), [load]));
  const send = useCallback((c: PlanCommand, idempotencyKey: string) => sendCommand(client, c, idempotencyKey), [client]);
  const main = useSubscriptionCommand<MainCommand, Reply>({ scope, actorId, schema: MainCommand, send });
  const stop = useSubscriptionCommand<StopCommand, Reply>({ scope, actorId, schema: StopCommand, send, slot: 'stop' });
  const [open, setOpen] = useState<Open | null>(null);
  const [message, setMessage] = useState<{ text: string; failed: boolean } | null>(null);
  const [sending, setSending] = useState(false);
  const [checked, setChecked] = useState<{ main: MainCommand | null; stop: StopCommand | null }>({ main: null, stop: null });

  const summary = value?.summary;
  const busy = reading || sending;
  const unusable = busy || !!error || !summary;
  const mainLocked = unusable || main.occupied || stop.occupied;
  // A maker can still stop while a payment is unconfirmed, once the plan has been read again.
  const paymentChecked = main.pending?.kind === 'pay' && checked.main === main.pending;
  const stopLocked = unusable || stop.occupied || (main.occupied && !paymentChecked);

  async function refresh() {
    const seen = { main: main.pending, stop: stop.pending };
    let fresh = false;
    await reload({ task: async () => {
      const next = await load(seen.main?.kind === 'pay' ? seen.main.invoice : undefined);
      fresh = true;
      return next;
    } });
    if (fresh) setChecked(seen);
  }

  async function run(command: PlanCommand, outcome: Promise<CommandOutcome<Reply>>, startedAtMs: number, replayed = false) {
    setSending(true);
    setMessage(null);
    const result = await outcome;
    setOpen(null);
    if (result.status === 'done') {
      const reply = result.result;
      // A repeated offer or preview may be old. It changed nothing, so ask for a new one instead of showing it.
      if (!replayed && reply.kind === 'quote') setOpen({ kind: 'offer', view: reply.value, startedAtMs });
      else if (!replayed && reply.kind === 'preview' && command.kind === 'preview') setOpen({ kind: 'change', summary: command.summary, view: reply.value });
      else if (reply.kind === 'confirm') setOpen({ kind: 'receipt', receipt: reply.value.receipt });
      setMessage(t.result(reply));
    } else if (result.status === 'rejected') setMessage({ failed: true, text: t.refused(result.error.code) });
    else if (result.status !== 'unconfirmed') setMessage({ failed: true, text: t.unsent(result.status) });
    const changedNothing = result.status === 'done' && (result.result.kind === 'quote' || result.result.kind === 'preview');
    if (result.status !== 'unconfirmed' && !changedNothing) await reload();
    setSending(false);
  }
  const submitMain = (command: MainCommand) => run(command, main.submit(command), Date.now());
  const submitStop = (command: StopCommand) => run(command, stop.submit(command), Date.now());
  const isStop = (c: S.Choice) => c.action === 'cancel' || c.action === 'revoke';
  const preview = (choice: S.Choice) => {
    const command = { kind: 'preview', maker, summary: summary!, choice } as const;
    return isStop(choice) ? submitStop(command) : submitMain(command);
  };
  const confirm = (from: S.Summary, view: S.FundingPreview) => {
    const command = { kind: 'confirm', maker, summary: from, view } as const;
    return isStop(view.preview.choice) ? submitStop(command) : submitMain(command);
  };
  async function reviewPayment(from: S.Summary) {
    setSending(true);
    setMessage(null);
    try {
      const invoice = await client.invoice(maker, from.invoice!.invoiceId);
      if (invoice.invoice.actions.includes('web-payment')) setOpen({ kind: 'pay', summary: from, invoice });
      else { setMessage({ failed: true, text: t.refused('conflict') }); await reload(); }
    } catch (e) { setMessage({ failed: true, text: t.readError(e) }); }
    setSending(false);
  }

  const stale = (from: S.Summary) => JSON.stringify([from.version, from.invoice, from.agreement, from.renewal, from.actions])
    !== JSON.stringify(summary && [summary.version, summary.invoice, summary.agreement, summary.renewal, summary.actions]);
  const choices = summary ? availableChoices(summary) : [];
  const unconfirmed = !sending && (main.pending ?? stop.pending);

  return <div className={styles.manager} lang={locale} dir={dir}>
    {([[main, checked.main], [stop, checked.stop]] as const).map(([slot, seen], index) => !sending && slot.pending &&
      <Recovery key={index} command={slot.pending} zone={zone} checked={seen === slot.pending} busy={busy}
        check={() => void refresh()} replay={() => void run(slot.pending!, slot.replay(), Date.now(), true)}/>)}
    {!sending && ((main.occupied && !main.pending) || (stop.occupied && !stop.pending)) && <p role="alert" className="notice">
      {say('Another subscription request from this account is not confirmed. Finish it first.', 'هناك طلب اشتراك آخر من هذا الحساب لم يُؤكَّد. أكمله أولًا.')}</p>}
    {message && <p role={message.failed ? 'alert' : 'status'} className={`notice ${message.failed ? 'error' : ''}`}>{message.text}</p>}
    {error ? <p role="alert" className="notice error">{t.readError(error)}</p> : null}
    {!value && reading && <p>{say('Loading your plan…', 'جارٍ تحميل خطتك…')}</p>}

    {open?.kind === 'offer' && <OfferReview read={{ view: open.view, startedAtMs: open.startedAtMs, isSessionCurrent }}
      onAccept={(view, decision) => submitMain({ kind: 'enroll', maker, view, decision })}/>}
    {open?.kind === 'change' && <ChangeReview key={open.view.preview.id} {...open} zone={zone} stale={stale(open.summary)}
      locked={isStop(open.view.preview.choice) ? stopLocked : mainLocked} confirm={() => void confirm(open.summary, open.view)} close={() => setOpen(null)}/>}
    {open?.kind === 'pay' && <PayReview invoice={open.invoice} zone={zone} stale={stale(open.summary)} locked={mainLocked}
      pay={() => void submitMain({ kind: 'pay', maker, invoice: open.invoice })} close={() => setOpen(null)}/>}
    {open?.kind === 'receipt' && <Receipt key={open.receipt.consentId} receipt={open.receipt} zone={zone}/>}

    {value && <MakerSubscriptionPanel read={{ statement: value.statement, isSessionCurrent }}/>}
    <div className={styles.actions}>
      {summary && (!open || open.kind === 'receipt') && <>
        {summary.actions.includes('quote') && !main.occupied && <button type="button" disabled={mainLocked}
          onClick={() => void submitMain({ kind: 'quote', maker, selection: { locale } })}>{say('See plan options', 'عرض خيارات الخطة')}</button>}
        {summary.invoice?.actions.includes('web-payment') && <button type="button" disabled={mainLocked}
          onClick={() => void reviewPayment(summary)}>{say('Review website payment', 'مراجعة الدفع عبر الموقع')}</button>}
        {choices.map(choice => <button key={t.choice(choice, summary)} type="button" className="secondary"
          disabled={isStop(choice) ? stopLocked : mainLocked} onClick={() => void preview(choice)}>{t.choice(choice, summary)}</button>)}
      </>}
      {!unconfirmed && <button type="button" className="secondary" disabled={busy} onClick={() => void refresh()}>{say('Refresh', 'تحديث')}</button>}
    </div>
  </div>;
}

/** Only choices the server lists, and only methods that would change something. */
function availableChoices({ agreement, invoice, renewal, actions }: S.Summary): S.Choice[] {
  if (!agreement) return [];
  const { agreementId } = agreement;
  const routes = ['website', 'earnings'] as const;
  return [
    ...(actions.includes('invoice') && invoice ? routes
      // A monthly website choice only asks for payment. Each invoice still needs its own confirmation, and a new one after a decline.
      .filter(route => route === 'website' ? !invoice.websiteConsent : route !== invoice.currentRoute)
      .map(route => ({ agreementId, action: 'invoice' as const, invoiceId: invoice.invoiceId, route })) : []),
    ...(actions.includes('future') ? routes.filter(route => route !== renewal?.route).map(route => ({ agreementId, action: 'future' as const, route })) : []),
    ...(actions.includes('revoke') && renewal ? [{ agreementId, action: 'revoke' as const }] : []),
    ...(actions.includes('cancel') ? [{ agreementId, action: 'cancel' as const }] : []),
  ];
}
