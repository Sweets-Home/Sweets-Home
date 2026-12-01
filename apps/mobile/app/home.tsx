import { Redirect } from 'expo-router';

export default function HomeRoute() {
  if (__DEV__) {
    const { Home }: typeof import('../src/screens/Home') = require('../src/screens/Home');
    return <Home />;
  }
  return <Redirect href="/" />;
}
