import { type MakerTrust, type TrustDiscovery, type TrustReason } from '@sah/contracts';
import { isolate } from '@sah/i18n';
import { useRouter } from 'expo-router';
import { useCallback, useState, type ReactNode } from 'react';
import { Pressable, ScrollView, StyleSheet, TextInput, View } from 'react-native';
import { PILOT_MARKET_ID, useApi } from '../../api';
import { Action } from '../../components/CheckoutReview';
import { Money } from '../../components/Money';
import { shopInstant, useShopCopy } from '../../copy';
import { useSandboxResource } from '../../hooks';
import { LocalizedText as Text, useLocale } from '../../locale';
import { screenStyles as page } from '../styles';
import { clearInvitation, useInvitation } from './Share';

export function Retry({ onPress }: { onPress: () => void }) {
  const { label } = useShopCopy();
  return <>
    <Text accessibilityRole="alert" style={styles.warning}>{label('offline')}</Text>
    <Action label={label('retry')} onPress={onPress} />
  </>;
}

const criteria: Record<TrustReason, [string, string]> = {
  inactive_store: ['Your store is inactive.', 'المتجر غير نشط.'],
  restricted: ['Store access is restricted.', 'الوصول إلى المتجر مقيّد.'],
  low_rating: ['The average rating is below the required level.', 'متوسط التقييم أقل من الحد المطلوب.'],
  low_success: ['The success rate is below the required level.', 'نسبة النجاح أقل من الحد المطلوب.'],
  insufficient_orders: ['More eligible orders are needed.', 'نحتاج إلى طلبات مؤهلة أكثر.'],
  insufficient_reviews: ['More verified reviews are needed.', 'نحتاج إلى تقييمات موثّقة أكثر.'],
  refresh_pending: ['Your latest orders are being checked.', 'جارٍ التحقق من أحدث الطلبات.'],
  policy_unavailable: ['Recommendation requirements are unavailable.', 'شروط التوصية غير متاحة الآن.'],
};

function Success({ value }: { value: MakerTrust }) {
  const { label, text } = useShopCopy();
  const { market } = useApi();
  const local = (iso: string) => market ? shopInstant(iso, market.timezone) : label('notReady');
  const insufficient = value.reasons.some(k => k === 'insufficient_orders' || k === 'insufficient_reviews');
  return <View style={styles.card}>
    <Text accessibilityRole="header" style={styles.title}>{label('success')}</Text>
    <Text style={styles.number}>{value.successBps == null ? label('notReady') : isolate(value.successBps / 100 + '%')}</Text>
    {value.eligibleOrders !== null && <>
      <Text style={page.body}>{isolate(String(value.pointUnits / 10000))} {text('weighted points across', 'نقطة موزونة من')} {isolate(String(value.eligibleOrders))} {text('eligible orders', 'طلبات مؤهلة')}</Text>
      <Text style={page.body}>{local(value.windowStartsAt)} – {local(value.asOf)}</Text>
      {value.nextExpiryAt && <Text style={page.body}>{text('Next record leaves the window', 'خروج السجل التالي من الفترة')} · {local(value.nextExpiryAt)}</Text>}
      <View style={styles.line} />
      <Text style={styles.title}>{label('reviews')}</Text>
      <Text style={page.body}>{value.verifiedReviews
        ? isolate((value.ratingSum / value.verifiedReviews).toFixed(2) + ' / 5') + '  ·  ' + isolate(String(value.verifiedReviews)) + ' ' + text('ratings', 'تقييمات')
        : label('noReviews')}</Text>
    </>}
    {value.recommended && <Text style={styles.badge}>{label('recommended')}</Text>}
    {insufficient && <Text style={styles.title}>{label('insufficient')}</Text>}
    {value.reasons.map(reason => <Text key={reason} style={page.body}>{text(...criteria[reason])}</Text>)}
    <Text style={page.body}>{text('An on-time handoff earns one point. Partial outcomes can earn less. Pending cases, verified no-shows and buyer-caused problems are excluded. Customer ratings are separate.',
      'التسليم في الموعد يكسب نقطة. قد تحصل الطلبات الجزئية على أقل منها. نستبعد الحالات المعلّقة وغياب المشتري الموثّق والمشكلات التي سبّبها. تقييمات المشترين منفصلة.')}</Text>
    <Text style={page.body}>{text('Pilot minimums over 90 days · 20 eligible orders, 95% success, 10 verified reviews and 4.8 out of 5.',
      'الحد الأدنى خلال ٩٠ يومًا · ٢٠ طلبًا مؤهلًا ونجاح بنسبة ٩٥٪ و١٠ تقييمات موثّقة بمتوسط ٤٫٨ من ٥.')}</Text>
  </View>;
}

