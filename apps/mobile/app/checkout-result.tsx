import { Redirect, useLocalSearchParams } from 'expo-router';

export default function CheckoutResultRoute() {
  const { intent } = useLocalSearchParams<{ intent: string }>();
  if ((__DEV__ || process.env.EXPO_PUBLIC_APP_MODE !== 'sandbox') && typeof intent === 'string' && intent) {
    const { CheckoutResult }: typeof import('../src/screens/CheckoutResult') = require('../src/screens/CheckoutResult');
    return <CheckoutResult intent={intent} />;
  }
  return <Redirect href="/basket" />;
}
