import { beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  getUser: vi.fn(),
  from: vi.fn(),
  role: 'business_owner',
  state: null as string | null,
  updated: false,
}));

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({ auth: { getUser: mocks.getUser }, from: mocks.from }),
}));

import { GET, POST } from './route';

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://test.supabase.co');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-service-key');
  mocks.role = 'business_owner';
  mocks.state = null;
  mocks.updated = false;
  mocks.getUser.mockResolvedValue({ data: { user: { id: 'owner' } }, error: null });
  mocks.from.mockImplementation((table: string) => {
    let updating = false;
    const chain = {
      select: () => chain,
      update: () => { updating = true; mocks.updated = true; return chain; },
      eq: () => chain,
      is: () => chain,
      order: () => chain,
      limit: () => chain,
      single: async () => ({ data: { organization_id: 'own-org', role: mocks.role, status: 'active' }, error: null }),
      maybeSingle: async () => table === 'users'
        ? { data: { organization_id: 'own-org', role: mocks.role, status: 'active' }, error: null }
        : updating
          ? { data: mocks.updated ? { id: 'merchant' } : null, error: null }
          : { data: { id: 'merchant', state: mocks.state }, error: null },
    };
    return chain;
  });
});

const request = (path = '/api/merchants/location', method = 'GET', body?: string, authorized = true) =>
  new NextRequest(`https://trackasuwa.com${path}`, {
    method,
    headers: {
      ...(authorized ? { Authorization: 'Bearer session-token' } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body }),
  });

it('requires a missing business state and saves a validated state for its owner', async () => {
  const check = await GET(request());
  expect(await check.json()).toEqual({ required: true });

  const response = await POST(request('/api/merchants/location', 'POST', JSON.stringify({ state: 'kAdUnA' })));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ required: false });
  expect(mocks.from).toHaveBeenCalledWith('merchants');
});

it('does not let staff read or write the business location', async () => {
  mocks.role = 'cashier';
  expect((await GET(request())).status).toBe(403);
  expect((await POST(request('/api/merchants/location', 'POST', JSON.stringify({ state: 'Kaduna' })))).status).toBe(403);
  expect(mocks.from).not.toHaveBeenCalledWith('merchants');
});

it('rejects invalid states without changing the merchant record', async () => {
  const response = await POST(request('/api/merchants/location', 'POST', JSON.stringify({ state: 'Somewhere' })));
  expect(response.status).toBe(400);
  expect(mocks.from).not.toHaveBeenCalledWith('merchants');
});
