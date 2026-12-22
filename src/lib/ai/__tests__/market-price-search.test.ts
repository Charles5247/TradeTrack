import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PLAN_ORDER } from '@/lib/ai/entitlement';

vi.mock('server-only', () => ({}));

const mock = vi.hoisted(() => ({
  apiContext: vi.fn(),
  rpc: vi.fn(),
  from: vi.fn(),
}));

vi.mock('@/lib/auth/api-context', () => ({ apiContext: mock.apiContext }));

import {
  buildPublicPriceQuery,
  computeStoreAverageMarginPercent,
  searchMarketPricesBatch,
} from '@/lib/ai/market-price-search';
import { POST as marketPricesPost } from '@/app/api/ai/market-prices/route';

const ORG = '10000000-0000-0000-0000-000000000001';
const OWNER = '20000000-0000-0000-0000-000000000001';

function makeDb(products: Array<{ selling_price: number; cost_price: number; medical_stock_managed?: boolean }> = []) {
  const chain = {
    select: () => chain,
    eq: () => chain,
    gt: () => chain,
    gte: () => chain,
    limit: async () => ({ data: products, error: null }),
  };
  return {
    from: vi.fn(() => chain),
    rpc: mock.rpc,
  } as never;
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, 'info').mockImplementation(() => {});
  mock.rpc.mockImplementation(async (name: string) => {
    if (name === 'verify_business_subscription') {
      return {
        data: { organization_id: ORG, active: true, plan_id: PLAN_ORDER[2], server_time: '2026-12-17T10:00:00Z' },
        error: null,
      };
    }
    if (name === 'check_ai_usage_quota') {
      return { data: { allowed: true, hourlyCount: 1, hourlyLimit: 30 }, error: null };
    }
    if (name === 'record_ai_agent_run') {
      return { data: 'run-mp-1', error: null };
    }
    return { data: null, error: null };
  });
  mock.apiContext.mockResolvedValue({
    db: makeDb([{ selling_price: 1200, cost_price: 900 }]),
    org: ORG,
    profile: { id: OWNER, organization_id: ORG, role: 'business_owner', status: 'active' },
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('market-price-search privacy and 3-tier fallback', () => {
  it('strips buying costs, suppliers, invoice IDs, emails, and phones from public search queries while keeping pack size', () => {
    const query = buildPublicPriceQuery(
      {
        clientKey: 'row-1',
        name: 'Royal Stallion Rice cost 42000 supplier Alhaji Musa 0803 123 4567 owner@shop.ng',
        brand: 'Royal Stallion',
        packSize: '50kg',
        stockUnit: 'bag',
      },
      { state: 'Lagos', city: 'Ikeja' },
    );

    expect(query).toContain('Royal Stallion');
    expect(query).toContain('50kg');
    expect(query).toContain('bag');
    expect(query).toContain('Ikeja');
    expect(query).toContain('Lagos');
    expect(query).toContain('NGN');
    expect(query).not.toContain('42000');
    expect(query).not.toContain('0803');
    expect(query).not.toContain('owner@shop.ng');
    expect(query.toLowerCase()).not.toContain('supplier');
    expect(query.toLowerCase()).not.toContain('cost');
    expect(query).not.toContain('Alhaji');
    expect(query).not.toContain('Musa');
  });

  it('strips multi-word supplier, bought-from, parenthetical, and invoice ref clauses from product names', () => {
    const cases = [
      'Peak Milk tin 400g cost 1,850 supplier Alhaji Musa 08031234567 invoice INV-77',
      'Peak Milk tin 400g bought from Alhaji Musa',
      'Peak Milk tin 400g (supplier: Dangote Wholesale Ltd) ref INV-77',
    ];
    for (const name of cases) {
      const q = buildPublicPriceQuery(
        { clientKey: 'c1', name, stockUnit: 'tin' },
        { state: 'Lagos', city: 'Ikeja' },
      );
      expect(q).toBe('Peak Milk tin 400g tin Ikeja Lagos NGN');
      expect(q).not.toMatch(/Musa|Alhaji|Dangote|Wholesale|INV-77|1,850|08031234567/i);
    }
  });

  it('computes storeAverageMarginPercent strictly locally and never transmits it externally', async () => {
    const db = makeDb([
      { selling_price: 1000, cost_price: 750, medical_stock_managed: false }, // 25% margin
      { selling_price: 2000, cost_price: 1500, medical_stock_managed: false }, // 25% margin
      { selling_price: 5000, cost_price: 1000, medical_stock_managed: true }, // excluded medical
    ]);

    const margin = await computeStoreAverageMarginPercent(db, ORG);
    expect(margin).toBe(25);

    vi.stubEnv('TAVILY_API_KEY', 'test-tavily-key');
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        results: [
          {
            title: 'Golden Penny Spaghetti 500g Pack - Lagos',
            url: 'https://shop.example.ng/spaghetti-500g',
            content: 'Buy now for ₦1,250 in Lagos',
          },
          {
            title: 'Golden Penny Spaghetti 500g',
            url: 'https://market.example.ng/golden-penny',
            content: 'Retail price NGN 1,350',
          },
        ],
      }),
    );
    vi.stubGlobal('fetch', fetcher);

    const results = await searchMarketPricesBatch({
      db,
      organizationId: ORG,
      area: { state: 'Lagos', city: 'Ikeja' },
      items: [
        { clientKey: 'k1', name: 'Golden Penny Spaghetti', packSize: '500g', stockUnit: 'pack' },
      ],
    });

    expect(fetcher).toHaveBeenCalledTimes(1);
    const outboundPayload = String(fetcher.mock.calls[0][1]?.body ?? '');
    expect(outboundPayload).not.toContain(ORG);
    expect(outboundPayload).not.toContain('750');
    expect(outboundPayload).not.toContain('1500');
    expect(outboundPayload).not.toContain('25');

    expect(results[0]).toMatchObject({
      clientKey: 'k1',
      status: 'suggested',
      tierUsed: 'web_search',
      suggestedPriceNgn: 1300,
      rangeLowNgn: 1250,
      rangeHighNgn: 1350,
      storeAverageMarginPercent: 25,
    });
    expect(results[0].offers).toHaveLength(2);
  });

  it('degrades gracefully on 429/timeout to Tier 3 local_fallback without throwing', async () => {
    vi.stubEnv('GEMINI_API_KEY', 'synthetic-gemini-key');
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response('rate limited', { status: 429 }));
    vi.stubGlobal('fetch', fetcher);

    const db = makeDb([{ selling_price: 1000, cost_price: 800, medical_stock_managed: false }]);
    const results = await searchMarketPricesBatch({
      db,
      organizationId: ORG,
      area: { state: 'Kano' },
      items: [{ clientKey: 'k-rice', name: 'Mama Gold Rice', packSize: '50kg', stockUnit: 'bag' }],
    });

    expect(results[0]).toMatchObject({
      clientKey: 'k-rice',
      status: 'no_market_offer',
      tierUsed: 'local_fallback',
      suggestedPriceNgn: null,
      offers: [],
      storeAverageMarginPercent: 20,
    });
  });
});

