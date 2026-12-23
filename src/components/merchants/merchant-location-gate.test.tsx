// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  user: { id: 'owner', organization_id: 'org', role: 'business_owner' },
  getSession: vi.fn(),
  existingState: null as string | null,
}));

vi.mock('@/store', () => ({
  useAuthStore: (pick: (value: { user: typeof state.user }) => unknown) => pick(state),
}));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({ auth: { getSession: state.getSession } }),
}));
vi.mock('@/components/ui/dialog', () => ({
  Dialog: ({ open, children }: { open: boolean; children: React.ReactNode }) => open ? <div role="dialog">{children}</div> : null,
  DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
  DialogDescription: ({ children }: { children: React.ReactNode }) => <p>{children}</p>,
}));

import { MerchantLocationGate } from './merchant-location-gate';

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  state.user = { id: 'owner', organization_id: 'org', role: 'business_owner' };
  state.existingState = null;
  state.getSession.mockReset().mockResolvedValue({
    data: { session: { access_token: 'test-token' } },
  });
  vi.stubGlobal('fetch', vi.fn().mockImplementation((_input: RequestInfo | URL, init?: RequestInit) => ({
    ok: true,
    json: async () => init?.method === 'POST'
      ? { required: false }
      : { required: true, state: state.existingState },
  })));
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
});

async function mount() {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => { root.render(<MerchantLocationGate><p>Dashboard content</p></MerchantLocationGate>); });
  return { host, root, cleanup: async () => { await act(async () => root.unmount()); host.remove(); } };
}

it('blocks the owner until a missing business state is saved', async () => {
  const view = await mount();
  expect(view.host.querySelector('[role="dialog"]')).not.toBeNull();
  expect(view.host.textContent).toContain('business location, not your personal location');

  await act(async () => {
    const select = view.host.querySelector('select')!;
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(select, 'Kaduna');
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await act(async () => {
    view.host.querySelector('button')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  expect(fetch).toHaveBeenCalledWith('/api/merchants/location', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ state: 'Kaduna' }),
  }));
  expect(view.host.querySelector('[role="dialog"]')).toBeNull();
  expect(view.host.textContent).toContain('Dashboard content');
  await view.cleanup();
});

it('keeps offline dashboard access available without making a location request', async () => {
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
  const view = await mount();
  expect(view.host.textContent).toContain('Dashboard content');
  expect(fetch).not.toHaveBeenCalled();
  await view.cleanup();
});

it('preselects the state already on file so the owner can confirm it', async () => {
  state.existingState = 'Kaduna';
  const view = await mount();
  expect((view.host.querySelector('select') as HTMLSelectElement).value).toBe('Kaduna');
  await view.cleanup();
});
