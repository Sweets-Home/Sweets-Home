import { ApiError, type CaseDetail, type CaseReceipt, type Order } from '@sah/contracts';
import { isolate } from '@sah/i18n';
import { useCallback, useState } from 'react';
import { View } from 'react-native';
import { useApi } from '../api';
import { Action, useMoneyText } from '../components/CheckoutReview';
import { useCopy } from '../copy';
import { useSandboxResource } from '../hooks';
import { LocalizedText } from '../locale';
import { screenStyles } from '../screens/styles';
import { DecisionForm, StatementForm, type DecisionAction } from './Forms';
import { useCaseLabels } from './labels';
import { Heading, LoadState, styles, useSupportText } from './shared';

export type Viewer = 'customer' | 'maker';
type Detail = CaseDetail<Viewer>;

function CaseHistory({ detail, viewer }: { detail: Detail; viewer: Viewer }) {
  const { text, when } = useSupportText();
  const labels = useCaseLabels();
  return <View style={styles.group}>
    <Heading>{text('Case history', 'سجل الحالة')}</Heading>
    {detail.events.map(event => {
      const own = event.role === viewer ? event.details : null;
      const party = event.role === 'maker' ? text('Maker', 'الطباخ') : event.role === 'customer'
        ? text('Customer', 'العميل') : text('Staff', 'الفريق');
      return <View key={event.version} style={styles.item}>
        <LocalizedText style={styles.bold}>{labels.event[event.action]} · {party}</LocalizedText>
        <LocalizedText style={styles.note}>{when(event.at)}</LocalizedText>
        {event.outcome && <LocalizedText>{labels.outcome[event.outcome]}</LocalizedText>}
        {own && 'statement' in own && <>
          <LocalizedText style={screenStyles.body}>{own.statement}</LocalizedText>
          {own.evidence?.map(({ kind, reference }, index) =>
            <LocalizedText key={index} selectable style={styles.note}>{labels.evidence[kind]} · {isolate(reference)}</LocalizedText>)}
        </>}
        {own && 'reason' in own && <LocalizedText style={screenStyles.body}>{own.reason}</LocalizedText>}
      </View>;
    })}
  </View>;
}

function Decision({ detail }: { detail: Detail }) {
  const { text, when } = useSupportText();
  const labels = useCaseLabels();
  const money = useMoneyText();
  const { decision, pendingMinor, currency } = detail;
  if (!decision) return null;
  const settlement = {
    due: text('Refund queued', 'الاسترداد في قائمة الانتظار'),
    processing: text('Refund processing', 'جارٍ الاسترداد'),
    failed: text('Refund failed. Contact support.', 'تعذّر الاسترداد. تواصل مع الدعم.'),
    superseded: text('Refund attempt replaced', 'استُبدلت محاولة الاسترداد'),
    settled: text('Refund settlement verified', 'تم التحقق من تسوية الاسترداد'),
  };
  return <View style={styles.inset}>
    <LocalizedText style={styles.bold}>
      {detail.status === 'awaiting_finance' ? text('Proposal', 'المقترح') : text('Original decision', 'القرار الأصلي')} · {labels.outcome[decision.outcome]}
    </LocalizedText>
    <LocalizedText>{text('Original amount', 'المبلغ الأصلي')} · {money(decision.amountMinor, currency)}</LocalizedText>
    <LocalizedText style={styles.bold}>{text('Pending amount', 'المبلغ المعلّق')} · {money(pendingMinor, currency)}</LocalizedText>
    {decision.reversed && <LocalizedText>{text('The original decision was reversed.', 'أُلغي القرار الأصلي.')}</LocalizedText>}
    {decision.makerResponse && <LocalizedText>{decision.makerResponse === 'accepted'
      ? text('Maker accepted', 'قبِل الطباخ القرار') : text('Maker objected', 'اعترض الطباخ على القرار')}</LocalizedText>}
    {decision.objectionDeadline && !detail.deadlines.objection &&
      <LocalizedText>{labels.deadline.objection} · {when(decision.objectionDeadline)}</LocalizedText>}
    {decision.owedRemedyId && <LocalizedText selectable style={styles.note}>
      {text('Remedy reference', 'مرجع التعويض')} · {isolate(decision.owedRemedyId)}
    </LocalizedText>}
    {decision.settlement && <LocalizedText style={styles.bold}>{settlement[decision.settlement]}</LocalizedText>}
    {pendingMinor > 0 && <LocalizedText style={styles.note}>{text(
      'The disputed amount is pending. Any separately owed refund continues independently.',
      'المبلغ محل النزاع معلّق. تستمر معالجة أي استرداد مستحق بشكل مستقل.')}</LocalizedText>}
  </View>;
}

