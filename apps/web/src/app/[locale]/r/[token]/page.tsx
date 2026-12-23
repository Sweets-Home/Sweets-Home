import { ReferralLanding } from '../../../../components/plan05/Share';

export const metadata = { referrer: 'no-referrer', robots: { index: false, follow: false } };
export const dynamic = 'force-dynamic';

export default async function Page({ params }: { params: Promise<{ token: string }> }) {
  return <ReferralLanding token={(await params).token}/>;
}
