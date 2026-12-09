import { describeChanges, type CheckoutAction, type CheckoutPrompt, type Offer } from '@sah/contracts';
import { formatInstant, formatMoney, isolate } from '@sah/i18n';
import { Pressable, StyleSheet, View } from 'react-native';
import { useApi } from '../api';
import { useCopy } from '../copy';
import { LocalizedText, useLocale } from '../locale';
import { screenStyles } from '../screens/styles';
import { AllergenList } from './AllergenList';
import { Money } from './Money';

export function useMoneyText() {
  const { locale } = useLocale();
  const { market } = useApi();
  return (minor: number, currency = market?.currency ?? 'USD') =>
    isolate(formatMoney(locale, minor, currency, currency === market?.currency ? market.currencyExponent : 2));
}

function Terms({ offer, makerName }: { offer: Offer; makerName: string }) {
  const { t, locale } = useLocale();
  return (
    <View style={styles.offer}>
      <LocalizedText accessibilityRole="header" style={styles.maker}>{makerName}</LocalizedText>
      <LocalizedText style={screenStyles.body}>{offer.fulfillment ? (offer.fulfillment.address.line1 + ', ' + offer.fulfillment.address.city + ', ' + offer.fulfillment.address.region + ' ' + offer.fulfillment.address.postalCode) : t('listing.pickup_only') + ' · ' + offer.pickup.locality}</LocalizedText>
      {offer.fulfillment && <><LocalizedText>{offer.fulfillment.address.line2 ?? ''} · {offer.fulfillment.etaMinutes} {locale === 'ar' ? 'دقيقة تقريبًا بعد المغادرة' : 'minutes estimated after dispatch'}</LocalizedText><View style={styles.row}><LocalizedText>{locale === 'ar' ? 'التوصيل' : 'Delivery'}</LocalizedText><Money minor={offer.deliveryMinor} currency={offer.currency} /></View></>}
      {offer.lines.map((line) => (
        <View key={line.listingId}>
          <View style={styles.row}>
            <LocalizedText style={styles.strong}>{line.title} × {line.quantity}</LocalizedText>
            <Money minor={line.netMinor} currency={offer.currency} style={screenStyles.body} />
          </View>
          <AllergenList declared={line.allergensDeclared} crossContact={line.crossContact} ingredients={[]} />
        </View>
      ))}
      <View style={styles.row}>
        <LocalizedText style={screenStyles.body}>{t('checkout.service_fee')}</LocalizedText>
        <Money minor={offer.serviceFeeMinor} currency={offer.currency} style={screenStyles.body} />
      </View>
      <View style={styles.row}>
        <LocalizedText style={styles.strong}>{t('checkout.total')}</LocalizedText>
        <Money minor={offer.totalMinor} currency={offer.currency} style={styles.strong} />
      </View>
    </View>
  );
}

/**
 * The sum of the server-priced maker totals, per currency (A07: "displayed combined estimate"). Each maker
 * still accepts and charges on its own, so this is an estimate, never a single combined charge.
 */
function CombinedEstimate({ offers }: { offers: readonly Offer[] }) {
  const copy = useCopy();
  const sums = new Map<string, number>();
  for (const offer of offers) sums.set(offer.currency, (sums.get(offer.currency) ?? 0) + offer.totalMinor);
  return (
    <View style={styles.estimate}>
      {[...sums].map(([currency, minor]) => (
        <View key={currency} style={styles.row}>
          <LocalizedText style={styles.strong}>{copy('estimatedTotal')}</LocalizedText>
          <Money minor={minor} currency={currency} style={styles.strong} />
        </View>
      ))}
    </View>
  );
}

/**
 * The server's terms for each maker, every price or allergen change in plain words, and only the
 * action that this prompt allows. Nothing is sent until the buyer chooses it (A07, DL-31).
 */
