import './secure-random';
import { Redirect, Stack, useSegments } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ApiProvider, useApi } from './api';
import { BasketProvider } from './basket';
import { LocaleProvider, LocalizedText } from './locale';

function CustomerRoutes() {
  const { session } = useApi();
  const segments = useSegments();
  const publicPage = !segments.length || ['index', 'login', 'signup'].includes(segments[0] ?? '');
  if (!session && !publicPage) return <Redirect href="/login" />;
  if (session && ['login', 'signup'].includes(segments[0] ?? '')) return <Redirect href="/home" />;
  return <Stack screenOptions={{ headerShown: true, headerBackTitle: 'Back', title: 'Online Cook Portal' }} />;
}

export function CustomerLayout() {
  return <ApiProvider customerApp><LocaleProvider><BasketProvider>
    <SafeAreaView style={{ flex: 1, backgroundColor: '#FAF8F2' }}>
      <LocalizedText style={{ padding: 8, textAlign: 'center', backgroundColor: '#FFF4E0', color: '#542E13' }}>Test environment · No live payments · Use synthetic accounts and addresses</LocalizedText>
      <CustomerRoutes />
    </SafeAreaView>
  </BasketProvider></LocaleProvider></ApiProvider>;
}
