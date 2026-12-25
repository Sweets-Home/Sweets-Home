import type { MakerPayouts as Statement } from '@sah/contracts';
import { isolate } from '@sah/i18n';
import { useCallback, useState } from 'react';
import { View } from 'react-native';
import { useApi } from '../api';
import { Action, useMoneyText } from '../components/CheckoutReview';
import { useSandboxResource } from '../hooks';
import { LocalizedText } from '../locale';
import { Heading, LoadState, styles, useSupportText } from '../support/shared';

function usePayoutLabels() {
  const { text } = useSupportText();
  return {
    pending: text('Pending', 'قيد الانتظار'),
    held: text('On hold', 'معلّق'),
    available: text('Available', 'متاح'),
    reversed: text('Reversed', 'تم عكس المبلغ'),
    scheduled: text('Scheduled', 'مجدول'),
    sent: text('Sent to provider', 'أُرسل إلى مزوّد الدفع'),
    failed: text('Failed', 'فشلت الدفعة'),
    paid: text('Provider reported paid', 'أفاد مزوّد الدفع بإتمام الدفعة'),
    not_earned: text('Earnings pending', 'الأرباح قيد الانتظار'),
    eligibility_window: text('Waiting period', 'فترة الانتظار'),
    provider_unavailable: text('Provider unavailable', 'مزوّد الدفع غير متاح'),
    cycle_transition: text('Payout schedule changing', 'جدول الدفعات قيد التغيير'),
    cycle_review: text('Schedule under review', 'الجدول قيد المراجعة'),
    cycle_required: text('Schedule needed', 'يلزم تحديد جدول الدفعات'),
    reconciliation: text('Balance under review', 'الرصيد قيد المراجعة'),
    destination_unverified: text('Destination unverified', 'وجهة الدفع غير مؤكدة'),
    no_proceeds: text('No proceeds', 'لا توجد عائدات'),
    adjustment_review: text('Adjustment under review', 'التسوية قيد المراجعة'),
    order_reversed: text('Order reversed', 'تم عكس مبلغ الطلب'),
    financial_hold: text('Financial hold', 'تعليق مالي'),
    provider_failed: text('Provider reported failure', 'أفاد مزوّد الدفع بفشل الدفعة'),
    awaiting_confirmation: text('Awaiting confirmation', 'بانتظار التأكيد'),
    below_minimum: text('Below the payout minimum', 'أقل من الحد الأدنى للدفع'),
    finance_review: text('Finance review', 'مراجعة الفريق المالي'),
    await_eligibility: text('Wait for eligibility', 'انتظار الاستحقاق'),
    await_run: text('Wait for the payout run', 'انتظار موعد الدفعة'),
    review_hold: text('Review hold', 'مراجعة التعليق'),
    verify_return: text('Verify return of funds', 'التحقق من إعادة المبلغ'),
    verify_destination: text('Verify destination', 'التحقق من وجهة الدفع'),
    verify_provider_status: text('Verify provider status', 'التحقق من حالة مزوّد الدفع'),
  };
}

export function MakerPayouts() {
  const { text } = useSupportText();
  const [open, setOpen] = useState(false);
  const label = text('Payout statement', 'كشف الدفعات');
  if (!open) return <Action label={label} onPress={() => setOpen(true)} />;
  return <View style={styles.card}>
    <Heading>{label}</Heading>
    <PayoutDetails />
  </View>;
}

function PayoutStatus({ item }: { item: Statement['lines'][number] | Statement['batches'][number] }) {
  const labels = usePayoutLabels();
  const { text } = useSupportText();
  return <>
    <LocalizedText style={styles.bold}>{labels[item.state]}</LocalizedText>
    {item.reason && <LocalizedText>{labels[item.reason]}</LocalizedText>}
    {item.nextAction && <LocalizedText>{text('Next step', 'الخطوة التالية')} · {labels[item.nextAction]}</LocalizedText>}
    {item.providerRef && <LocalizedText selectable style={styles.note}>
      {text('Payout reference', 'مرجع الدفعة')} · {isolate(item.providerRef)}
    </LocalizedText>}
  </>;
}

