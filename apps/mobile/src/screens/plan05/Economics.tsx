import { ApiError, type MakerEconomics } from '@sah/contracts';
import { isolate } from '@sah/i18n';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';
import { useApi } from '../../api';
import { Action, useMoneyText } from '../../components/CheckoutReview';
import { useShopCopy } from '../../copy';
import { useSandboxResource } from '../../hooks';
import { LocalizedText as Text } from '../../locale';
import { screenStyles as page } from '../styles';
import { ShareStore } from './Share';
import { Retry, Trust } from './Trust';

const shift = (day: string, delta: number) => new Date(Date.parse(day) + delta * 86_400_000).toISOString().slice(0, 10);
function monday(zone: string) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, day: '2-digit', month: '2-digit', year: 'numeric' })
    .formatToParts(new Date());
  const part = (name: string) => parts.find(p => p.type === name)!.value;
  const day = [part('year'), part('month'), part('day')].join('-');
  return shift(day, -((new Date(day).getUTCDay() + 6) % 7));
}
const span = (week: string) => isolate(week + ' – ' + shift(week, 6));
const rate = (bps: number) => isolate((bps / 100) + '%');
type Sale = MakerEconomics['orders'][number];
type Line = Sale['corrections'][number];
const states: Record<Line['state'], [string, string]> = {
  planned: ['Pending adjustment', 'تسوية قيد الانتظار'],
  paid: ['Provider paid', 'دفع مزوّد الخدمة'],
  zero: ['No change', 'لا تغيير'],
  allocated: ['Assigned to payout', 'أُدرجت في دفعة'],
  finance_review: ['Pending Finance review', 'بانتظار المراجعة المالية'],
  disputed: ['Under review', 'قيد المراجعة'],
  awaiting_next_payout: ['Next payout', 'الدفعة القادمة'],
};

function SaleRow({ sale, week }: { sale: Sale; week: MakerEconomics }) {
  const { label, text } = useShopCopy();
  const money = useMoneyText();
  const amount = (minor: number | null) => minor === null ? label('notReady') : money(minor, sale.currency);
  const latest = sale.corrections.at(-1);
  const best = sale.source === 'acquired' ? sale.originalBps : latest?.targetBps;
  const source = sale.source === 'acquired' ? text('Acquired customer', 'عميل من رابط المتجر')
    : sale.source === 'marketplace' ? text('Marketplace', 'السوق') : label('notReady');
  const plan = (v: Sale['confirmationPlan']) => v === 'premium' ? text('Premium', 'المميزة') : v === 'basic' ? text('Basic', 'الأساسية') : label('notReady');
  return <View style={styles.card}>
    <Text style={styles.title}>{source} · {plan(sale.confirmationPlan)}</Text>
    <Text selectable style={styles.reference}>{isolate(sale.orderId)}</Text>
    <Text style={page.body}>{text('Original sale', 'البيع الأصلي')} · {amount(sale.basisMinor)}</Text>
    <Text style={page.body}>{text('Original commission', 'العمولة الأصلية')} · {sale.originalBps == null ? label('notReady') : rate(sale.originalBps)} · {amount(sale.originalCommissionMinor)}</Text>
    <Text style={page.body}>{text('Retained products', 'المنتجات المحتفظ بها')} · {amount(sale.retainedBasisMinor)}</Text>
    {sale.source === 'acquired' && <Text style={page.body}>{text('Counts toward progress when eligible. The referral rate stays separate.',
      'يُحتسب في التقدم عند التأهل، وتبقى عمولة الإحالة مستقلة.')}</Text>}
    <Text style={page.body}>{text('Best applicable rate', 'أفضل نسبة منطبقة')} · {best == null ? label('notReady') : rate(best)}</Text>
    <Text style={page.body}>{text('Planned commission', 'العمولة المرتقبة')} · {amount(sale.plannedCommissionMinor)}</Text>
    <Text style={styles.title}>{text('Posted commission', 'العمولة المسجّلة')} · {amount(sale.correctedCommissionMinor)}</Text>
    {sale.requiresReview && <Text style={styles.warning}>{text('This sale needs a check.', 'تحتاج هذه العملية إلى مراجعة.')}</Text>}
    {sale.corrections.map(line => {
      const policy = week.policies.find(p => p.policyId === line.policyId);
      const trigger = line.qualifyingWeekId === week.weekId ? week.week : line.plan === 'basic' ? shift(week.week, -7) : null;
      const pending = ['planned', 'finance_review', 'disputed'].includes(line.state);
      return <View style={styles.change} key={line.lineId}>
        <Text style={styles.title}>{label('adjustment')} · {isolate('#' + line.version)}</Text>
        <Text style={line.makerDeltaMinor < 0 || pending ? styles.warning : page.body}>
          {text(...states[line.state])} · {isolate((line.makerDeltaMinor > 0 ? '+' : '') + amount(line.makerDeltaMinor))}
        </Text>
        <Text style={page.body}>{line.plan ? plan(line.plan) + ' · ' + text('Volume benefit', 'ميزة حجم الطلبات')
          : text('Benefit reassessed', 'أُعيد تقييم الميزة')} · {rate(line.targetBps)}</Text>
        <Text style={page.body}>{text('Qualifying week', 'أسبوع التأهل')} · {trigger ? span(trigger) : isolate(line.qualifyingWeekId)}</Text>
        {line.policyId && <Text style={page.body}>{text('Policy', 'السياسة')} · {isolate(policy ? 'v' + policy.version : line.policyId)}</Text>}
        {line.runAt && <Text style={page.body}>{text('Scheduled run', 'موعد تنفيذ الدفعة')} · {isolate(line.runAt.slice(0, 10))} UTC</Text>}
      </View>;
    })}
  </View>;
}

