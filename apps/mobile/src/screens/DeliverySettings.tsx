import { useEffect, useState } from 'react';
import { ScrollView, Switch, TextInput, View } from 'react-native';
import type { PublicListing } from '@sah/contracts';
import { useApi } from '../api';
import { Action } from '../components/CheckoutReview';
import { LocalizedText, useLocale } from '../locale';
import { screenStyles } from './styles';

export function DeliverySettings() {
  const { client, market, isScopeCurrent } = useApi();
  const { locale } = useLocale(); const ar = locale === 'ar';
  const [enabled, setEnabled] = useState(false);
  const [codes, setCodes] = useState(''); const [fee, setFee] = useState(''); const [eta, setEta] = useState('');
  const [listings, setListings] = useState<PublicListing[]>([]);
  const [listingIds, setListingIds] = useState<string[]>([]);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    if (!market) return;
    let live = true;
    void (async () => {
      try {
        const maker = await client.ownedMaker();
        const [catalog, options] = await Promise.all([client.discovery(market.id), client.fulfillmentOptions(maker.id)]);
        if (!live) return;
        setListings(catalog.listings.filter(item => item.maker.id === maker.id));
        setEnabled(!!options.delivery); setListingIds(options.delivery?.listingIds ?? []);
        setCodes(options.delivery?.postalCodes.join(', ') ?? '');
        setFee(((options.delivery?.feeMinor ?? 0) / 100).toFixed(2)); setEta(String(options.delivery?.etaMinutes ?? 45)); setLoaded(true);
      } catch { if (live) setMessage(ar ? 'تعذر تحميل حساب الطباخ.' : 'Unable to load maker settings.'); }
    })();
    return () => { live = false; };
  }, [client, market?.id, ar]);
  const [busy, setBusy] = useState(false); const [message, setMessage] = useState('');
  async function save() {
    const postalCodes = codes.split(',').map(s => s.trim()).filter(Boolean);
    if (!loaded || (enabled && !listingIds.length) || !/^\d+(\.\d{1,2})?$/.test(fee) || !/^\d+$/.test(eta) || Number(eta) < 1 || Number(eta) > 1440 || postalCodes.some(c => !/^\d{5}$/.test(c)) || (enabled && !postalCodes.length)) {
      setMessage(ar ? 'راجع الرموز البريدية والرسوم والمدة.' : 'Check ZIP codes, fee and ETA.'); return;
    }
    setBusy(true); setMessage('');
    try {
      await client.updateFulfillment({ enabled, listingIds, postalCodes, feeMinor: Math.round(Number(fee) * 100), etaMinutes: Number(eta) });
      if (isScopeCurrent()) setMessage(ar ? 'تم حفظ إعدادات التوصيل.' : 'Delivery settings saved.');
    } catch { if (isScopeCurrent()) setMessage(ar ? 'تعذر الحفظ. تحتاج إلى حساب الطباخ.' : 'Could not save. A maker account is required.'); }
    finally { if (isScopeCurrent()) setBusy(false); }
  }
  return <ScrollView contentContainerStyle={screenStyles.page} keyboardShouldPersistTaps="handled">
    <LocalizedText accessibilityRole="header" style={screenStyles.heading}>{ar ? 'إعدادات التوصيل' : 'Delivery settings'}</LocalizedText>
    <LocalizedText>{ar ? 'تفعيل التوصيل' : 'Enable delivery'}</LocalizedText><Switch accessibilityLabel="Enable delivery" value={enabled} onValueChange={setEnabled} disabled={busy} />
    {[{ label: ar ? 'الرموز البريدية مفصولة بفواصل' : 'ZIP codes, separated by commas', value: codes, set: setCodes }, { label: ar ? 'الرسوم بالدولار' : 'Delivery fee (USD)', value: fee, set: setFee }, { label: ar ? 'الدقائق بعد المغادرة' : 'Estimated minutes after dispatch', value: eta, set: setEta }].map(field => <TextInput key={field.label} accessibilityLabel={field.label} placeholder={field.label} value={field.value} onChangeText={field.set} editable={!busy} style={{ minHeight: 48, borderWidth: 1, padding: 12, borderColor: '#8A9A90', borderRadius: 8 }} />)}
    <LocalizedText>{ar ? 'المنتجات المتاحة للتوصيل' : 'Products you authorize for delivery'}</LocalizedText>
    {listings.map(item => <View key={item.listingId}><LocalizedText>{item.title}</LocalizedText><Switch key={item.listingId} accessibilityLabel={'Deliver ' + item.title} disabled={busy || !loaded} value={listingIds.includes(item.listingId)} onValueChange={value => setListingIds(current => value ? [...current, item.listingId] : current.filter(id => id !== item.listingId))} /></View>)}
    <Action label={ar ? 'حفظ' : 'Save delivery settings'} busy={busy || !loaded} onPress={() => void save()} primary />
    {!!message && <LocalizedText accessibilityRole="alert">{message}</LocalizedText>}
  </ScrollView>;
}
