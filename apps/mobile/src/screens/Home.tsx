import { Redirect } from 'expo-router';
import { Pressable, ScrollView } from 'react-native';
import { useApi } from '../api';
import { LanguageButton } from '../components/LanguageButton';
import { LocalizedText, useLocale } from '../locale';
import { screenStyles } from './styles';

const switchPersona = { en: 'Switch persona', ar: 'تبديل الشخصية التجريبية' };

export function Home() {
  const { session, setSession } = useApi();
  const { locale } = useLocale();
  if (!session) return <Redirect href="/" />;

  return (
    <ScrollView style={screenStyles.canvas} contentContainerStyle={screenStyles.page}>
      <LocalizedText accessibilityRole="header" style={screenStyles.heading}>{session.displayName}</LocalizedText>
      <Pressable
        accessibilityRole="button"
        onPress={() => setSession(null)}
        style={screenStyles.primaryButton}
      >
        <LocalizedText style={screenStyles.primaryLabel}>{switchPersona[locale]}</LocalizedText>
      </Pressable>
      <LanguageButton />
    </ScrollView>
  );
}
