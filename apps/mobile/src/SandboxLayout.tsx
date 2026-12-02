import './secure-random';
import { Stack } from 'expo-router';
import { StyleSheet } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ApiProvider } from './api';
import { BasketProvider } from './basket';
import { SandboxBanner } from './components/SandboxBanner';
import { LocaleProvider } from './locale';

export function SandboxLayout() {
  return (
    <ApiProvider>
      <LocaleProvider>
        <BasketProvider>
          <SafeAreaView style={styles.root}>
            <SandboxBanner />
            <Stack screenOptions={{
              headerShown: false,
              contentStyle: styles.root,
            }} />
          </SafeAreaView>
        </BasketProvider>
      </LocaleProvider>
    </ApiProvider>
  );
}

const styles = StyleSheet.create({ root: { flex: 1, backgroundColor: '#FAF8F2' } });
