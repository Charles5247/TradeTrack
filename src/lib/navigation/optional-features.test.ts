import { describe, expect, it } from 'vitest';
import { featureForPath, isFeatureHidden } from './optional-features';

describe('optional merchant menu tools', () => {
  const now = Date.parse('2026-12-04T00:00:00Z');

  it('hides only after 100 full days and keeps unknown usage visible', () => {
    expect(isFeatureHidden(undefined, now)).toBe(false);
    expect(isFeatureHidden({ feature_key: 'transfers', last_used_at: new Date(now - 99 * 86400000).toISOString(), keep_visible: false }, now)).toBe(false);
    expect(isFeatureHidden({ feature_key: 'transfers', last_used_at: new Date(now - 100 * 86400000).toISOString(), keep_visible: false }, now)).toBe(true);
    expect(isFeatureHidden({ feature_key: 'transfers', last_used_at: new Date(now - 200 * 86400000).toISOString(), keep_visible: true }, now)).toBe(false);
  });

  it('tracks only optional warehouse routes', () => {
    expect(featureForPath('/warehouse-memos/123')).toBe('warehouseMemos');
    expect(featureForPath('/transfers')).toBe('transfers');
    expect(featureForPath('/pos')).toBeNull();
  });
});