export function Trust() {
  const { client, scope, session } = useApi();
  const [tick, refresh] = useState(0);
  const load = useCallback(async () => session ? client.getMakerTrust() : null, [client, session, tick, scope]);
  const { data, error } = useSandboxResource(load, 30_000);
  return !session ? null : error ? <Retry onPress={() => refresh(n => n + 1)} /> : data ? <Success value={data} /> : null;
}

export function PublicRatings({ makerId }: { makerId: string }) {
  const { client } = useApi();
  const { label, text } = useShopCopy();
  const [offset, setOffset] = useState(0);
  const [tick, refresh] = useState(0);
  const load = useCallback(async () => {
    const [summary, page] = await Promise.all([client.getPublicTrust(makerId).catch(() => null),
      client.getMakerReviews(makerId, { limit: 10, offset })]);
    return { page, summary };
  }, [client, makerId, offset, tick]);
  const { data, error } = useSandboxResource(load, 30_000);
  if (error) return <Retry onPress={() => refresh(i => i + 1)} />;
  if (!data) return null;
  const { summary, page: ratings } = data;
  return <View style={styles.card}>
    {summary?.recommended && <Text style={styles.badge}>{label('recommended')} · {summary.verifiedReviewCount}</Text>}
    <Text style={styles.title} accessibilityRole="header">{label('reviews')}</Text>
    <Text style={page.body}>{ratings.average == null ? label('noReviews') :
      isolate(ratings.average.toFixed(2) + ' / 5') + '  ·  ' + ratings.count + ' ' + text('verified purchases', 'عمليات شراء موثّقة')}</Text>
    {ratings.reviews.map(row => <View key={row.reviewId} style={styles.opinion}>
      <Text style={styles.rating} accessibilityLabel={text(row.stars + ' out of 5', row.stars + ' من ٥')}>{'★'.repeat(row.stars)}{'☆'.repeat(5 - row.stars)}</Text>
      {[row.taste, row.packaging, row.experience].map((comment, i) =>
        comment ? <Text style={page.body} key={i}>{comment}</Text> : null)}
    </View>)}
    {offset > 0 && <Action label={label('back')} onPress={() => setOffset(Math.max(0, offset - 10))} />}
    {offset + ratings.reviews.length < ratings.count && <Action label={label('more')} onPress={() => setOffset(offset + 10)} />}
  </View>;
}

export function ListingDoor({ listingId, children }: { listingId: string; children: ReactNode }) {
  const { client } = useApi();
  const { label } = useShopCopy();
  const [open, setOpen] = useState(false);
  const load = useCallback(async () => {
    const item = await client.listing(listingId);
    return item.listingId === listingId ? item.maker : null;
  }, [listingId, client]);
  const { data } = useSandboxResource(load, null);
  if (!open || !data) return <View style={styles.shell}>
    {data && <Action label={label('reviews')} onPress={() => setOpen(true)} />}{children}
  </View>;
  return <ScrollView style={page.canvas} contentContainerStyle={page.page}>
    <Action label={label('back')} onPress={() => setOpen(false)} />
    <Text style={page.heading} accessibilityRole="header">{data.publicName}</Text>
    <PublicRatings makerId={data.id} />
  </ScrollView>;
}

