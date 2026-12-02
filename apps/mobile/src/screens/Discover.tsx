import type { Discovery } from '@sah/contracts';
import { useRouter } from 'expo-router';
import { useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, TextInput, View } from 'react-native';
import { PILOT_MARKET_ID, useApi } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { Money } from '../components/Money';
import { LocalizedText, useLocale } from '../locale';
import { screenStyles } from './styles';

/** Guests may browse; a paused market still shows listings but says ordering is paused. */
export function Discover() {
  const { client } = useApi();
  const { t, dir } = useLocale();
  const router = useRouter();
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<{ query: string; data: Discovery | null; error: unknown } | null>(null);

  useEffect(() => {
    let live = true;
    const text = query.trim();
    client.discovery(PILOT_MARKET_ID, text || undefined).then(
      (data) => { if (live) setResult({ query: text, data, error: null }); },
      (error: unknown) => { if (live) setResult({ query: text, data: null, error }); },
    );
    return () => { live = false; };
  }, [client, query]);

  const data = result?.data ?? null;
  return (
    <ScrollView style={screenStyles.canvas} contentContainerStyle={screenStyles.page}>
      <LocalizedText accessibilityRole="header" style={screenStyles.heading}>{t('discover.title')}</LocalizedText>
      <TextInput
        accessibilityLabel={t('discover.search')} placeholder={t('discover.search')} value={query} onChangeText={setQuery}
        style={[styles.input, { textAlign: dir === 'rtl' ? 'right' : 'left' }]}
      />
      <ErrorBanner error={result?.error} />
      {data && !data.market.checkoutEnabled && <LocalizedText accessibilityRole="alert" style={styles.paused}>{t('discover.paused')}</LocalizedText>}
      {data && data.listings.length === 0 && <LocalizedText style={screenStyles.body}>{t('discover.empty')}</LocalizedText>}
      {data?.listings.map((listing) => {
        const soldOut = listing.available <= 0;
        return (
          <Pressable
            key={listing.listingId} accessibilityRole="button"
            accessibilityLabel={`${listing.title}, ${listing.maker.publicName}${soldOut ? `, ${t('listing.sold_out')}` : ''}`}
            onPress={() => router.push(`/listing/${listing.listingId}`)} style={styles.card}
          >
            <LocalizedText style={styles.title}>{listing.title}</LocalizedText>
            <LocalizedText style={screenStyles.body}>{listing.maker.publicName} · {listing.maker.locality}</LocalizedText>
            <View style={styles.row}>
              <Money minor={listing.priceMinor} currency={listing.currency} style={styles.price} />
              <LocalizedText style={soldOut ? styles.soldOut : screenStyles.body}>
                {soldOut ? t('listing.sold_out') : t('listing.available', { count: listing.available })}
              </LocalizedText>
            </View>
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  input: { minHeight: 48, borderWidth: 1, borderColor: '#8A9A90', borderRadius: 8, paddingHorizontal: 12, fontSize: 16, backgroundColor: '#FFFFFF' },
  paused: { color: '#542E13', backgroundColor: '#F5EAD5', padding: 12, borderRadius: 8, fontSize: 15, fontWeight: '600' },
  card: { padding: 14, borderRadius: 10, borderWidth: 1, borderColor: '#C9D3CC', backgroundColor: '#FFFFFF', gap: 4 },
  title: { color: '#19352B', fontSize: 18, fontWeight: '700' },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  price: { color: '#19352B', fontSize: 16, fontWeight: '700' },
  soldOut: { color: '#811F20', fontSize: 15, fontWeight: '700' },
});
