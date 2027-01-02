import { MakerQueuePage } from '../../../components/order';
import { MakerTrustPanel } from '../../../components/plan05/Trust';
import { Share } from '../../../components/plan05/Share';
import { PlanManager } from '../../../components/plan06-manage/PlanManager';
import { subscriptionScreens } from '../../../lib/subscription-flag';

export default function Page() {
  return <><MakerQueuePage/><MakerTrustPanel/><Share/>{subscriptionScreens(process.env) && <PlanManager/>}</>;
}
