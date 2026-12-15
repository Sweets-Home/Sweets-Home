import { ApiError, type CaseReceipt, type Order } from '@sah/contracts';
import { isolate } from '@sah/i18n';
import { useCallback, useState } from 'react';
import { View } from 'react-native';
import { useApi } from '../api';
import { Action, useMoneyText } from '../components/CheckoutReview';
import { useCopy } from '../copy';
import { useSandboxResource } from '../hooks';
import { LocalizedText } from '../locale';
import { CaseRecord, type Viewer } from './CaseRecord';
import { StatementForm } from './Forms';
import { useCaseLabels } from './labels';
import { MissingItems } from './MissingItems';
import { Heading, LoadState, styles, useSupportText } from './shared';

type Page = 'closed' | 'list' | 'new' | 'missing' | Pick<CaseReceipt, 'caseId' | 'version'>;
type Props = { order: Order; viewer: Viewer; onRefreshOrder: () => void };

function CaseList({ order, go }: { order: Order; go: (page: Page) => void }) {
  const { client } = useApi();
  const { text, when } = useSupportText();
  const labels = useCaseLabels();
  const money = useMoneyText();
  const [revision, setRevision] = useState(0);
  const load = useCallback(() => client.orderCases(order.id), [client, order.id, revision]);
  const { data, error } = useSandboxResource(load, null);
  if (!data) return <LoadState error={error} retry={() => setRevision(revision + 1)} />;
  return <>
    {!data.cases.length && <LocalizedText style={styles.note}>
      {text('No cases for this order yet.', 'لا توجد حالات لهذا الطلب حتى الآن.')}
    </LocalizedText>}
    {data.cases.map(item => <View key={item.caseId} style={styles.item}>
      <LocalizedText style={styles.note}>{when(item.openedAt)} · {isolate(item.caseId.slice(-8))}</LocalizedText>
      {item.pendingMinor > 0 && <LocalizedText>{text('Pending', 'معلّق')} · {money(item.pendingMinor, order.currency)}</LocalizedText>}
      <Action label={labels.issue[item.issue] + ' · ' + labels.status[item.status]} onPress={() => go(item)} />
    </View>)}
  </>;
}

/** Path parameters indicate the requested view only. Check the signed-in maker before showing maker controls. */
export function OrderSupport({ order, viewer, onRefreshOrder }: Props) {
  const { client, session, market, mode } = useApi();
  const { text } = useSupportText();
  const copy = useCopy();
  const [page, go] = useState<Page>('closed');
  const [revision, setRevision] = useState(0);
  const [refused, setRefused] = useState(false);
  const makerView = viewer === 'maker';
  const open = page !== 'closed';
  const verify = useCallback(async () => {
    if (open && makerView) {
      const maker = await client.ownedMaker();
      if (maker.id !== order.maker.id || maker.personId !== session?.personId || maker.marketId !== market?.id) {
        throw new ApiError(403, 'forbidden');
      }
    }
    return true;
  }, [open, makerView, client, session?.personId, market?.id, order.maker.id, revision]);
  const { data: ready, error } = useSandboxResource(verify, null);
  if (mode !== 'real' || !session || !market) return null;
  const title = text('Order support', 'دعم الطلب');
  if (!open) return <Action label={title} onPress={() => go('list')} />;
  const safetyOnly = makerView || !order.completedAt;
  return <View style={styles.card}>
    <Heading>{title}</Heading>
    {!ready ? <LoadState error={error} retry={() => setRevision(revision + 1)} /> : <>
      {page === 'list' && <>
        {refused && <LocalizedText accessibilityRole="alert" style={styles.warning}>
          {text('Report not recorded. Check your access and order status.', 'لم يتم تسجيل البلاغ. تحقّق من صلاحية الوصول وحالة الطلب.')}
        </LocalizedText>}
        <CaseList order={order} go={go} />
        <Action primary label={text('Report an issue', 'الإبلاغ عن مشكلة')} onPress={() => { setRefused(false); go('new'); }} />
        {makerView && order.status === 'completed' && <Action label={text('Confirm missing items', 'تأكيد الأصناف المفقودة')} onPress={() => go('missing')} />}
      </>}
      {page === 'new' && <StatementForm order={order} safetyOnly={safetyOnly} saved={go} conflict={() => { setRefused(true); go('list'); }} />}
      {page === 'missing' && makerView && order.status === 'completed' &&
        <MissingItems order={order} onRefreshOrder={onRefreshOrder} />}
      {typeof page === 'object' && <CaseRecord viewer={viewer} order={order} caseId={page.caseId}
        minVersion={page.version} onRefreshOrder={onRefreshOrder} />}
    </>}
    <Action label={page === 'list' ? copy('close') : text('Back to cases', 'العودة إلى الحالات')}
      onPress={() => go(page === 'list' ? 'closed' : 'list')} />
  </View>;
}
