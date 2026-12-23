import { MakerDesk } from '../../src/screens/plan05/Economics';
import { Redirect } from 'expo-router';

export default function MakerStatementRoute() {
  if (__DEV__ || process.env.EXPO_PUBLIC_APP_MODE !== 'sandbox') {
    const { MakerStatement }: typeof import('../../src/screens/MakerStatement') = require('../../src/screens/MakerStatement');
    return <MakerDesk><MakerStatement /></MakerDesk>;
  }
  return <Redirect href="/" />;
}
