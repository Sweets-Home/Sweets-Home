import { Redirect } from 'expo-router';
import { AccountScreen } from '../src/screens/AccountScreen';
export default function Signup() { if (!__DEV__ && process.env.EXPO_PUBLIC_APP_MODE === 'sandbox') return <Redirect href="/" />; return <AccountScreen signup />; }
