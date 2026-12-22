import { describe, expect, it } from 'vitest';
import { lifetimeSchedule, normalizeOfferState, selectLifetimeTier, type LifetimeTier } from '../lifetime-offer';

const tiers: LifetimeTier[] = [300,500,1500,3000,5000].map(product_limit => ({
  product_limit, cashier_limit: 2, price_kobo: product_limit * 101, care_fee_kobo: 1000, ai_monthly_cap: null,
}));

describe('lifetime offer contract', () => {
  it('normalizes state and excludes every other state', () => {
    expect(normalizeOfferState('  KaDuNa  ')).toBe('kaduna');
    expect(normalizeOfferState(' KANO ')).toBe('kano');
    expect(normalizeOfferState('Lagos')).toBeNull();
  });
  it('selects the first tier that fits product types, not quantities', () => {
    expect(selectLifetimeTier(tiers, 0)?.product_limit).toBe(300);
    expect(selectLifetimeTier(tiers, 1)?.product_limit).toBe(300);
    expect(selectLifetimeTier(tiers, 100)?.product_limit).toBe(300);
    expect(selectLifetimeTier(tiers, 101)?.product_limit).toBe(300);
    expect(selectLifetimeTier(tiers, 301)?.product_limit).toBe(500);
    expect(selectLifetimeTier(tiers, 5001)).toBeNull();
  });
  it('puts every rounding remainder in the last instalment', () => {
    const schedule = lifetimeSchedule(10000001,4,new Date('2026-12-16T00:00:00Z'));
    expect(schedule.map(item => item.amount_kobo)).toEqual([2500000,2500000,2500000,2500001]);
    expect(schedule.map(item => item.due_at.slice(0,10))).toEqual(['2026-12-16','2027-01-16','2027-02-16','2027-03-16']);
  });
});
