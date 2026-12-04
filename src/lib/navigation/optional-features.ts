export const OPTIONAL_FEATURES = ['warehouseMemos', 'warehouses', 'transfers'] as const;
export type OptionalFeature = (typeof OPTIONAL_FEATURES)[number];

export type FeatureUsage = { feature_key: OptionalFeature; last_used_at: string; keep_visible: boolean };

const routes: Record<OptionalFeature, string> = {
  warehouseMemos: '/warehouse-memos',
  warehouses: '/warehouses',
  transfers: '/transfers',
};

export function featureForPath(pathname: string | null): OptionalFeature | null {
  return OPTIONAL_FEATURES.find(key => pathname === routes[key] || pathname?.startsWith(`${routes[key]}/`)) ?? null;
}

export function isFeatureHidden(usage: FeatureUsage | undefined, now = Date.now()): boolean {
  if (!usage || usage.keep_visible) return false;
  const lastUsed = Date.parse(usage.last_used_at);
  return Number.isFinite(lastUsed) && now - lastUsed >= 100 * 24 * 60 * 60 * 1000;
}
