import { Pressable, StyleSheet } from 'react-native';
import { LocalizedText, useLocale } from '../locale';

export function LanguageButton() {
  const { locale, setLocale, t } = useLocale();
  const next = locale === 'en' ? 'ar' : 'en';
  return (
    <Pressable accessibilityRole="button" accessibilityLanguage={next} onPress={() => setLocale(next)} style={styles.button}>
      <LocalizedText accessibilityLanguage={next} style={styles.text}>{t('nav.language')}</LocalizedText>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: { alignSelf: 'flex-start', minHeight: 48, justifyContent: 'center', paddingHorizontal: 12 },
  text: { color: '#15543C', fontSize: 16, fontWeight: '700' },
});
