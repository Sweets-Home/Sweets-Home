import { Stack } from 'expo-router';
import { CustomerLayout } from '../src/CustomerLayout';

export default function RootLayout() {
  if (__DEV__ && process.env.EXPO_PUBLIC_APP_MODE === 'sandbox') {
    const { SandboxLayout }: typeof import('../src/SandboxLayout') = require('../src/SandboxLayout');
    return <SandboxLayout />;
  }
  if (process.env.EXPO_PUBLIC_APP_MODE === 'sandbox') return <Stack screenOptions={{ headerShown: false }} />;
  return <CustomerLayout />;
}
