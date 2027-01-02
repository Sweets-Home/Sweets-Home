import { Subscriptions, type ApiClient, type OwnedMaker } from '@sah/contracts';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Platform } from 'react-native';
import { useApi, type Session } from '../api';
import { MakerPlanStatus, type MakerPlanProps } from '../plan06/MakerPlanStatus';
import { usePlanRead } from '../plan06/useMakerPlan';
import { MakerPlanStatement } from '../plan06-statement/MakerPlanStatement';
import { reviewedPlan, type PlanReview } from './review';

/** Read-only plan sections of the maker statement screen. Without a reviewed decision this does nothing at all. */
export function MakerPlan({ review = reviewedPlan }: { review?: PlanReview | null }) {
  const { client, market, scope, session } = useApi();
  if (!review || review.policy.status !== true || !session || !market || market.currency !== 'USD') return null;
  return <ReviewedPlan review={review} client={client} session={session} scope={scope} marketId={market.id} timezone={market.timezone} />;
}

function ReviewedPlan({ review, client, session, scope, marketId, timezone }: {
  review: PlanReview; client: ApiClient; session: Session; scope: symbol; marketId: string; timezone: string;
}) {
  const { distribution, policy } = review;
  const [found, setFound] = useState<{ scope: symbol; maker: OwnedMaker }>();
  // Do not even look up the maker for a review that cannot apply to this build.
  const applies = policy.marketId === marketId && policy.expiresAtMs > Date.now() && policy.appVersion === distribution.appVersion
    && policy.channel === (policy.platform === 'ios' ? 'app-store' : 'google-play') && policy.platform === Platform.OS;
  useEffect(() => {
    if (!applies) return;
    let live = true;
    client.ownedMaker().then(maker => { if (live) setFound({ scope, maker }); }, () => { /* No maker, no plan. */ });
    return () => { live = false; };
  }, [applies, client, scope]);

  const maker = applies && found?.scope === scope && found.maker.personId === session.personId && found.maker.marketId === marketId
    ? found.maker.id : null;
  // A sandbox session has no stated expiry. The review still limits it.
  const expiresAtMs = session.expiresAt === undefined ? policy.expiresAtMs : Date.parse(session.expiresAt);
  const bound = useMemo(() => maker === null ? null : { scope, personId: session.personId, expiresAtMs,
    owner: { actorId: session.personId, makerId: maker, marketId, currency: 'USD' as const } }, [maker, scope, session.personId, marketId, expiresAtMs]);
  const loadSummary = useCallback((owner: Subscriptions.Maker) => client.subscriptions.get(owner), [client]);
  const loadStatement = useCallback((owner: Subscriptions.Maker) => client.subscriptions.statement(owner), [client]);
  // There is no connectivity signal to trust. A failed read hides the plan instead.
  const shared: Omit<MakerPlanProps, 'loadSummary'> = { distribution, policy, session: bound, online: true };
  const allowed = { statement: policy.statement === true, prices: policy.prices === true };
  const statement = usePlanRead(shared, allowed.statement && allowed.prices, loadStatement, acceptStatement, true);

  return <>
    <MakerPlanStatus {...shared} loadSummary={loadSummary} />
    <MakerPlanStatement session={bound} timezone={timezone} online={statement !== null} allowed={allowed}
      read={statement && { scope, statement: statement.value, validUntilMs: statement.until }} />
  </>;
}

function acceptStatement(reply: unknown) {
  const value = Subscriptions.Statement.parse(reply);
  return { owner: value.owner, asOf: value.asOf, change: value.period?.endsAt ?? null, value };
}
