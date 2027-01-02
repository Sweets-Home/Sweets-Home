import { OpsConsole } from '../../../components/OpsConsole';
import { StaffDesk } from '../../../components/plan05/Policy';
import { StaffSubscriptions } from '../../../components/plan06-host/StaffSubscriptions';
import { subscriptionScreens } from '../../../lib/subscription-flag';

export default function Page() {
  return <><StaffDesk><OpsConsole/></StaffDesk>{subscriptionScreens(process.env) && <StaffSubscriptions/>}</>;
}