function CaseActions({ detail, viewer, saved, conflict }: {
  detail: Detail; viewer: Viewer; saved: (receipt: CaseReceipt) => void; conflict: () => void;
}) {
  const { text } = useSupportText();
  const [action, setAction] = useState<DecisionAction | 'statement' | null>(null);
  const { caseId, version, status, decision } = detail;
  const props = { caseId, version, saved, conflict };
  const canRespond = viewer === 'maker' && decision?.outcome === 'maker_debit'
    && !decision.reversed && !decision.makerResponse && !!decision.objectionDeadline && !detail.overdue.includes('objection');
  const canAppeal = decision && status !== 'under_review' && status !== 'awaiting_finance';
  return <View style={styles.group}>
    {!action && <>
      {status !== 'closed' && <Action label={text('Add a statement', 'إضافة إفادة')} onPress={() => setAction('statement')} />}
      {canRespond && status === 'awaiting_maker' && <Action label={text('Accept decision', 'قبول القرار')} onPress={() => setAction('accept')} />}
      {canRespond && (status === 'awaiting_maker' || status === 'under_review') &&
        <Action label={text('Object to decision', 'الاعتراض على القرار')} onPress={() => setAction('object')} />}
      {canAppeal && <Action label={text('Appeal decision', 'استئناف القرار')} onPress={() => setAction('appeal')} />}
    </>}
    {action === 'statement' && <StatementForm {...props} />}
    {action && action !== 'statement' && <DecisionForm {...props} action={action} />}
    {action && <Action label={text('Cancel action', 'إلغاء الإجراء')} onPress={() => setAction(null)} />}
  </View>;
}

export function CaseRecord({ order, viewer, caseId, minVersion, onRefreshOrder }: {
  order: Order; viewer: Viewer; caseId: string; minVersion: number; onRefreshOrder: () => void;
}) {
  const { client } = useApi();
  const { text, when } = useSupportText();
  const copy = useCopy();
  const labels = useCaseLabels();
  const [read, setRead] = useState({ minVersion, changed: false });
  // An order poll replaces the item array even when the immutable line IDs are unchanged.
  const lines = order.items.map(item => item.lineId).join(',');
  const load = useCallback(async () => {
    const detail = await client.caseDetails(caseId, viewer);
    const lineIds = new Set(lines.split(','));
    if (detail.orderId !== order.id || detail.currency !== order.currency || detail.version < read.minVersion ||
      detail.lineIds.some(id => !lineIds.has(id))) throw new ApiError(0, 'response_identity_mismatch');
    return detail;
  }, [client, caseId, viewer, read, order.id, order.currency, lines]);
  const { data: detail, error } = useSandboxResource(load, null);
  const refresh = () => setRead({ minVersion: detail?.version ?? read.minVersion, changed: false });
  return <>
    {read.changed && <LocalizedText accessibilityRole="alert" style={styles.warning}>
      {text('This case changed or access expired. Check the latest record before continuing.',
        'تغيّرت الحالة أو انتهت الصلاحية. راجع أحدث سجل قبل المتابعة.')}
    </LocalizedText>}
    {!detail ? <LoadState error={error} retry={refresh} /> : <>
      <View accessibilityLiveRegion="polite" style={styles.group}>
        <Heading>{labels.issue[detail.issue]}</Heading>
        <LocalizedText style={styles.bold}>{labels.status[detail.status]}</LocalizedText>
        {detail.reviewMode && <LocalizedText style={styles.bold}>{labels.review[detail.reviewMode]}</LocalizedText>}
        <LocalizedText style={screenStyles.body}>
          {order.items.filter(item => detail.lineIds.includes(item.lineId)).map(item => item.title).join(' · ')}
        </LocalizedText>
        <LocalizedText style={styles.note}>{text('Policy', 'السياسة')} · {isolate(detail.policyVersion)}</LocalizedText>
        <LocalizedText selectable style={styles.note}>{text('Case reference', 'مرجع الحالة')} · {isolate(caseId)}</LocalizedText>
      </View>
      <Decision detail={detail} />
      <View style={styles.group}>
        {detail.handoffAt && <LocalizedText>{text('Handoff', 'الاستلام')} · {when(detail.handoffAt)}</LocalizedText>}
        {(['intake', 'maker', 'support', 'objection', 'appeal'] as const).map(key => {
          const deadline = detail.deadlines[key];
          if (!deadline) return null;
          const overdue = key !== 'intake' && detail.overdue.includes(key);
          return <LocalizedText key={key} style={overdue ? styles.warning : screenStyles.body}>
            {labels.deadline[key]} · {when(deadline)}{overdue ? text(' · Overdue', ' · متأخر') : ''}
          </LocalizedText>;
        })}
        {detail.late && <LocalizedText style={styles.warning}>
          {text('Late report. The case still receives review.', 'بلاغ متأخر. تبقى الحالة خاضعة للمراجعة.')}
        </LocalizedText>}
        <LocalizedText style={styles.note}>{text('A missed deadline alone does not establish fault.',
          'لا يثبت فوات المهلة وحده المسؤولية.')}</LocalizedText>
      </View>
      <CaseActions detail={detail} viewer={viewer}
        saved={result => { setRead({ minVersion: result.version, changed: false }); onRefreshOrder(); }}
        conflict={() => setRead({ minVersion: detail.version, changed: true })} />
      <Action label={copy('refresh')} onPress={refresh} />
      <CaseHistory detail={detail} viewer={viewer} />
    </>}
  </>;
}
