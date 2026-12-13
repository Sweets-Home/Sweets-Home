import { StyleSheet, View } from 'react-native';
import { LocalizedText, useLocale } from '../locale';

/** Declared presence, possible cross-contact and "nothing declared" are never merged (spec p.7). */
export function AllergenList({ declared, crossContact, ingredients }: { declared: readonly string[]; crossContact: readonly string[]; ingredients: readonly string[] }) {
  const { t } = useLocale();
  return (
    <View style={styles.box}>
      {ingredients.length > 0 && (
        <>
          <LocalizedText accessibilityRole="header" style={styles.heading}>{t('listing.ingredients')}</LocalizedText>
          <LocalizedText style={styles.body}>{ingredients.join(', ')}</LocalizedText>
        </>
      )}
      <LocalizedText accessibilityRole="header" style={styles.heading}>{t('listing.allergens_declared')}</LocalizedText>
      {declared.length
        ? <LocalizedText testID="allergens-declared" style={styles.body}>{declared.join(', ')}</LocalizedText>
        : <LocalizedText style={styles.body}>{t('listing.no_allergens_declared')}</LocalizedText>}
      {crossContact.length > 0 && (
        <>
          <LocalizedText accessibilityRole="header" style={styles.heading}>{t('listing.cross_contact')}</LocalizedText>
          <LocalizedText testID="allergens-cross" style={styles.body}>{crossContact.join(', ')}</LocalizedText>
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  box: { gap: 4, paddingVertical: 8 },
  heading: { color: '#19352B', fontSize: 16, fontWeight: '700', marginTop: 6 },
  body: { color: '#19352B', fontSize: 16 },
});
