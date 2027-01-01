import { Subscriptions } from '@sah/contracts';
import { useLayoutEffect, useMemo, useState } from 'react';
import { AppState, Platform } from 'react-native';
import { SANDBOX_POLL_MS } from '../config';

type Distribution = {
  channel: 'app-store' | 'google-play';
  region: string;
  program: string;
  appVersion: string;
};

// The host must supply a trusted, independently reviewed decision for this build.
// No default permission, store policy table, credential or transport lives here.
export type MakerPlanProps = {
  distribution: Distribution | null;
  policy: (Distribution & {
    platform: 'ios' | 'android';
    marketId: string;
    status: boolean;
    benefits: boolean;
    expiresAtMs: number;
  }) | null;
  session: {
    scope: symbol;
    personId: string;
    owner: Subscriptions.Maker;
    expiresAtMs: number;
  } | null;
  online: boolean;
  loadSummary: (owner: Subscriptions.Maker) => Promise<Subscriptions.Summary>;
};

function reviewed({ distribution: build, policy, session, online }: MakerPlanProps) {
  if (online !== true || !build || !policy || !session || policy.status !== true
    || typeof session.scope !== 'symbol' || session.personId !== session.owner?.actorId
    || !Number.isSafeInteger(session.expiresAtMs) || !Number.isSafeInteger(policy.expiresAtMs)) return false;
  const channel = Platform.OS === 'ios' ? 'app-store' : Platform.OS === 'android' ? 'google-play' : null;
  return channel !== null && build.channel === channel && policy.channel === channel && policy.platform === Platform.OS
    && policy.marketId === session.owner?.marketId && policy.region === build.region
    && typeof build.region === 'string' && /^[A-Z]{2}$/.test(build.region) && !['XX', 'ZZ'].includes(build.region)
    && typeof build.program === 'string' && /^[\w.-]+$/.test(build.program) && !/^unknown$/i.test(build.program)
    && policy.program === build.program && typeof build.appVersion === 'string' && /^\d[\w.+-]*$/.test(build.appVersion)
    && policy.appVersion === build.appVersion;
}

function useForeground() {
  const [state, setState] = useState({ active: AppState.currentState === 'active', revision: 0 });
  useLayoutEffect(() => {
    const subscription = AppState.addEventListener('change', next => {
      const active = next === 'active';
      // Keep the transition even when background and resume are batched together.
      setState(previous => previous.active === active ? previous : { active, revision: previous.revision + 1 });
    });
    return () => subscription.remove();
  }, []);
  return state;
}

type Snapshot = {
  status: 'review' | 'basic' | 'paid' | 'grace' | 'grant';
  benefits: Subscriptions.Summary['benefits'];
  coverage: { end: string; timezone: string } | null;
  renewal: boolean;
};

function project(s: Subscriptions.Summary, showBenefits: boolean): Snapshot {
  const uncertain = s.plan === 'review' || s.awaitingInvoice || s.invoice?.review
    || s.invoice?.status === 'pending' || s.renewal?.pendingReconciliation;
  if (uncertain || !s.period || !s.invoice) {
    return { status: uncertain ? 'review' : 'basic', benefits: [], coverage: null, renewal: false };
  }
  return {
    status: s.period.kind, coverage: { end: s.period.endsAt, timezone: s.invoice.timezone },
    renewal: s.renewal !== null, benefits: showBenefits ? s.benefits : [],
  };
}

function sameOwner(a: Subscriptions.Maker, b: Subscriptions.Maker) {
  return a.actorId === b.actorId && a.makerId === b.makerId && a.marketId === b.marketId && a.currency === b.currency;
}

export function useMakerPlan(props: MakerPlanProps) {
  const { session, policy, distribution, loadSummary } = props;
  const foreground = useForeground();
  const enabled = foreground.active && reviewed(props);
  const scope = session?.scope;
  const { actorId, makerId, marketId, currency } = session?.owner ?? {};
  const request = useMemo(() => {
    if (!enabled || !session || !policy) return null;
    const owner = Subscriptions.Maker.safeParse(session.owner);
    if (!owner.success || !sameOwner(owner.data, session.owner)) return null;
    return { owner: owner.data, loadSummary, benefits: policy.benefits === true,
      until: Math.min(session.expiresAtMs, policy.expiresAtMs) };
  }, [enabled, foreground.revision, scope, actorId, makerId, marketId, currency, loadSummary,
    session?.expiresAtMs, policy?.expiresAtMs, policy?.benefits, distribution?.channel,
    distribution?.region, distribution?.program, distribution?.appVersion]);
  const [current, setCurrent] = useState<{ request: typeof request; snapshot: Snapshot; until: number }>();

  useLayoutEffect(() => {
    setCurrent(undefined);
    if (!request) return;
    const { owner, loadSummary, until, benefits } = request;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      const started = Date.now();
      if (!live || started >= until) return;
      try {
        const reply = await loadSummary(owner);
        if (!live) return;
        const summary = Subscriptions.Summary.parse(reply);
        const asOf = Date.parse(summary.asOf);
        if (!sameOwner(summary.owner, owner) || asOf < started || asOf > Date.now()) return;
        const change = summary.period?.endsAt ?? (summary.invoice?.status === 'scheduled' ? summary.invoice.startsAt : null);
        const stop = Math.min(until, started + SANDBOX_POLL_MS, change ? Date.parse(change) : Infinity);
        if (Date.now() >= stop) return;
        setCurrent({ request, snapshot: project(summary, benefits), until: stop });
        timer = setTimeout(() => {
          setCurrent(undefined);
          void read();
        }, stop - Date.now());
      } catch {
        // A missing, rejected or malformed read cannot restore an earlier plan.
      }
    }
    void read();
    return () => { live = false; clearTimeout(timer); };
  }, [request]);

  return current && current.request === request && Date.now() < current.until ? current.snapshot : null;
}