type Card = TrustDiscovery['listings'][number];
export function Discovery({ requestedMaker }: { requestedMaker?: string }) {
  const { client, mode, session } = useApi();
  const { label, text } = useShopCopy();
  const { t, dir } = useLocale();
  const router = useRouter();
  const { active, invitation, loading, rev } = useInvitation();
  const [browsing, setBrowsing] = useState<number>();
  const [query, search] = useState('');
  const [tick, refresh] = useState(0);
  // Browsing changes the visible filter. A new scan can focus a store again.
  const focus = browsing === rev ? undefined : active ? invitation?.makerId : requestedMaker;
  const load = useCallback(async (): Promise<TrustDiscovery> => {
    const q = focus ? undefined : query.trim() || undefined;
    try { return await client.getTrustDiscovery(PILOT_MARKET_ID, { q, limit: 100, alternatives: true }); }
    catch (e) {
      if (mode !== 'fixture') throw e;
      const legacy = await client.discovery(PILOT_MARKET_ID, q);
      return { market: legacy.market, listings: legacy.listings.map(row => ({ ...row, recommended: undefined, verifiedReviewCount: undefined })) };
    }
  }, [client, query, mode, tick, focus]);
  const { data, error } = useSandboxResource(load, 30_000);
  const matches = (data?.listings ?? []).filter(row => !focus || row.maker.id === focus);
  const alternatives = data?.market.checkoutEnabled && !matches.some(row => row.available > 0)
    ? [...(data.alternatives ?? []), ...(focus ? data.listings : [])]
      .filter(row => row.maker.id !== focus && row.available > 0).slice(0, 6) : [];
  function card(item: Card) {
    const soldOut = item.available <= 0;
    const badge = item.recommended && !soldOut ? label('recommended') + ' · ' + item.verifiedReviewCount + ' ' + label('reviews') : '';
    const quantity = soldOut ? t('listing.sold_out') : t('listing.available', { count: item.available });
    return <Pressable accessibilityRole="button" key={item.listingId} style={styles.card}
      accessibilityLabel={[item.title, item.maker.publicName, badge, quantity].filter(Boolean).join(', ')}
      onPress={() => router.push('/listing/' + item.listingId)}>
      {!!badge && <Text style={styles.badge}>{badge}</Text>}
      <Text style={styles.title}>{item.title}</Text>
      <Text style={page.body}>{item.maker.publicName} · {item.maker.locality}</Text>
      <Money style={styles.title} minor={item.matchingPriceMinor ?? item.priceMinor} currency={item.currency} />
      <Text style={soldOut ? styles.warning : page.body}>{quantity}</Text>
    </Pressable>;
  }
  return <ScrollView style={page.canvas} keyboardShouldPersistTaps="handled" contentContainerStyle={page.page}>
    <Text accessibilityRole="header" style={page.heading}>{t('discover.title')}</Text>
    {active && !invitation && !loading && <Text accessibilityRole="alert" style={styles.warning}>{text('This link is unavailable. Browse other stores below.', 'الرابط غير متاح. تصفّح المتاجر الأخرى أدناه.')}</Text>}
    {(focus || (active && !loading && !invitation)) && <Action label={label('showAll')} onPress={() => {
      if (active && !invitation) clearInvitation();
      setBrowsing(rev);
      search('');
    }} />}
    {!focus && <TextInput accessibilityLabel={t('discover.search')} placeholder={t('discover.search')} maxLength={120}
      value={query} onChangeText={search} style={[styles.input, { textAlign: dir === 'rtl' ? 'right' : 'left' }]} />}
    {!!error ? <Retry onPress={() => refresh(i => i + 1)} /> : !data || loading ? <Text>{text('Loading…', 'جارٍ التحميل…')}</Text> : <>
      {!data.market.checkoutEnabled && <Text accessibilityRole="alert" style={styles.warning}>{t('discover.paused')}</Text>}
      {!matches.length && <Text style={page.body}>{t('discover.empty')}</Text>}
      {matches.map(card)}
      {focus && matches.length > 0 && <PublicRatings key={focus} makerId={focus} />}
      {alternatives.length > 0 && <Text style={styles.title}>{focus ? text('Available from other stores', 'متاح لدى متاجر أخرى') : text('Other available options', 'خيارات أخرى متاحة')}</Text>}
      {alternatives.map(card)}
      {active && invitation && !session && <>
        <Action label={label('signUp')} onPress={() => router.push('/signup')} primary />
        <Action label={label('signIn')} onPress={() => router.push('/login')} />
      </>}
    </>}
  </ScrollView>;
}

const styles = StyleSheet.create({
  shell: { flex: 1, backgroundColor: '#FAF8F2' },
  card: { padding: 16, gap: 9, backgroundColor: '#FFFFFF', borderRadius: 16, borderWidth: 1, borderColor: '#D8DED6' },
  line: { height: 1, backgroundColor: '#D8DED6', marginVertical: 6 },
  opinion: { borderTopWidth: 1, borderColor: '#D8DED6', paddingTop: 10, gap: 6 },
  title: { color: '#19352B', fontSize: 18, fontWeight: '700' },
  number: { color: '#15543C', fontSize: 30, fontWeight: '700' },
  badge: { backgroundColor: '#E4F2E7', color: '#15543C', padding: 8, borderRadius: 10, fontWeight: '600', alignSelf: 'flex-start' },
  rating: { color: '#754716', fontSize: 20, letterSpacing: 2 },
  warning: { color: '#811F20', fontSize: 16, backgroundColor: '#FFF4EA', padding: 12, borderRadius: 10 },
  input: { minHeight: 50, borderWidth: 1, borderColor: '#718A7E', backgroundColor: '#FFFFFF', borderRadius: 12, paddingHorizontal: 12, fontSize: 16 },
});
