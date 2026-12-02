import { Redirect } from 'expo-router';

export default function OrdersRoute() {
  if (__DEV__) {
    const { MyOrders }: typeof import('../../src/screens/MyOrders') = require('../../src/screens/MyOrders');
    return <MyOrders />;
  }
  return <Redirect href="/" />;
}
