import { deliveryText } from '../delivery-copy';
import { presentOrder, type Order } from '@sah/contracts';
import { useRouter } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ScrollView, StyleSheet, TextInput, View } from 'react-native';
import { useApi } from '../api';
import { Action, useMoneyText } from '../components/CheckoutReview';
import { Countdown } from '../components/Countdown';
import { ErrorBanner } from '../components/ErrorBanner';
import { useCopy } from '../copy';
import { usePolling } from '../hooks';
import { LocalizedText, useLocale } from '../locale';
import { screenStyles } from './styles';

const POLL_MS = 5000;

/** The maker's requests, with the reply deadline. Accept and decline always send the version shown. */
export function MakerQueue() {
  const { client, market } = useApi();
  const { t, locale } = useLocale();
  const copy = useCopy();
  const money = useMoneyText();
  const router = useRouter();
  const [state, setState] = useState<{ orders: Order[]; fetchedAtMs: number } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [declining, setDeclining] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const load = useCallback(async () => {
    try {
      const { orders } = await client.makerQueue();
      if (mounted.current) setState({ orders, fetchedAtMs: Date.now() });
    } catch (problem) {
      if (mounted.current) setError(problem);
    }
  }, [client]);
  useEffect(() => { void load(); }, [load]);
  usePolling(load, POLL_MS);

  async function run(task: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await task();
      if (mounted.current) setDeclining(null);
    } catch (problem) {
      if (mounted.current) setError(problem);
    } finally {
      await load();
      if (mounted.current) setBusy(false);
    }
  }

  return (
    <ScrollView style={screenStyles.canvas} contentContainerStyle={screenStyles.page}>
      <LocalizedText accessibilityRole="header" style={screenStyles.heading}>{t('nav.queue')}</LocalizedText>
      <ErrorBanner error={error} />
      {state && !state.orders.length && <LocalizedText style={screenStyles.body}>{copy('queueEmpty')}</LocalizedText>}
      {state?.orders.map((order) => {
        const view = presentOrder(order, 'maker');
        const titles = order.items.map((item) => `${item.quantity} × ${item.title}`).join(', ');
        return (
          <View key={order.id} style={[styles.card, styles[view.tone]]}>
            <LocalizedText accessibilityRole="header" style={styles.title}>{deliveryText(order.method === 'delivery', view.titleKey, locale, t(view.titleKey))}</LocalizedText>
            <LocalizedText style={screenStyles.body}>{titles}</LocalizedText>
            <View style={styles.row}>
              <LocalizedText style={screenStyles.body}>{t('checkout.total')}</LocalizedText>
              <LocalizedText style={styles.strong}>{money(order.totals.totalMinor, order.currency)}</LocalizedText>
            </View>
            {view.countdown && market && (
              <Countdown untilIso={view.countdown.untilIso} labelKey={view.countdown.labelKey} serverNowIso={order.serverNow} fetchedAtMs={state.fetchedAtMs} timeZone={market.timezone} />
            )}
            {view.actions.includes('accept') && (
              <Action label={t('action.accept')} busy={busy} primary onPress={() => void run(() => client.accept(order.id, order.version))} />
            )}
            {view.actions.includes('decline') && declining !== order.id && (
              <Action label={t('action.decline')} busy={busy} onPress={() => { setDeclining(order.id); setReason(''); }} />
            )}
            {declining === order.id && (
              <View style={styles.decline}>
                <TextInput accessibilityLabel={copy('reason')} placeholder={copy('reason')} value={reason} onChangeText={setReason} maxLength={300} style={styles.input} />
                <Action label={copy('declineConfirm')} busy={busy || !reason.trim()} primary onPress={() => void run(() => client.decline(order.id, order.version, reason.trim()))} />
                <Action label={copy('close')} busy={busy} onPress={() => setDeclining(null)} />
              </View>
            )}
            <Action label={`${copy('open')} ${titles.replace(/^\d+ × /, '')}`} onPress={() => router.push({ pathname: '/maker/orders/[id]', params: { id: order.id } })} />
          </View>
        );
      })}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  card: { padding: 14, borderRadius: 10, borderWidth: 2, gap: 8, backgroundColor: '#FFFFFF' },
  waiting: { borderColor: '#6B7280' }, action: { borderColor: '#B45309' }, success: { borderColor: '#15803D' }, problem: { borderColor: '#B91C1C' },
  title: { color: '#19352B', fontSize: 18, fontWeight: '700' },
  strong: { color: '#19352B', fontSize: 16, fontWeight: '700' },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8 },
  decline: { gap: 8 },
  input: { minHeight: 48, borderWidth: 1, borderColor: '#8A9A90', borderRadius: 8, paddingHorizontal: 12, fontSize: 16, backgroundColor: '#FFFFFF' },
});
