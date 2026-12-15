'use client';

import { ApiError, type CreditReceipt, type OrderCredit } from '@sah/contracts';
import { useCallback, useState } from 'react';
import { z } from 'zod';
import { useApi } from '../../lib/api';
import { useLocale } from '../../lib/locale';
import { useRead } from '../../lib/read';
import { useWords } from '../resolution/copy';
import { Confirm, Problem, Ref } from '../resolution/shared';
import { PayoutReview } from './PayoutReview';
import { financeAccess, useOpsAudience, useReviewedCommand } from './review';

function CreditReview({ order, reload }: { order: OrderCredit; reload: () => Promise<OrderCredit> }) {
  const api = useApi();
  const { client } = api;
  const { money } = useLocale();
  const { say, label } = useWords();
  const [receipt, setReceipt] = useState<CreditReceipt | null>(null);
  const r = order.reservation;
  const write = useReviewedCommand<CreditReceipt>('credit:' + order.orderId + ':' + r?.reservationId, async () => {
    const current = (await reload()).reservation;
    if (!r || !current || current.reservationId !== r.reservationId ||
      current.amountMinor !== r.amountMinor || current.cashDueMinor !== r.cashDueMinor) return 'changed';
    if (current.status === 'applied') return 'recorded';
    return current.status === 'reserved' ? 'ready' : 'changed';
  }, setReceipt);
  if (!financeAccess(api) || !api.isSessionCurrent()) return null;
  if (!r) return <p role="status">{say('No active credit reservation.', 'لا يوجد حجز رصيد نشط.')}</p>;
  if (write.stage === 'denied') return write.feedback;
  const applied = write.stage === 'recorded';
  const state = applied ? 'applied' : r.status;
  return <div className="resolution-result">
    <h3 role="status">{label(state)}</h3>
    <Ref label={label('orderId')} value={order.orderId}/>
    <Ref label={say('Reservation ID', 'معرّف الحجز')} value={r.reservationId}/>
    <dl className="ops-counts">
      <div className="between"><dt>{say('Buyer credit', 'رصيد المشتري')}</dt><dd>{money(r.amountMinor, 'USD')}</dd></div>
      <div className="between"><dt>{say('Card portion', 'حصة البطاقة')}</dt><dd>{money(r.cashDueMinor, 'USD')}</dd></div>
      {r.restoredMinor > 0 && <div className="between"><dt>{say('Restored credit', 'الرصيد المُعاد')}</dt>
        <dd>{money(r.restoredMinor, 'USD')}</dd></div>}
    </dl>
    {receipt && <Ref label={say('Application ID', 'معرّف التطبيق')} value={receipt.id}/>}
    {state === 'reserved' && <form onSubmit={event => {
      event.preventDefault();
      if (write.stage !== 'idle' || !new FormData(event.currentTarget).has('confirmed')) return;
      void write.submit(JSON.stringify([r.amountMinor, r.cashDueMinor]), async call => {
        const result = await client.ops.applyCredit(order.orderId, {
          marketId: order.marketId, currency: order.currency, reservationId: r.reservationId,
        }, call);
        if (result.kind !== 'apply' || result.reservationId !== r.reservationId ||
          result.amountMinor !== r.amountMinor || result.cashDueMinor !== r.cashDueMinor) {
          throw new ApiError(0, 'response_identity_mismatch');
        }
        return result;
      });
    }}>
      <fieldset className="resolution-form" disabled={write.stage !== 'idle'}>
        <Confirm>{say('I confirm the buyer chose this credit and I am neither the buyer nor the maker.',
          'أؤكد أن المشتري اختار هذا الرصيد وأنني لست المشتري أو الصانع.')}</Confirm>
        <button>{say('Apply reserved credit', 'تطبيق الرصيد المحجوز')}</button>
      </fieldset>
    </form>}
    {write.feedback}
  </div>;
}

function RecordLookup({ kind }: { kind: 'credit' | 'payout' }) {
  const api = useApi();
  const { say, label } = useWords();
  const [input, setInput] = useState('');
  const [selection, select] = useState<{ id: string } | null>(null);
  const [invalid, setInvalid] = useState(false);
  const { client, marketId, ownedMaker, isSessionCurrent } = api;
  const credit = kind === 'credit';
  const order = useCallback(async () => {
    if (!selection || !isSessionCurrent()) throw new ApiError(401, 'unauthenticated');
    const value = await client.orderCredit(selection.id, { marketId, currency: 'USD' });
    if (value.marketId !== marketId || value.orderId !== selection.id || value.currency !== 'USD') {
      throw new ApiError(0, 'response_identity_mismatch');
    }
    return value;
  }, [selection, client, isSessionCurrent, marketId]);
  const payouts = useCallback(async () => {
    if (!selection || selection.id === ownedMaker?.id || !isSessionCurrent()) throw new ApiError(403, 'missing_grant');
    const value = await client.ops.payouts({ makerId: selection.id, marketId });
    if (value.marketId !== marketId || value.makerId !== selection.id || value.currency !== 'USD') {
      throw new ApiError(0, 'response_identity_mismatch');
    }
    return value;
  }, [selection, client, isSessionCurrent, marketId, ownedMaker?.id]);
  const audienceCurrent = useOpsAudience(api);
  const permitted = audienceCurrent() && financeAccess(api);
  const election = useRead(permitted && credit && selection ? order : null);
  const statement = useRead(permitted && !credit && selection ? payouts : null);
  if (!permitted) return null;
  const read = credit ? election : statement;
  const title = credit ? say('Reserved buyer credit', 'رصيد المشتري المحجوز') : say('Maker payouts', 'مستحقات الصانع');
  return <section className="panel resolution" aria-label={title}>
    <h2>{title}</h2>
    <form className="resolution-lookup" onSubmit={event => {
      event.preventDefault();
      if (!audienceCurrent() || !financeAccess(api)) return;
      const id = z.uuid().toLowerCase().safeParse(input.trim());
      const usable = id.success && (credit || id.data !== ownedMaker?.id);
      setInvalid(!usable);
      select(usable ? { id: id.data } : null);
    }}>
      <label className="field">{credit ? say('Credit order ID', 'معرّف طلب الرصيد') : say('Payout maker ID', 'معرّف صانع المستحقات')}
        <input required dir="ltr" autoComplete="off" value={input} onChange={e => {
          setInput(e.currentTarget.value); setInvalid(false); select(null);
        }}/>
      </label>
      <button className="secondary" disabled={read.pending || !input.trim()}>
        {credit ? say('Review credit', 'مراجعة الرصيد') : say('Review payouts', 'مراجعة المستحقات')}
      </button>
    </form>
    {invalid && <p role="alert">{say('Check the ID and choose an independent record.',
      'تحقق من المعرّف واختر سجلًا مستقلًا.')}</p>}
    <Problem error={read.error}/>
    {read.pending && <p role="status">{label('loading')}</p>}
    {!read.error && !read.pending && <>
      {election.value && <CreditReview order={election.value} reload={order}/>}
      {statement.value && <PayoutReview statement={statement.value}/>}
    </>}
  </section>;
}

export function FinanceMoney() {
  const api = useApi();
  if (!financeAccess(api)) return null;
  return <><RecordLookup kind="credit"/><RecordLookup kind="payout"/></>;
}
