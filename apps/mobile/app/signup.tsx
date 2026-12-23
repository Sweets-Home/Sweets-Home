import { Redirect } from 'expo-router';
import { InviteAccount } from '../src/screens/plan05/Share';
export default function Signup() { if (!__DEV__ && process.env.EXPO_PUBLIC_APP_MODE === 'sandbox') return <Redirect href="/" />; return <InviteAccount signup />; }
