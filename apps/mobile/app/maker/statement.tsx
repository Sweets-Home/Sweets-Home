import { Redirect } from 'expo-router';

export default function MakerStatementRoute() {
  if (__DEV__ || process.env.EXPO_PUBLIC_APP_MODE !== 'sandbox') {
    const { MakerStatement }: typeof import('../../src/screens/MakerStatement') = require('../../src/screens/MakerStatement');
    return <MakerStatement />;
  }
  return <Redirect href="/" />;
}
