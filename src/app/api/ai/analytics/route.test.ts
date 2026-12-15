import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PLAN_ORDER } from '@/lib/ai/entitlement';

const mock = vi.hoisted(() => ({
  context: vi.fn(),
  rpc: vi.fn(),
  from: vi.fn(),
  provider: vi.fn(),
}));

vi.mock('@/lib/auth/api-context', () => ({ apiContext: mock.context }));
vi.mock('@/lib/ai/provider', () => ({ getAIProvider: mock.provider }));

import { GET } from '@/app/api/ai/analytics/route';

const WH_ID = '11111111-1111-4111-8111-111111111111';

function setupTables(overrides: Record<string, unknown[]> = {}) {
  const dataByTable: Record<string, unknown[]> = {
    warehouses: [{ id: WH_ID, name: 'Main Store', is_main: true }],
    products: [{ id: 'p-1', name: 'Rice', sku: 'RICE', cost_price: 500, status: 'active' }],
    inventory: [{ id: 'i-1', product_id: 'p-1', warehouse_id: WH_ID, quantity: 3, min_stock_level: 5 }],
    sales: [
      {
        id: 's-1',
        warehouse_id: WH_ID,
        subtotal: 2000,
        discount: 0,
        tax: 0,
        total: 2000,
        amount_paid: 2000,
        change_amount: 0,
        payment_method: 'cash',
        status: 'completed',
        created_at: new Date().toISOString(),
        sale_items: [{ product_id: 'p-1', quantity: 2, unit_price: 1000, cost_price: 500, total: 2000 }],
      },
    ],
    financial_reversals: [],
    ...overrides,
  };

  const eqCalls: Array<[string, string, string]> = [];
  mock.from.mockImplementation((table: string) => {
    const chain = {
      select: vi.fn(),
      eq: vi.fn((col: string, val: string) => {
        eqCalls.push([table, col, val]);
        return chain;
      }),
      order: vi.fn(),
      range: vi.fn().mockResolvedValue({ data: dataByTable[table] ?? [], error: null }),
    };
    chain.select.mockReturnValue(chain);
    chain.order.mockReturnValue(chain);
    return chain;
  });
  return eqCalls;
}

beforeEach(() => {
  vi.resetAllMocks();
  mock.context.mockResolvedValue({
    db: { rpc: mock.rpc, from: mock.from },
    org: 'org-1',
    profile: { id: 'owner-1', organization_id: 'org-1', role: 'business_owner', status: 'active' },
  });
  mock.rpc.mockResolvedValue({
    data: { active: true, plan_id: PLAN_ORDER[2], server_time: '2026-12-15T10:00:00Z' },
    error: null,
  });
});

describe('GET /api/ai/analytics', () => {
  it('blocks cross-origin requests and non-owners', async () => {
    const crossOrigin = await GET(
      new Request('http://localhost/api/ai/analytics?preset=7d', {
        headers: { Origin: 'https://foreign.example', Host: 'localhost' },
      }),
    );
    expect(crossOrigin.status).toBe(403);
    expect(crossOrigin.headers.get('Cache-Control')).toBe('private, no-store');
    expect(mock.context).not.toHaveBeenCalled();

    mock.context.mockRejectedValueOnce(new Error('Permission denied'));
    const nonOwner = await GET(new Request('http://localhost/api/ai/analytics?preset=7d'));
    expect(nonOwner.status).toBe(403);
    expect(mock.context).toHaveBeenCalledWith(['business_owner']);
  });

  it('rejects account switches and unentitled plans', async () => {
    const switched = await GET(
      new Request('http://localhost/api/ai/analytics', {
        headers: { 'X-Track-Expected-Organization': 'other-org' },
      }),
    );
    expect(switched.status).toBe(409);
    expect((await switched.json()).code).toBe('ACCOUNT_CHANGED');

    mock.rpc.mockResolvedValueOnce({
      data: { active: true, plan_id: PLAN_ORDER[0], server_time: '2026-12-15T10:00:00Z' },
      error: null,
    });
    const unentitled = await GET(new Request('http://localhost/api/ai/analytics'));
    expect(unentitled.status).toBe(403);
    expect((await unentitled.json()).code).toBe('AI_ENTITLEMENT_REQUIRED');
  });

  it('rejects invalid custom date ranges with 400', async () => {
    const missingDates = await GET(new Request('http://localhost/api/ai/analytics?preset=custom'));
    expect(missingDates.status).toBe(400);

    const over366 = await GET(
      new Request('http://localhost/api/ai/analytics?preset=custom&from=2025-01-01&to=2026-12-15'),
    );
    expect(over366.status).toBe(400);
  });

  it('returns deterministic scoped analytics with zero AI provider calls', async () => {
    const eqCalls = setupTables();

    const res = await GET(
      new Request(`http://localhost/api/ai/analytics?preset=7d&warehouseId=${WH_ID}`),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(mock.provider).not.toHaveBeenCalled();

    const body = await res.json();
    expect(body.kpis.netRevenue).toBe(2000);
    expect(body.kpis.grossProfit).toBe(1000);
    expect(body.kpis.grossMarginPercent).toBe(50);
    expect(body.kpis.costCoveragePercent).toBe(100);
    expect(body.kpis.lowStockCount).toBe(1);
    expect(body.dailySeries).toHaveLength(7);

    // Every table query must be pinned to the server-derived org
    expect(eqCalls).toHaveLength(5);
    expect(eqCalls.every(([, col, val]) => col === 'organization_id' && val === 'org-1')).toBe(true);
  });
});