export function Economics({ makerId, initialWeek }: { makerId: string; initialWeek?: string }) {
  const { client, market, isScopeCurrent, session, scope } = useApi();
  const { label, text } = useShopCopy();
  const current = monday(market?.timezone ?? 'America/New_York');
  const [week, selectWeek] = useState(initialWeek ?? current);
  const [cursor, setCursor] = useState<string>();
  const [history, setHistory] = useState<string[]>([]);
  const [tick, reload] = useState(0);
  const [result, setResult] = useState<{ scope: symbol; data?: MakerEconomics; issue?: string }>();
  useEffect(() => {
    if (!market || !session) return;
    let live = true;
    setResult(undefined);
    client.getMakerEconomics(week, { makerId, marketId: market.id, currency: market.currency, limit: 10, cursor }).then(
      data => { if (live && isScopeCurrent()) setResult({ scope, data }); },
      error => { if (live && isScopeCurrent()) setResult({ scope, issue: error instanceof ApiError ? error.code : 'offline' }); },
    );
    return () => { live = false; };
  }, [scope, client, market?.id, market?.currency, session, isScopeCurrent, makerId, week, cursor, tick]);
  const { data, issue } = result?.scope === scope ? result : {};
  function jump(n: number) {
    setResult(undefined);
    setHistory([]); setCursor(undefined);
    selectWeek(shift(week, n));
    reload(value => value + 1);
  }
  if (!session) return null;
  return <View style={{ gap: 12 }}>
    <Text accessibilityRole="header" style={page.heading}>{label('weekly')}</Text>
    <Text style={styles.title}>{span(week)}</Text>
    <View style={styles.navigation}>
      <Action label={text('Previous week', 'الأسبوع السابق')} onPress={() => jump(-7)} />
      {week < current && <Action label={text('Next week', 'الأسبوع التالي')} onPress={() => jump(7)} />}
      <Action label={text('Refresh', 'تحديث')} onPress={() => jump(0)} />
    </View>
    {issue ? ['week_not_closed', 'week_evidence_pending', 'week_not_found', 'economics_cursor_not_found'].includes(issue)
      ? <Text accessibilityRole="alert">{text('This week is unavailable. Refresh to check again.', 'هذا الأسبوع غير متاح. حدّث الصفحة للمحاولة مجددًا.')}</Text>
      : <Retry onPress={() => jump(0)} /> : !data ? <Text>{text('Loading…', 'جارٍ التحميل…')}</Text> : <>
      <View style={styles.summary}>
        <Text style={styles.title}>{data.state === 'provisional' ? text('Provisional progress', 'تقدّم أولي') : text('Closed week', 'أسبوع مغلق')}</Text>
        <Text style={styles.count}>{isolate(String(data.qualified))} {text('qualifying orders', 'طلبات مؤهلة')}</Text>
        <Text style={page.body}>{text('Marketplace', 'السوق')} {isolate(String(data.marketplace))} · {text('Acquired', 'إحالة')} {isolate(String(data.acquired))}</Text>
        <Text style={styles.title}>{data.highestTierReached ? text('Highest tier reached', 'وصلت إلى أعلى مستوى')
          : text('Orders to next tier', 'الطلبات المتبقية للمستوى التالي') + ' · ' + isolate(String(data.unitsToNextTier))}</Text>
        <Text style={page.body}>{text('Benefit plan', 'خطة الميزة')} · {data.plan === 'basic' ? text('Basic', 'الأساسية')
          : data.plan === 'premium' ? text('Premium', 'المميزة') : label('notReady')}</Text>
        <Text style={page.body}>{text('Marketplace benefit', 'ميزة السوق')} · {data.earnedBps == null ? label('notReady') : rate(data.earnedBps)}</Text>
        <Text style={page.body}>{text('Applies during', 'فترة التطبيق')} · {data.benefitWeek ? span(data.benefitWeek) : label('notReady')}</Text>
        <Text style={page.body}>{text('As of', 'حتى')} {isolate(data.asOf.slice(0, 16).replace('T', ' ') + ' UTC')}</Text>
        {data.policies.map(p => <Text key={p.policyId} style={page.body}>
          {isolate('v' + p.version)} · {text('Thresholds', 'حدود التأهل')} {isolate(p.thresholds.join(' / '))}
        </Text>)}
        <Text style={page.body}>{text('Basic earns next week. Premium applies to this week. Only one eligible rate applies.',
          'ميزة الخطة الأساسية للأسبوع التالي والمميزة للأسبوع الحالي. تُطبَّق نسبة واحدة فقط.')}</Text>
      </View>
      {!!data.orders.length && <Text accessibilityRole="header" style={page.heading}>{label('commission')}</Text>}
      {!data.orders.length && <Text style={page.body}>{text('No completed sales here yet.', 'لا توجد عمليات بيع مكتملة هنا بعد.')}</Text>}
      {data.orders.map(s => <SaleRow key={s.orderId} sale={s} week={data} />)}
      {!!history.length && <Action label={label('back')} onPress={() => { setCursor(history.at(-1) || undefined); setHistory(history.slice(0, -1)); }} />}
      {!!data.nextCursor && <Action label={label('more')} onPress={() => { setHistory([...history, cursor ?? '']); setCursor(data.nextCursor!); }} />}
    </>}
  </View>;
}