export function CheckoutReview({ prompt, makerNames, busy, onPlace, onReview, onViewEarlier }: {
  prompt: CheckoutPrompt; makerNames: Record<string, string>; busy: boolean;
  onPlace: (action: CheckoutAction) => void; onReview: () => void; onViewEarlier: (clientIntentId: string) => void;
}) {
  const { t, locale } = useLocale();
  const { market } = useApi();
  const copy = useCopy();
  const money = useMoneyText();
  const name = (makerId: string) => makerNames[makerId] ?? copy('missingMaker');
  const earlier = 'earlier' in prompt ? prompt.earlier : null;

  return (
    <View style={styles.panel}>
      <LocalizedText accessibilityRole="header" style={screenStyles.heading}>{copy('reviewTitle')}</LocalizedText>
      <LocalizedText style={screenStyles.body}>{copy('previewNote')}</LocalizedText>
      {prompt.step === 'duplicate' && (
        <LocalizedText accessibilityRole="alert" style={styles.notice}>
          {t('duplicate.title', { time: isolate(formatInstant(locale, prompt.earlier.createdAt, market?.timezone ?? 'America/New_York')) })}
        </LocalizedText>
      )}
      {prompt.step === 'purchase_in_progress' && (
        <LocalizedText accessibilityRole="alert" style={styles.notice}>
          {t('errors.purchase_in_progress')} {prompt.differs.map((key) => t(`change.${key}`)).join(', ')}
        </LocalizedText>
      )}
      {prompt.step === 'duplicate_check_unavailable' && (
        <LocalizedText accessibilityRole="alert" style={styles.notice}>{t('duplicate.unavailable')}</LocalizedText>
      )}
      {prompt.differences.map(({ makerId, wasMinor, nowMinor, changes }) => {
        const currency = prompt.offers.find((offer) => offer.makerId === makerId)?.currency;
        return (
          <View key={makerId} accessibilityRole="alert" style={styles.changes}>
            {wasMinor !== nowMinor && (
              <LocalizedText style={styles.changeText}>
                {t('basket.price_changed', { maker: name(makerId), was: money(wasMinor, currency), now: money(nowMinor, currency) })}
              </LocalizedText>
            )}
            {changes.length > 0 && <LocalizedText style={styles.changeText}>{t('basket.review_changes', { maker: name(makerId) })}</LocalizedText>}
            {describeChanges(t, changes, (minor) => money(minor, currency), locale).map((sentence) => (
              <LocalizedText key={sentence} style={styles.changeText}>{sentence}</LocalizedText>
            ))}
          </View>
        );
      })}
      {prompt.offers.map((offer) => <Terms key={offer.offerId} offer={offer} makerName={name(offer.makerId)} />)}
      {prompt.offers.length > 1 && <CombinedEstimate offers={prompt.offers} />}
      <LocalizedText style={screenStyles.body}>{t('checkout.terms')}</LocalizedText>
      <View style={styles.actions}>
        {prompt.step === 'review' && <Action label={t('checkout.place_request')} busy={busy} onPress={() => onPlace('place_request')} primary />}
        {earlier && <Action label={t('duplicate.view')} busy={busy} onPress={() => onViewEarlier(earlier.clientIntentId)} />}
        {earlier && !prompt.revises && <Action label={t('duplicate.send_new')} busy={busy} onPress={() => onPlace('send_new_request')} primary />}
        {prompt.step === 'duplicate_check_unavailable' && (
          <>
            <Action label={t('duplicate.try_again')} busy={busy} onPress={onReview} />
            <Action label={t('duplicate.send_anyway')} busy={busy} onPress={() => onPlace('send_anyway')} primary />
          </>
        )}
      </View>
    </View>
  );
}

export function Action({ label, onPress, busy = false, primary = false }: { label: string; onPress: () => void; busy?: boolean; primary?: boolean }) {
  return (
    <Pressable
      accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled: busy }} disabled={busy}
      onPress={onPress} style={[primary ? screenStyles.primaryButton : screenStyles.secondaryButton, busy && styles.disabled]}
    >
      <LocalizedText style={primary ? screenStyles.primaryLabel : screenStyles.secondaryLabel}>{label}</LocalizedText>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  panel: { gap: 10, paddingTop: 8 },
  offer: { padding: 14, borderRadius: 10, borderWidth: 1, borderColor: '#C9D3CC', backgroundColor: '#FFFFFF', gap: 6 },
  estimate: { paddingHorizontal: 14, paddingVertical: 4, gap: 4 },
  maker: { color: '#19352B', fontSize: 18, fontWeight: '700' },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8 },
  strong: { color: '#19352B', fontSize: 16, fontWeight: '700' },
  notice: { color: '#542E13', backgroundColor: '#F5EAD5', padding: 12, borderRadius: 8, fontSize: 15 },
  changes: { backgroundColor: '#FFF4E0', borderColor: '#B45309', borderWidth: 1, borderRadius: 8, padding: 12, gap: 4 },
  changeText: { color: '#542E13', fontSize: 15 },
  actions: { gap: 10 },
  disabled: { opacity: 0.6 },
});
