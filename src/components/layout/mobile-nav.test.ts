import { describe, expect, it } from 'vitest';
import { getMobileNavGroups, getNavGroupsForRole } from './nav-config';

describe('mobile navigation', () => {
  it('keeps daily merchant actions visible without duplicating menu links', () => {
    const desktop = getNavGroupsForRole('business_owner', 'pharmacy');
    const mobile = getMobileNavGroups(desktop, 'business_owner');
    expect(mobile[0].title).toBe('Quick access');
    expect(mobile[0].items.map(item => item.navKey)).toEqual(['dashboard', 'pos', 'products', 'expenses']);
    expect(mobile.flatMap(group => group.items.map(item => item.href)).sort())
      .toEqual(desktop.flatMap(group => group.items.map(item => item.href)).sort());
  });

  it('keeps platform navigation grouped and role filtered', () => {
    const desktop = getNavGroupsForRole('platform_owner');
    expect(getMobileNavGroups(desktop, 'platform_owner')).toEqual(desktop);
    expect(getMobileNavGroups(getNavGroupsForRole('cashier'), 'cashier')[0].items.map(item => item.navKey))
      .toEqual(['dashboard', 'pos']);
  });
});
