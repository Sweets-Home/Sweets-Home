import { SuspensionStatement, type SuspensionNotice, type SuspensionReceipt } from '@sah/contracts';
import { isolate } from '@sah/i18n';
import { useCallback, useState } from 'react';
import { View } from 'react-native';
import { useApi } from '../api';
import { Action } from '../components/CheckoutReview';
import { useCopy } from '../copy';
import { useSandboxResource } from '../hooks';
import { LocalizedText } from '../locale';
import { screenStyles } from '../screens/styles';
import { useCaseLabels } from './labels';
import { Field, Heading, LoadState, Send, styles, useCommand, useSupportText } from './shared';

function Reply({ notice, refresh, declined }: { notice: SuspensionNotice; refresh: () => void; declined: () => void }) {
  const { client } = useApi();
  const { text } = useSupportText();
  const [statement, setStatement] = useState('');
  const { submit, state, locked } = useCommand<SuspensionReceipt>(refresh, declined);
  const appeal = notice.status === 'suspended' && !!notice.appealBy && !notice.appeal;
  const reply = notice.status === 'pending' && notice.phase === 'initial' && !notice.response;
  if (!reply && !appeal) return null;
  const body = SuspensionStatement.safeParse({ statement });
  return <>
    <Field label={appeal ? text('Your appeal', 'استئنافك') : text('Your response', 'ردّك')}
      value={statement} onChange={setStatement} disabled={locked} maxLength={500} />
    <LocalizedText style={styles.note}>
      {text('Use 3–500 characters. The server checks the deadline when you send.',
        'استخدم من ٣ إلى ٥٠٠ حرف. يتحقق الخادم من المهلة عند الإرسال.')}
    </LocalizedText>
    <Send label={appeal ? text('Send appeal', 'إرسال الاستئناف') : text('Send response', 'إرسال الرد')}
      state={state} valid={body.success} submit={() => {
        if (body.success) void submit(call => appeal
          ? client.appealSuspension(notice.requestId, body.data, call)
          : client.respondToSuspension(notice.requestId, body.data, call));
      }} />
  </>;
}

function Notice({ id }: { id: string }) {
  const { client } = useApi();
  const copy = useCopy();
  const labels = useCaseLabels();
  const { text, when } = useSupportText();
  const [revision, setRevision] = useState(0);
  const [refused, setRefused] = useState(false);
  const load = useCallback(() => client.suspension(id), [client, id, revision]);
  const { data: notice, error } = useSandboxResource(load, null);
  const refresh = () => { setRefused(false); setRevision(n => n + 1); };
  const declined = () => { setRefused(true); setRevision(n => n + 1); };
  if (!notice) return <LoadState error={error} retry={refresh} />;
  const statuses = {
    pending: text('Review pending', 'بانتظار المراجعة'), suspended: text('Suspension active', 'الإيقاف سارٍ'),
    rejected: text('Suspension rejected', 'رُفض الإيقاف'), lifted: text('Suspension lifted', 'رُفع الإيقاف'),
    upheld: text('Suspension upheld', 'تأيّد الإيقاف'),
  };
  return <>
    <View style={styles.inset} accessibilityLiveRegion="polite">
      <LocalizedText style={styles.bold}>{statuses[notice.status]}</LocalizedText>
      <LocalizedText selectable style={styles.note}>{isolate(id)}</LocalizedText>
      <LocalizedText style={screenStyles.body}>{notice.reason}</LocalizedText>
      {notice.phase === 'joint_reconsideration' && <LocalizedText style={styles.bold}>{labels.review[notice.phase]}</LocalizedText>}
      {notice.disagreement && <LocalizedText>{text('Reviewers disagree. The current setting stays in place.',
        'اختلف المراجعون. يبقى الوضع الحالي كما هو.')}</LocalizedText>}
    </View>
    <LocalizedText style={styles.note}>
      {notice.effect === 'new_orders_restricted'
        ? text('New orders are restricted. Open orders, refunds and payables continue.', 'الطلبات الجديدة مقيّدة. تستمر الطلبات المفتوحة والاستردادات والمستحقات.')
        : text('This notice does not restrict new orders.', 'لا يقيّد هذا الإشعار الطلبات الجديدة.')}
    </LocalizedText>
    <LocalizedText>{text('Response deadline', 'آخر موعد للرد')} · {when(notice.responseDueAt)}</LocalizedText>
    {notice.response && <LocalizedText>{text('Your response', 'ردّك')} · {notice.response}</LocalizedText>}
    {notice.appealBy && <LocalizedText>{text('Appeal deadline', 'آخر موعد للاستئناف')} · {when(notice.appealBy)}</LocalizedText>}
    {notice.appeal && <LocalizedText>{text('Your appeal', 'استئنافك')} · {notice.appeal}</LocalizedText>}
    {refused && <LocalizedText accessibilityRole="alert" style={styles.warning}>
      {text('Your submission was not recorded. Check the deadline and your access.',
        'لم يتم تسجيل طلبك. تحقّق من المهلة وصلاحية الوصول.')}
    </LocalizedText>}
    <Reply notice={notice} refresh={refresh} declined={declined} />
    <Action label={copy('refresh')} onPress={refresh} />
  </>;
}

/** The maker API exposes a request by its in-account notice reference, without a list endpoint. */
export function SuspensionNotices() {
  const { scope } = useApi();
  const [view, setView] = useState({ scope, revision: 0 });
  if (scope !== view.scope) setView({ scope, revision: view.revision + 1 });
  return <Lookup key={view.revision} />;
}

function Lookup() {
  const copy = useCopy();
  const { text } = useSupportText();
  const [open, setOpen] = useState(false);
  const [reference, setReference] = useState('');
  const [id, setId] = useState('');
  const title = text('Suspension notices', 'إشعارات الإيقاف');
  if (!open) return <Action label={title} onPress={() => setOpen(true)} />;
  return <View style={styles.card}>
    <Heading>{title}</Heading>
    {id ? <Notice id={id} /> : <>
      <LocalizedText style={styles.note}>{text('Enter the reference from your notice.', 'أدخل المرجع الوارد في الإشعار.')}</LocalizedText>
      <Field single label={text('Notice reference', 'مرجع الإشعار')} value={reference} onChange={setReference} maxLength={64} />
      <Action primary label={text('View notice', 'عرض الإشعار')} busy={!reference.trim()} onPress={() => setId(reference.trim().toLowerCase())} />
    </>}
    <Action label={copy('close')} onPress={() => { setOpen(false); setReference(''); setId(''); }} />
  </View>;
}
