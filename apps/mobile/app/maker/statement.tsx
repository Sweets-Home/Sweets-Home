import { Redirect } from 'expo-router';

export default function MakerStatementRoute() {
  if (__DEV__) {
    const { MakerStatement }: typeof import('../../src/screens/MakerStatement') = require('../../src/screens/MakerStatement');
    return <MakerStatement />;
  }
  return <Redirect href="/" />;
}
