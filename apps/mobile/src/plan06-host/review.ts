import type { MakerPlanProps } from '../plan06/MakerPlanStatus';

type Policy = NonNullable<MakerPlanProps['policy']>;
export type PlanReview = {
  distribution: NonNullable<MakerPlanProps['distribution']>;
  /** Each subscription action is reviewed on its own. Showing a statement also needs the price decision. */
  policy: Policy & { statement: boolean; prices: boolean };
};

/**
 * The human-approved decision for this exact build, storefront and program.
 * There is none: docs/delivery/qa/p06-store/README.md blocks every row. While
 * this is null the app makes no subscription request and shows nothing. Change
 * it only with the dated Plan 07 sign-off that matrix asks for.
 */
export const reviewedPlan: PlanReview | null = null;
