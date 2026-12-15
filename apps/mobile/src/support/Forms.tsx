import { CaseAction, CaseIntake, type CaseReceipt, type Order } from '@sah/contracts';
import { useState } from 'react';
import { View } from 'react-native';
import { useApi } from '../api';
import { Action } from '../components/CheckoutReview';
import { LocalizedText } from '../locale';
import { useCaseLabels } from './labels';
import { Choice, Field, Heading, Send, styles, useCommand, useSupportText } from './shared';

type Evidence = NonNullable<CaseIntake['evidence']>[number];
type SubmitProps = { saved: (receipt: CaseReceipt) => void; conflict: () => void };
type StatementProps = SubmitProps & (
  | { order: Order; safetyOnly: boolean }
  | { caseId: string; version: number }
);

function EvidenceFields({ entries, set, locked }: {
  entries: Evidence[]; set: (next: Evidence[]) => void; locked: boolean;
}) {
  const { text } = useSupportText();
  const labels = useCaseLabels();
  return <View style={styles.group}>
    <LocalizedText style={styles.bold}>{text('Evidence · optional', 'الأدلة · اختياري')}</LocalizedText>
    <LocalizedText style={styles.note}>
      {text('Use existing references only. Enter letters A–Z, numbers, _ or -. No links or file uploads.',
        'استخدم مراجع موجودة فقط. أدخل أحرفًا إنجليزية أو أرقامًا أو _ أو -. لا روابط أو تحميل ملفات.')}
    </LocalizedText>
    {entries.map((entry, index) => {
      const edit = (patch: Partial<Evidence>) => set(entries.map((item, i) => index === i ? { ...item, ...patch } : item));
      const suffix = entries.length > 1 ? ' ' + (index + 1) : '';
      return <View key={index} style={styles.item}>
        <View accessibilityRole="radiogroup" style={styles.group}>
          {(Object.keys(labels.evidence) as Evidence['kind'][]).map(kind =>
            <Choice key={kind} checked={kind === entry.kind} label={labels.evidence[kind] + suffix}
              disabled={locked} toggle={() => edit({ kind })} />)}
        </View>
        <Field single label={text('Evidence reference', 'مرجع الدليل') + suffix} value={entry.reference}
          maxLength={128} disabled={locked} onChange={reference => edit({ reference })} />
        <Action label={text('Remove evidence', 'حذف الدليل') + suffix} busy={locked}
          onPress={() => set(entries.filter((_, i) => i !== index))} />
      </View>;
    })}
    {entries.length < 12 && <Action label={text('Add evidence', 'إضافة دليل')} busy={locked}
      onPress={() => set([...entries, { kind: 'photo', reference: '' }])} />}
  </View>;
}

export function StatementForm(props: StatementProps) {
  const { client } = useApi();
  const { text } = useSupportText();
  const labels = useCaseLabels();
  const intake = 'order' in props;
  const [issue, setIssue] = useState<CaseIntake['issue'] | null>(intake && props.safetyOnly ? 'safety' : null);
  const [lineIds, setLines] = useState<string[]>([]);
  const [statement, setStatement] = useState('');
  const [evidence, setEvidence] = useState<Evidence[]>([]);
  const [timeSensitive, setUrgent] = useState(false);
  const { submit, locked, state } = useCommand(props.saved, props.conflict);
  const body = intake
    ? CaseIntake.safeParse({ issue, statement, evidence, lineIds, timeSensitive })
    : CaseAction.safeParse({ type: 'statement', statement, evidence, expectedVersion: props.version });

  return <View style={styles.group}>
    {intake && <>
      <Heading>{text('What happened?', 'ماذا حدث؟')}</Heading>
      <View accessibilityRole="radiogroup" style={styles.group}>
        {(Object.keys(labels.issue) as CaseIntake['issue'][]).filter(key => !props.safetyOnly || key === 'safety').map(key =>
          <Choice key={key} label={labels.issue[key]} checked={issue === key} disabled={locked} toggle={() => setIssue(key)} />)}
      </View>
      <LocalizedText style={styles.note}>{text(
        'Report missing items within 2 hours of handoff, opening issues within 12 hours and safety concerns within 72 hours. Late reports are reviewed. Safety concerns are always escalated.',
        'أبلغ عن النقص خلال ساعتين من الاستلام، ومشكلات فتح العبوة خلال ١٢ ساعة، ومخاوف السلامة خلال ٧٢ ساعة. تُراجع البلاغات المتأخرة وتُحال بلاغات السلامة دائمًا إلى الفريق المختص.')}</LocalizedText>
      <LocalizedText style={styles.bold}>{text('Select all affected items', 'اختر كل الأصناف المتأثرة')}</LocalizedText>
      {props.order.items.map(item => <Choice key={item.lineId} multiple label={item.title + ' × ' + item.quantity}
        checked={lineIds.includes(item.lineId)} disabled={locked}
        toggle={() => setLines(ids => ids.includes(item.lineId) ? ids.filter(id => id !== item.lineId) : [...ids, item.lineId])} />)}
      <Choice multiple label={text('Time-sensitive issue', 'مشكلة عاجلة')} checked={timeSensitive}
        disabled={locked} toggle={() => setUrgent(!timeSensitive)} />
    </>}
    <Field label={text('Your statement', 'إفادتك')} value={statement} disabled={locked} onChange={setStatement} />
    <LocalizedText style={styles.note}>{text('Enter 3–2,000 characters. Use synthetic details only.', 'أدخل من ٣ إلى ٢٠٠٠ حرف. استخدم بيانات تجريبية فقط.')}</LocalizedText>
    <EvidenceFields entries={evidence} set={setEvidence} locked={locked} />
    <Send valid={body.success} state={state} label={intake ? text('Send report', 'إرسال البلاغ') : text('Send statement', 'إرسال الإفادة')}
      submit={() => {
        if (!body.success) return;
        const command = body.data;
        if (intake && 'issue' in command) void submit(call => client.openCase(props.order.id, command, call));
        else if (!intake && 'type' in command) void submit(call => client.caseAction(props.caseId, command, call));
      }} />
  </View>;
}

export type DecisionAction = 'object' | 'appeal' | 'accept';

export function DecisionForm({ action, caseId, version, saved, conflict }: SubmitProps & {
  action: DecisionAction; caseId: string; version: number;
}) {
  const { client } = useApi();
  const { text } = useSupportText();
  const [reason, setReason] = useState('');
  const { state, locked, submit } = useCommand(saved, conflict);
  const body = CaseAction.safeParse({ type: action, expectedVersion: version, ...(action !== 'accept' && { reason }) });
  const labels = {
    accept: text('Confirm acceptance', 'تأكيد القبول'),
    object: text('Send objection', 'إرسال الاعتراض'),
    appeal: text('Send appeal', 'إرسال الاستئناف'),
  };
  return <View style={styles.group}>
    {action === 'accept' ? <LocalizedText style={styles.warning}>
      {text('Accepting ends your objection window and releases this deduction for processing.',
        'ينهي القبول مهلة الاعتراض ويحيل الخصم للتنفيذ.')}
    </LocalizedText> : <>
      <Field label={text('Reason', 'السبب')} disabled={locked} value={reason} onChange={setReason} />
      <LocalizedText style={styles.note}>{text('Explain in 3–2,000 characters.', 'اشرح السبب في ٣ إلى ٢٠٠٠ حرف.')}</LocalizedText>
    </>}
    <Send state={state} label={labels[action]} valid={body.success}
      submit={() => { if (body.success) void submit(call => client.caseAction(caseId, body.data, call)); }} />
  </View>;
}