function PayoutDetails() {
  const { client, market, session, isScopeCurrent } = useApi();
  const { text, when } = useSupportText();
  const money = useMoneyText();
  const labels = usePayoutLabels();
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision(value => value + 1);
  const load = useCallback(async () => {
    const maker = await client.ownedMaker();
    if (!isScopeCurrent() || maker.personId !== session?.personId || maker.marketId !== market?.id) {
      throw new Error('maker_mismatch');
    }
    const result = await client.makerPayouts({ makerId: maker.id, marketId: maker.marketId });
    if (result.currency !== market.currency || result.timezone !== market.timezone) throw new Error('market_mismatch');
    return result;
  }, [client, market?.id, market?.currency, market?.timezone, session?.personId, isScopeCurrent, revision]);
  const { data, error } = useSandboxResource(load, null);
  if (!data) return <LoadState error={error} retry={refresh} />;

  return <>
    <View style={styles.inset}>
      <LocalizedText style={styles.bold}>{text('Available for payout', 'المتاح للدفع')} · {money(data.availableMinor)}</LocalizedText>
      {data.scheduleReason && <LocalizedText>{labels[data.scheduleReason]}</LocalizedText>}
      {[data.cycle, data.nextCycle].map((cycle, index) => cycle && <View style={styles.group} key={cycle.version}>
        <LocalizedText style={styles.bold}>
          {index ? text('Upcoming schedule', 'الجدول القادم') : text('Current schedule', 'الجدول الحالي')}
          {' · '}{cycle.plan === 'basic' ? text('Basic', 'أساسي') : text('Premium', 'مميز')}
        </LocalizedText>
        <LocalizedText>{cycle.cadence === 'weekly' ? text('Weekly', 'أسبوعيًا') : text('Every two weeks', 'كل أسبوعين')}</LocalizedText>
        <LocalizedText>{text('Effective from', 'يسري من')} · {when(cycle.effectiveAt)}</LocalizedText>
        <LocalizedText>{text('Minimum payout', 'الحد الأدنى للدفع')} · {money(cycle.minimumMinor)}</LocalizedText>
      </View>)}
      {data.nextRun && <>
        <LocalizedText>{text('Next cutoff', 'الموعد النهائي القادم')} · {when(data.nextRun.cutoffAt)}</LocalizedText>
        <LocalizedText>{text('Next run', 'موعد الدفعة القادمة')} · {when(data.nextRun.runAt)}</LocalizedText>
      </>}
    </View>
    <View style={styles.group}>
      <LocalizedText style={styles.note}>{text('Estimated bank arrival unavailable', 'تاريخ الوصول المتوقع إلى البنك غير متاح')}</LocalizedText>
      <LocalizedText style={styles.note}>{text('Actual bank arrival unavailable', 'تاريخ الوصول الفعلي إلى البنك غير متاح')}</LocalizedText>
    </View>
    {data.lines.map(line => <View key={line.payableId} style={styles.item}>
      <LocalizedText style={styles.bold}>{text('Order payout', 'دفعة الطلب')} · {money(line.amountMinor)}</LocalizedText>
      <LocalizedText selectable>{text('Order', 'الطلب')} · {isolate(line.orderId)}</LocalizedText>
      <PayoutStatus item={line} />
      {line.eligibleAt && <LocalizedText>{text('Eligibility date', 'تاريخ الاستحقاق')} · {when(line.eligibleAt)}</LocalizedText>}
      {line.reviewAt && <LocalizedText>{text('Review date', 'تاريخ المراجعة')} · {when(line.reviewAt)}</LocalizedText>}
      {line.batchId && <LocalizedText selectable>{text('Batch', 'المجموعة')} · {isolate(line.batchId)}</LocalizedText>}
    </View>)}
    {data.adjustments.map(adjustment => <View key={adjustment.adjustmentId} style={styles.item}>
      <LocalizedText>{adjustment.reason === 'missing_item' ? text('Missing item adjustment', 'تسوية صنف مفقود')
        : adjustment.reason === 'order_change' ? text('Price change', 'تغيير السعر') : text('Payout adjustment', 'تسوية الدفعة')} · {money(adjustment.amountMinor)}</LocalizedText>
      {adjustment.orderId && <LocalizedText selectable>{text('Order', 'الطلب')} · {isolate(adjustment.orderId)}</LocalizedText>}
      {adjustment.batchId && <LocalizedText selectable>{text('Batch', 'المجموعة')} · {isolate(adjustment.batchId)}</LocalizedText>}
    </View>)}
    {data.batches.map(batch => <View key={batch.batchId} style={styles.inset}>
      <LocalizedText selectable style={styles.bold}>{text('Batch', 'المجموعة')} · {isolate(batch.batchId)}</LocalizedText>
      <PayoutStatus item={batch} />
      <LocalizedText>{text('Cutoff', 'الموعد النهائي')} · {when(batch.cutoffAt)}</LocalizedText>
      <LocalizedText>{text('Run', 'موعد التنفيذ')} · {when(batch.runAt)}</LocalizedText>
      <LocalizedText>{text('Offset', 'المقاصة')} · {money(batch.offsetMinor)}</LocalizedText>
      <LocalizedText style={styles.bold}>{text('Net payout', 'صافي الدفعة')} · {money(batch.netMinor)}</LocalizedText>
      {batch.attempts.map((attempt, index) => <View key={attempt.attemptId} style={styles.item}>
        <LocalizedText>{text('Attempt', 'المحاولة')} {index + 1} · {labels[attempt.status]}</LocalizedText>
        <LocalizedText style={styles.note} selectable>{isolate(attempt.providerRef)}</LocalizedText>
        {attempt.balanceReturned && <LocalizedText>{text('Balance returned', 'تمت إعادة الرصيد')}</LocalizedText>}
        {attempt.replaces && <LocalizedText style={styles.note} selectable>
          {text('Replaces', 'تحل محل')} · {isolate(batch.attempts[index - 1].providerRef)}
        </LocalizedText>}
      </View>)}
    </View>)}
    <Action label={text('Refresh payouts', 'تحديث الدفعات')} onPress={refresh} />
  </>;
}