export function MakerDesk({ children }: { children: ReactNode }) {
  const { scope, session, market, client } = useApi();
  const { label } = useShopCopy();
  const [opened, select] = useState<symbol>();
  const load = useCallback(async () => {
    if (!session || !market) return null;
    const owner = await client.ownedMaker();
    return owner.personId === session.personId && owner.marketId === market.id ? owner.id : null;
  }, [scope, session, market?.id, client]);
  const owner = useSandboxResource(load, null);
  if (opened !== scope || !owner.data || !session || owner.error) return <View style={styles.shell}>
    {!!owner.data && !owner.error && <Action label={label('weekly') + ' · ' + label('share')} onPress={() => select(scope)} />}
    {children}
  </View>;
  return <ScrollView style={page.canvas} contentContainerStyle={page.page}>
    <Action label={label('back')} onPress={() => select(undefined)} />
    <Economics makerId={owner.data} />
    <Trust />
    <ShareStore makerId={owner.data} />
  </ScrollView>;
}

const styles = StyleSheet.create({
  shell: { flex: 1, backgroundColor: '#FAF8F2' },
  card: { padding: 16, backgroundColor: '#FFFFFF', gap: 9, borderRadius: 16, borderColor: '#D8DED6', borderWidth: 1 },
  summary: { padding: 16, backgroundColor: '#E6F2EA', gap: 10, borderRadius: 16 },
  title: { fontSize: 18, color: '#19352B', fontWeight: '700' },
  count: { fontSize: 24, color: '#15543C', fontWeight: '700' },
  reference: { fontSize: 14, color: '#436454' },
  warning: { fontSize: 16, fontWeight: '600', color: '#853E17' },
  change: { borderTopWidth: 1, borderColor: '#D8DED6', paddingTop: 10, gap: 6 },
  navigation: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
});
