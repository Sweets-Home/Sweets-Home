import type { CheckoutResult, IntentList, Order } from '@sah/contracts';
import { formatInstant, isolate } from '@sah/i18n';
import { useRouter } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';
import { PILOT_MARKET_ID, useApi } from '../api';
import { useBasket } from '../basket';
import { Action } from '../components/CheckoutReview';
import { ErrorBanner } from '../components/ErrorBanner';
import { ResultRows } from '../components/ResultRows';
import { useCopy } from '../copy';
import { LocalizedText, useLocale } from '../locale';
import { resultPath } from './BasketScreen';
import { screenStyles } from './styles';

type History = { intents: CheckoutResult[]; nextCursor: string | null; orders: Order[] };

/**
 * Every checkout on the account, newest first, including ones started on another device or before a
 * reinstall (A01). Each shows every maker's outcome; older pages load on request.
 */
export function MyOrders() {
  const { client, market } = useApi();
  const { cart } = useBasket();
  const { t, locale } = useLocale();
  const copy = useCopy();
  const router = useRouter();
  const marketId = market?.id ?? PILOT_MARKET_ID;
  const [data, setData] = useState<History | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const load = useCallback(async () => {
    setBusy(true);
    try {
      const [page, orders]: [IntentList, { orders: Order[] }] = await Promise.all([client.intents(), client.orders()]);
      if (mounted.current) { setData({ intents: page.intents, nextCursor: page.nextCursor, orders: orders.orders }); setError(null); }
    } catch (problem) {
      if (mounted.current) setError(problem);
    } finally {
      if (mounted.current) setBusy(false);
    }
  }, [client]);

  useEffect(() => { void load(); }, [load]);

  async function more() {
    if (!data?.nextCursor || busy) return;
    setBusy(true);
    try {
      const page = await client.intents(data.nextCursor);
      if (mounted.current) setData({ ...data, intents: [...data.intents, ...page.intents], nextCursor: page.nextCursor });
    } catch (problem) {
      if (mounted.current) setError(problem);
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  const purchases = [...new Map((data?.intents ?? []).filter((receipt) => receipt.marketId === marketId)
    .map((receipt) => [receipt.clientIntentId, receipt])).values()];
  const makerNames: Record<string, string> = Object.fromEntries([
    ...(cart?.lines ?? []).map((line) => [line.makerId, line.makerName]),
    ...(data?.orders ?? []).map((order) => [order.maker.id, order.maker.publicName]),
  ]);

  return (
    <ScrollView style={screenStyles.canvas} contentContainerStyle={screenStyles.page}>
      <LocalizedText accessibilityRole="header" style={screenStyles.heading}>{t('nav.orders')}</LocalizedText>
      <ErrorBanner error={error} />
      {!data && busy && <LocalizedText style={screenStyles.body}>{copy('loading')}</LocalizedText>}
      {data && !purchases.length && !data.nextCursor && <LocalizedText style={screenStyles.body}>{copy('noOrders')}</LocalizedText>}
      {(purchases.length > 0 || data?.nextCursor) && (
        <LocalizedText accessibilityRole="header" style={styles.section}>{t('orders.checkouts')}</LocalizedText>
      )}
      {purchases.map((receipt) => (
        <View key={receipt.clientIntentId} style={styles.purchase}>
          <LocalizedText style={styles.time}>
            {isolate(formatInstant(locale, receipt.createdAt, market?.timezone ?? 'America/New_York'))}
          </LocalizedText>
          {receipt.status === 'processing' && <LocalizedText style={screenStyles.body}>{t('orders.checkout_processing')}</LocalizedText>}
          <ResultRows result={receipt} makerNames={makerNames} onOpenOrder={(id) => router.push(`/orders/${id}`)} />
          <Action label={`${t('orders.view_checkout')} · ${copy('order')} ${isolate(receipt.clientIntentId.slice(0, 8))}`} onPress={() => router.push(resultPath(receipt.clientIntentId))} />
        </View>
      ))}
      {data?.nextCursor && <Action label={t('orders.load_more')} busy={busy} onPress={() => void more()} />}
      <Action label={copy('refresh')} busy={busy} onPress={() => void load()} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  section: { color: '#19352B', fontSize: 20, fontWeight: '700' },
  purchase: { gap: 8, paddingBottom: 12, borderBottomWidth: 1, borderBottomColor: '#C9D3CC' },
  time: { color: '#4B5D53', fontSize: 14 },
});
