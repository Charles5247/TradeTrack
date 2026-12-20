// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  user: { id: 'u1', organization_id: 'org1', role: 'cashier', status: 'active', must_change_password: false },
  pathname: '/dashboard',
  getSession: vi.fn(),
}));
vi.mock('@/store', () => ({ useAuthStore: (pick: (value: { user: typeof state.user }) => unknown) => pick(state) }));
vi.mock('next/navigation', () => ({ usePathname: () => state.pathname }));
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({ auth: { getSession: state.getSession } }) }));
vi.mock('@/components/ui/dialog', () => ({
  Dialog: ({ open, children }: { open: boolean; children: React.ReactNode }) => open ? <div role="dialog">{children}</div> : null,
  DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
  DialogDescription: ({ children }: { children: React.ReactNode }) => <p>{children}</p>,
}));
import { LifetimeOfferPoster } from './lifetime-offer-poster';

const available = { available: true, state: 'kaduna', productCount: 200, closesAt: '2027-01-12T00:00:00+01:00',
  termsVersion: 'test', instalments: 4, tiers: [{ product_limit: 300, cashier_limit: 2,
    price_kobo: 10000000, care_fee_kobo: 1000000, ai_monthly_cap: 0 }] };

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  window.sessionStorage.clear();
  state.user = { id: 'u1', organization_id: 'org1', role: 'cashier', status: 'active', must_change_password: false };
  state.pathname = '/dashboard';
  state.getSession.mockReset().mockResolvedValue({ data: { session: { access_token: 'test-token' } } });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => available }));
});

async function mount() {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => { root.render(<LifetimeOfferPoster />); });
  return { host, root, cleanup: async () => { await act(async () => root.unmount()); host.remove(); } };
}

it('shows Kaduna terms to cashier without a checkout action on each app load', async () => {
  const first = await mount();
  expect(first.host.textContent).toContain('Smarter shop. Pay small small.');
  expect(first.host.textContent).toContain('4 × ₦25,000');
  expect(first.host.textContent).toContain('Ask your business owner');
  expect(first.host.textContent).toContain('11 January 2027');
  expect(first.host.querySelector('a[href="/subscriptions"]')).toBeNull();
  await first.cleanup();
  const second = await mount();
  expect(second.host.querySelector('[role="dialog"]')).not.toBeNull();
  expect(fetch).toHaveBeenCalledTimes(2);
  await second.cleanup();
});

it('offers a lifetime tier even to a shop with one product', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true,
    json: async () => ({ ...available, productCount: 1 }) }));
  const view = await mount();
  expect(view.host.textContent).toContain('101–300');
  expect(view.host.textContent).toContain('Smallest fit today');
  await view.cleanup();
});

it('shows the owner a billing link and hides unavailable offers', async () => {
  state.user.role = 'business_owner';
  const first = await mount();
  expect(first.host.querySelector('a[href="/subscriptions"]')).not.toBeNull();
  await first.cleanup();
  window.sessionStorage.clear();
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ available: false }) }));
  const second = await mount();
  expect(second.host.querySelector('[role="dialog"]')).toBeNull();
  await second.cleanup();
});

it('shows a private offer only with its server-provided prices and no checkout action', async () => {
  state.user.role = 'business_owner';
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({
    available: true, kind: 'private', closesAt: '2027-01-12T00:00:00+01:00',
    monthlyKobo: 4500000, splitInitialKobo: 20000000, splitMonthlyKobo: 2000000,
    splitProductLimit: 500, fullInitialKobo: 120000000, fullInstalments: 4,
    fullProductLimit: 1500, fullYearlyCareKobo: 6000000,
  }) }));
  const view = await mount();
  expect(view.host.textContent).toContain('Your Founding Merchant Offer');
  expect(view.host.textContent).toContain('Stay Monthly');
  expect(view.host.textContent).toContain('Split Plan');
  expect(view.host.textContent).toContain('Full Lifetime');
  expect(view.host.querySelector('a[href="/subscriptions"]')).toBeNull();
  expect(view.host.querySelector('a[href^="mailto:"]')).not.toBeNull();
  await view.cleanup();
});

it('does not fetch during checkout or for a platform owner', async () => {
  state.pathname = '/pos';
  const checkout = await mount();
  await checkout.cleanup();
  state.pathname = '/dashboard';
  state.user.role = 'platform_owner';
  const platform = await mount();
  await platform.cleanup();
  expect(fetch).not.toHaveBeenCalled();
});
