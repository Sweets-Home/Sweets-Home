import type { PublicListing } from '@sah/contracts';
import { useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet } from 'react-native';
import { useApi } from '../api';
import { useBasket } from '../basket';
import { AllergenList } from '../components/AllergenList';
import { ErrorBanner } from '../components/ErrorBanner';
import { Money } from '../components/Money';
import { useAnnounce } from '../hooks';
import { LocalizedText, useLocale } from '../locale';
import { screenStyles } from './styles';

/** A listing goes into the multi-maker basket; there is no single-item purchase. */
export function ListingDetail({ listingId }: { listingId: string }) {
  const { client, session, customerApp } = useApi();
  const { add } = useBasket();
  const { t, locale } = useLocale();
  const [loaded, setLoaded] = useState<{ listing: PublicListing | null; error: unknown } | null>(null);
  const [added, setAdded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [addError, setAddError] = useState<unknown>(null);
  useAnnounce(added ? t('basket.added') : null);

  useEffect(() => {
    let live = true;
    client.listing(listingId).then(
      (listing) => { if (live) setLoaded({ listing, error: null }); },
      (error: unknown) => { if (live) setLoaded({ listing: null, error }); },
    );
    return () => { live = false; };
  }, [client, listingId]);

  const listing = loaded?.listing;
  const soldOut = !!listing && listing.available <= 0;

  async function onAdd() {
    if (!listing || busy) return;
    setBusy(true);
    setAddError(null);
    try {
      await add(listing);
      setAdded(true);
    } catch (error) {
      setAddError(error);
    } finally {
      setBusy(false);
    }
  }

  return (
    <ScrollView style={screenStyles.canvas} contentContainerStyle={screenStyles.page}>
      <ErrorBanner error={loaded?.error} />
      {listing && (
        <>
          <LocalizedText accessibilityRole="header" style={screenStyles.heading}>{listing.title}</LocalizedText>
          <LocalizedText style={screenStyles.body}>{listing.maker.publicName}</LocalizedText>
          <LocalizedText style={screenStyles.body}>{listing.maker.locality} · {customerApp || listing.methods.includes('delivery') ? (locale === 'ar' ? 'خيارات الاستلام والتوصيل في السلة' : 'Pickup/delivery options in basket') : t('listing.pickup_only')}</LocalizedText>
          <Money minor={listing.priceMinor} currency={listing.currency} style={styles.price} />
          <LocalizedText style={screenStyles.body}>{listing.portion}</LocalizedText>
          <LocalizedText style={screenStyles.body}>{listing.description}</LocalizedText>
          <AllergenList declared={listing.allergensDeclared} crossContact={listing.crossContact} ingredients={listing.ingredients} />
          {soldOut
            ? <LocalizedText style={styles.soldOut}>{t('listing.sold_out')}</LocalizedText>
            : <LocalizedText style={screenStyles.body}>{t('listing.available', { count: listing.available })}</LocalizedText>}
          {!soldOut && session && (
            <Pressable
              accessibilityRole="button" accessibilityState={{ disabled: busy }} disabled={busy}
              onPress={() => void onAdd()} style={screenStyles.primaryButton}
            >
              <LocalizedText style={screenStyles.primaryLabel}>{t('basket.add')}</LocalizedText>
            </Pressable>
          )}
          {added && <LocalizedText accessibilityLiveRegion="polite" style={styles.added}>{t('basket.added')}</LocalizedText>}
          <ErrorBanner error={addError} />
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  price: { color: '#19352B', fontSize: 20, fontWeight: '700' },
  soldOut: { color: '#811F20', fontSize: 16, fontWeight: '700' },
  added: { color: '#15543C', fontSize: 16, fontWeight: '700' },
});
