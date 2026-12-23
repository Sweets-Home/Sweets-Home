import { Redirect, useLocalSearchParams } from 'expo-router';
import { Discovery } from '../src/screens/plan05/Trust';

export default function DiscoverRoute() {
  const { maker } = useLocalSearchParams<{ maker?: string }>();
  if (!__DEV__ && process.env.EXPO_PUBLIC_APP_MODE === 'sandbox') return <Redirect href="/" />;
  const requested = typeof maker === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(maker) ? maker : undefined;
  return <Discovery key={requested} requestedMaker={requested} />;
}
