import { Redirect } from 'expo-router';

export default function BasketRoute() {
  if (__DEV__) {
    const { BasketScreen }: typeof import('../src/screens/BasketScreen') = require('../src/screens/BasketScreen');
    return <BasketScreen />;
  }
  return <Redirect href="/" />;
}