describe('POST /api/ai/market-prices', () => {
  it('enforces origin, strict zero-cost schema, entitlement, and quota', async () => {
    const crossOrigin = await marketPricesPost(
      new Request('http://localhost/api/ai/market-prices', {
        method: 'POST',
        headers: { Origin: 'https://evil.example', Host: 'localhost' },
        body: JSON.stringify({}),
      }),
    );
    expect(crossOrigin.status).toBe(403);

    const withCost = await marketPricesPost(
      new Request('http://localhost/api/ai/market-prices', {
        method: 'POST',
        body: JSON.stringify({
          area: { state: 'Lagos' },
          items: [{ clientKey: '1', name: 'Rice', stockUnit: 'bag', costPrice: 40000 }],
        }),
      }),
    );
    expect(withCost.status).toBe(400);

    mock.rpc.mockImplementationOnce(async () => ({
      data: { organization_id: ORG, active: true, plan_id: PLAN_ORDER[0], server_time: '2026-12-17T10:00:00Z' },
      error: null,
    }));
    const unentitled = await marketPricesPost(
      new Request('http://localhost/api/ai/market-prices', {
        method: 'POST',
        body: JSON.stringify({
          area: { state: 'Lagos' },
          items: [{ clientKey: '1', name: 'Rice', stockUnit: 'bag' }],
        }),
      }),
    );
    expect(unentitled.status).toBe(403);

    mock.rpc.mockImplementation(async (name: string) => {
      if (name === 'verify_business_subscription') {
        return { data: { organization_id: ORG, active: true, plan_id: PLAN_ORDER[2], server_time: '2026-12-17T10:00:00Z' }, error: null };
      }
      if (name === 'check_ai_usage_quota') {
        return { data: { allowed: false, reason: 'Hourly market price limit reached.' }, error: null };
      }
      return { data: null, error: null };
    });
    const rateLimited = await marketPricesPost(
      new Request('http://localhost/api/ai/market-prices', {
        method: 'POST',
        body: JSON.stringify({
          area: { state: 'Lagos' },
          items: [{ clientKey: '1', name: 'Rice', stockUnit: 'bag' }],
        }),
      }),
    );
    expect(rateLimited.status).toBe(429);
  });

  it('returns batch market price results with Cache-Control: private, no-store', async () => {
    const res = await marketPricesPost(
      new Request('http://localhost/api/ai/market-prices', {
        method: 'POST',
        body: JSON.stringify({
          area: { state: 'Lagos', city: 'Ikeja' },
          items: [{ clientKey: 'row-0', name: 'Indomie Chicken', packSize: '70g', stockUnit: 'carton' }],
        }),
      }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    const json = await res.json();
    expect(json.results).toHaveLength(1);
    expect(json.results[0]).toMatchObject({
      clientKey: 'row-0',
      tierUsed: 'local_fallback',
      storeAverageMarginPercent: 25,
    });
  });
});
