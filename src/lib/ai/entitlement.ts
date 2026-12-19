// Exact catalog identities from migration 010; legacy plan names confer no tier.
export const PLAN_ORDER = [
 'b1000000-0000-0000-0000-000000000001',
 'b2000000-0000-0000-0000-000000000002',
 'b3000000-0000-0000-0000-000000000003',
 'b4000000-0000-0000-0000-000000000004',
 'b5000000-0000-0000-0000-000000000005',
];
// Explicit pioneer exception. Keep in sync with the guarded database access migration.
export const THRIVE_WELL_PIONEER_ORG_ID = '461a56a3-86f0-4385-bc17-c2d0e3694ffa';
export function hasAIEntitlement(state: { active: boolean; organization_id?: string | null; plan_id?: string | null; trial_ends_at?: string | null; server_time: string }) {
  if (!state.active) return false;
  const serverTime=Date.parse(state.server_time);
  if (!Number.isFinite(serverTime)) return false;
  return state.organization_id === THRIVE_WELL_PIONEER_ORG_ID ||
    (!!state.trial_ends_at && Date.parse(state.trial_ends_at)>serverTime) || PLAN_ORDER.indexOf(state.plan_id || '')>=2;
}
