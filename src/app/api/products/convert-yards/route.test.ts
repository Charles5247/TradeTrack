import { NextRequest } from 'next/server';
import { beforeEach, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({
  role: 'business_owner', organization: '10000000-0000-0000-0000-000000000001',
  productOrganization: '10000000-0000-0000-0000-000000000001',
  existing: null as null | { operation_id: string; new_product_id: string; actor_id: string },
  rpc: vi.fn(),
}));
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({
  auth: { getUser: async () => ({ data: { user: { id: '20000000-0000-0000-0000-000000000001' } }, error: null }) },
  from: (table: string) => {
    const result = table === 'users' ? { organization_id: mock.organization, role: mock.role, status: 'active' }
      : table === 'products' ? { id: productId, organization_id: mock.productOrganization,
        sku: 'LACE-1', stock_unit: 'yard', status: 'active' }
      : table === 'product_yard_conversions' ? mock.existing : null;
    const query = { eq: () => query, select: () => query,
      single: async () => ({ data: result, error: null }),
      maybeSingle: async () => ({ data: result, error: null }),
      order: async () => ({ data: [{ warehouse_id: '30000000-0000-0000-0000-000000000001', quantity: 5 }], error: null }) };
    return query;
  },
  rpc: mock.rpc,
}) }));
import { POST } from './route';

const productId = '40000000-0000-0000-0000-000000000001';
const operationId = '50000000-0000-4000-8000-000000000001';
const request = () => new NextRequest('https://example.com/api/products/convert-yards', {
  method: 'POST', headers: { authorization: 'Bearer owner-token' },
  body: JSON.stringify({ productId, operationId, devicesSynced: true }),
});

beforeEach(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-only';
  mock.role = 'business_owner';
  mock.organization = '10000000-0000-0000-0000-000000000001';
  mock.productOrganization = mock.organization;
  mock.existing = null;
  mock.rpc.mockReset().mockResolvedValue({ data: '60000000-0000-0000-0000-000000000001', error: null });
});

it('refuses staff and foreign-tenant conversions before invoking the stock RPC', async () => {
  mock.role = 'cashier';
  expect((await POST(request())).status).toBe(403);
  mock.role = 'business_owner';
  mock.productOrganization = '70000000-0000-0000-0000-000000000001';
  expect((await POST(request())).status).toBe(404);
  expect(mock.rpc).not.toHaveBeenCalled();
});

it('passes a server stock snapshot to the guarded conversion and returns its replacement', async () => {
  const response = await POST(request());
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ replacementId: '60000000-0000-0000-0000-000000000001' });
  expect(mock.rpc).toHaveBeenCalledWith('convert_yard_product_to_half_yard', expect.objectContaining({
    p_old_product_id: productId, p_operation_id: operationId,
    p_expected_inventory: [{ warehouse_id: '30000000-0000-0000-0000-000000000001', quantity: 5 }],
  }));
});

it('returns the same replacement after a lost response without converting twice', async () => {
  mock.existing = { operation_id: operationId, new_product_id: '60000000-0000-0000-0000-000000000001',
    actor_id: '20000000-0000-0000-0000-000000000001' };
  expect(await (await POST(request())).json()).toEqual({ replacementId: mock.existing.new_product_id });
  expect(mock.rpc).not.toHaveBeenCalled();
});
