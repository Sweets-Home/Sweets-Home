import { Redirect, useLocalSearchParams } from 'expo-router';

export default function MakerOrderRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  if ((__DEV__ || process.env.EXPO_PUBLIC_APP_MODE !== 'sandbox') && typeof id === 'string' && id) {
    const { OrderDetail }: typeof import('../../../src/screens/OrderDetail') = require('../../../src/screens/OrderDetail');
    return <OrderDetail orderId={id} viewer="maker" />;
  }
  return <Redirect href="/" />;
}
