import { FulfillmentInput, type ApiClient } from '@sah/contracts';
import { useEffect, useState } from 'react';
import { TextInput, View } from 'react-native';
import { useApi } from '../api';
import { LocalizedText, useLocale } from '../locale';
import { useBasket } from '../basket';
import { Action } from './CheckoutReview';
import { Money } from './Money';

export function FulfillmentPicker({ makerId, listingIds, selection, currency, disabled, onEdit }: {
  makerId: string; listingIds: string[]; selection?: FulfillmentInput; currency: string; disabled: boolean; onEdit: (dirty: boolean) => void;
}) {
  const { client, isScopeCurrent } = useApi();
  const { setFulfillment } = useBasket();
  const { locale } = useLocale();
  const ar = locale === 'ar';
  const [options, setOptions] = useState<Awaited<ReturnType<ApiClient['fulfillmentOptions']>> | null>(null);
  const [problem, setProblem] = useState('');
  const [saving, setSaving] = useState(false);
  const [delivery, setDelivery] = useState(selection?.method === 'delivery');
  const [address, setAddress] = useState(selection?.method === 'delivery' ? selection.address : { line1: '', line2: '', city: '', region: 'MD', postalCode: '' });
  useEffect(() => {
    let live = true;
    client.fulfillmentOptions(makerId).then(value => { if (live) setOptions(value); }, () => { if (live) setProblem(ar ? 'تعذر تحميل خيارات التوصيل.' : 'Unable to load delivery options. Pickup remains available.'); });
    return () => { live = false; };
  }, [client, makerId, ar]);
  async function save(method: 'pickup' | 'delivery') {
    const parsed = FulfillmentInput.safeParse(method === 'pickup' ? { method } : { method, address });
    if (!parsed.success || (method === 'delivery' && (!options?.delivery?.postalCodes.includes(address.postalCode) || !listingIds.every(id => options.delivery!.listingIds.includes(id))))) {
      setProblem(ar ? 'أدخل عنوانًا كاملًا داخل الرموز البريدية المتاحة.' : 'Enter a complete address in one of the supported ZIP codes.'); return;
    }
    onEdit(true); setSaving(true); setProblem('');
    try { await setFulfillment(makerId, parsed.data); if (isScopeCurrent()) { if (parsed.data.method === 'delivery') setAddress(parsed.data.address); onEdit(false); } }
    catch { if (isScopeCurrent()) setProblem(ar ? 'تعذر حفظ الخيار. حاول مجددًا.' : 'Could not save your choice. Try again.'); }
    finally { if (isScopeCurrent()) setSaving(false); }
  }
  const eligible = !!options?.delivery && listingIds.every(id => options.delivery!.listingIds.includes(id));
  const dirty = delivery ? selection?.method !== 'delivery' || JSON.stringify(selection.address) !== JSON.stringify(address) : selection?.method === 'delivery';
  return <View style={{ gap: 8 }}>
    <LocalizedText accessibilityRole="header">{ar ? 'الاستلام أو التوصيل' : 'Pickup or delivery'}</LocalizedText>
    <Action label={ar ? 'استلام من الطباخ' : 'Pickup from maker'} busy={disabled || saving} onPress={() => { setDelivery(false); onEdit(true); void save('pickup'); }} />
    {eligible && options?.delivery && <>
      <Action label={ar ? 'التوصيل' : 'Delivery'} busy={disabled || saving} onPress={() => { setDelivery(true); onEdit(true); }} />
      <LocalizedText>{ar ? 'رسوم التوصيل' : 'Delivery fee'}: <Money minor={options.delivery.feeMinor} currency={currency} /> · {options.delivery.etaMinutes} {ar ? 'دقيقة تقريبًا بعد المغادرة' : 'minutes estimated after dispatch'}</LocalizedText>
      <LocalizedText>{ar ? 'الرموز البريدية' : 'ZIP codes'}: {options.delivery.postalCodes.join(', ')}</LocalizedText>
    </>}
    {!eligible && options && <LocalizedText>{ar ? 'لم يفعّل هذا الطباخ التوصيل.' : 'This maker has not enabled delivery.'}</LocalizedText>}
    {delivery && (['line1', 'line2', 'city', 'region', 'postalCode'] as const).map(key => <View key={key}>
      <LocalizedText>{({ line1: ar ? 'العنوان' : 'Street address', line2: ar ? 'الشقة (اختياري)' : 'Apartment (optional)', city: ar ? 'المدينة' : 'City', region: ar ? 'الولاية' : 'State', postalCode: ar ? 'الرمز البريدي' : 'ZIP code' })[key]}</LocalizedText>
      <TextInput accessibilityLabel={key === 'line1' ? (ar ? 'العنوان' : 'Street address') : key === 'line2' ? (ar ? 'الشقة' : 'Apartment') : key === 'postalCode' ? (ar ? 'الرمز البريدي' : 'ZIP code') : key === 'city' ? (ar ? 'المدينة' : 'City') : (ar ? 'الولاية' : 'State')} value={address[key] ?? ''} editable={!disabled && !saving} maxLength={key === 'postalCode' ? 5 : 120}
        onChangeText={value => { onEdit(true); setAddress(current => ({ ...current, [key]: value })); }} keyboardType={key === 'postalCode' ? 'number-pad' : 'default'}
        style={{ minHeight: 48, borderWidth: 1, borderColor: '#8A9A90', padding: 12, borderRadius: 8, backgroundColor: '#FFFFFF', color: '#19352B' }} />
    </View>)}
    {delivery && <Action label={ar ? 'حفظ عنوان التوصيل' : 'Save delivery address'} busy={disabled || saving} onPress={() => void save('delivery')} />}
    {dirty && <LocalizedText accessibilityRole="alert">{ar ? 'احفظ خيارك قبل مراجعة الطلب.' : 'Save your fulfillment choice before reviewing the order.'}</LocalizedText>}
    {selection?.method === 'delivery' && <LocalizedText>{ar ? 'عنوان التوصيل المحفوظ' : 'Saved delivery address'}: {selection.address.line1}, {selection.address.city} {selection.address.postalCode}</LocalizedText>}
    {!!problem && <LocalizedText accessibilityRole="alert" style={{ color: '#811F20' }}>{problem}</LocalizedText>}
  </View>;
}
