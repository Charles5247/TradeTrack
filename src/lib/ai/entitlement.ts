// Exact catalog identities from migrations 010, 20261206180000, and 20261216120000;
// legacy plan names confer no tier.
export const PLAN_ORDER = [
  'b1000000-0000-0000-0000-000000000001',
  'b2000000-0000-0000-0000-000000000002',
  'b3000000-0000-0000-0000-000000000003',
  'b4000000-0000-0000-0000-000000000004',
  'b5000000-0000-0000-0000-000000000005',
];

// Explicit pioneer exception. Keep in sync with the guarded database access migration.
export const THRIVE_WELL_PIONEER_ORG_ID = '461a56a3-86f0-4385-bc17-c2d0e3694ffa';

export const LIVE_BUSINESS_PLAN_ID = 'c3d4e5f6-a7b8-9012-cdef-123456789012';
export const CUSTOM_AGREEMENT_PLAN_ID = 'b6000000-0000-0000-0000-000000000006';

export const ELIGIBLE_AI_PLAN_IDS = new Set<string>([
  PLAN_ORDER[2], // Growth
  PLAN_ORDER[3], // Business (seed)
  PLAN_ORDER[4], // Enterprise
  LIVE_BUSINESS_PLAN_ID,
  CUSTOM_AGREEMENT_PLAN_ID,
]);

export interface AIEntitlementState {
  active: boolean;
  organization_id?: string | null;
  plan_id?: string | null;
  trial_ends_at?: string | null;
  valid_until?: string | null;
  billing_cycle?: string | null;
  ai_monthly_cap?: number | null;
  server_time: string;
}

/**
 * Checks whether a subscription's valid_until timestamp (including Postgres 'infinity'
 * for active lifetime purchases) is strictly after server_time.
 */
export function isValidUntilActive(
  validUntil: string | null | undefined,
  serverTime: string,
  billingCycle?: string | null,
): boolean {
  if (!validUntil || !serverTime) return false;
  const serverMs = Date.parse(serverTime);
  if (!Number.isFinite(serverMs)) return false;

  const trimmed = validUntil.trim().toLowerCase();
  if (trimmed === 'infinity') {
    return billingCycle == null || billingCycle === 'lifetime';
  }

  const untilMs = Date.parse(validUntil);
  return Number.isFinite(untilMs) && untilMs > serverMs;
}

/**
 * Authoritative client/route parity check for AI assistant eligibility.
 * Keeps Starter, Small/Mini, Lite, and Free plans excluded unless in an active trial,
 * an eligible lifetime tier, or the guarded pioneer grant.
 */
export function hasAIEntitlement(state: AIEntitlementState): boolean {
  if (!state.active) return false;
  const serverTime = Date.parse(state.server_time);
  if (!Number.isFinite(serverTime)) return false;

  if (state.organization_id === THRIVE_WELL_PIONEER_ORG_ID) {
    return true;
  }

  if (state.trial_ends_at && Date.parse(state.trial_ends_at) > serverTime) {
    return true;
  }

  const planEligible = Boolean(state.plan_id && ELIGIBLE_AI_PLAN_IDS.has(state.plan_id));
  if (state.billing_cycle === 'lifetime') {
    return planEligible || (typeof state.ai_monthly_cap === 'number' && state.ai_monthly_cap > 0);
  }

  return planEligible;
}
