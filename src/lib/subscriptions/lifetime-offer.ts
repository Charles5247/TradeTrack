export const LIFETIME_TERMS_VERSION = '2026-12-16';

export const LIFETIME_TERMS = 'One business, non-transferable. Lifetime means the life of the Trackasuwa product. Plan product and cashier limits apply. AI has monthly limits and is not included up to 500 products. A yearly cloud and support fee applies from year two. New custom features and future modules are billed separately. Lifetime access starts only after full payment.';

export interface LifetimeTier {
  product_limit: number;
  cashier_limit: number;
  price_kobo: number;
  care_fee_kobo: number;
  ai_monthly_cap: number | null;
}

export function normalizeOfferState(value: string | null | undefined): 'kano' | 'kaduna' | null {
  const normalized = value?.trim().replace(/\s+/g, ' ').toLowerCase();
  return normalized === 'kano' || normalized === 'kaduna' ? normalized : null;
}

export function selectLifetimeTier(tiers: LifetimeTier[], productCount: number): LifetimeTier | null {
  if (!Number.isInteger(productCount) || productCount < 101) return null;
  return [...tiers].sort((a, b) => a.product_limit - b.product_limit)
    .find(tier => tier.product_limit >= productCount) ?? null;
}

export function lifetimeSchedule(totalKobo: number, count: number, acceptedAt: Date): { sequence: number; amount_kobo: number; due_at: string }[] {
  if (!Number.isSafeInteger(totalKobo) || totalKobo <= 0 || ![1, 2, 4].includes(count) || Number.isNaN(acceptedAt.getTime())) {
    throw new Error('Invalid lifetime payment schedule');
  }
  const regular = Math.floor(totalKobo / count);
  return Array.from({ length: count }, (_, index) => {
    const due = new Date(acceptedAt);
    due.setUTCMonth(due.getUTCMonth() + index);
    return { sequence: index + 1, amount_kobo: index === count - 1 ? totalKobo - regular * (count - 1) : regular, due_at: due.toISOString() };
  });
}

export function lifetimeOfferEnabled(): boolean {
  return process.env.LIFETIME_OFFER_ENABLED === 'true';
}

