import { Redirect } from 'expo-router';

export default function DiscoverRoute() {
  if (__DEV__ || process.env.EXPO_PUBLIC_APP_MODE !== 'sandbox') {
    const { Discover }: typeof import('../src/screens/Discover') = require('../src/screens/Discover');
    return <Discover />;
  }
  return <Redirect href="/" />;
}
