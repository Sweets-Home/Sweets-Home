import { Redirect } from 'expo-router';
import { DeliverySettings } from '../../src/screens/DeliverySettings';
export default function FulfillmentSettingsRoute() { if (!__DEV__ && process.env.EXPO_PUBLIC_APP_MODE === 'sandbox') return <Redirect href="/" />; return <DeliverySettings />; }
