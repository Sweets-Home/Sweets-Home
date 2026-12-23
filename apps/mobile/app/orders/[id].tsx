import { ReviewDoor } from '../../src/screens/plan05/Review';
import { Redirect, useLocalSearchParams } from 'expo-router';

export default function OrderRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  if ((__DEV__ || process.env.EXPO_PUBLIC_APP_MODE !== 'sandbox') && typeof id === 'string' && id) {
    const { OrderDetail }: typeof import('../../src/screens/OrderDetail') = require('../../src/screens/OrderDetail');
    return <ReviewDoor key={id} orderId={id}><OrderDetail orderId={id} /></ReviewDoor>;
  }
  return <Redirect href="/" />;
}
