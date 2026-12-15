// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BusinessAnalyticsResponse } from '@/lib/ai/analytics-contract';

vi.mock('recharts', async () => {
  const actual = await vi.importActual<typeof import('recharts')>('recharts');
  return {
    ...actual,
    ResponsiveContainer: ({ children }: { children: React.ReactNode }) => (
      <div data-testid="recharts-container">{children}</div>
    ),
  };
});

import { AnalyticsCanvas } from './analytics-canvas';

const SAMPLE_ANALYTICS: BusinessAnalyticsResponse = {
  period: { from: '2026-12-09', to: '2026-12-15', label: 'Last 7 days', days: 7 },
  comparisonPeriod: { from: '2026-12-02', to: '2026-12-08' },
  warehouses: [
    { id: '11111111-1111-4111-8111-111111111111', name: 'Main Store', isMain: true },
    { id: '22222222-2222-4222-8222-222222222222', name: 'Annex', isMain: false },
  ],
  selectedWarehouseId: 'all',
  kpis: {
    netRevenue: 190000,
    grossSales: 195000,
    discountsTotal: 5000,
    reversalsCount: 1,
    reversalsTotal: 50000,
    transactionCount: 2,
    averageBasket: 95000,
    collectedAmount: 170000,
    outstandingBalance: 20000,
    grossProfit: 32000,
    grossMarginPercent: 17.8,
    costedUnits: 3,
    uncostedUnits: 1,
    costCoveragePercent: 75,
    lowStockCount: 1,
    deltas: {
      netRevenuePercent: 25.4,
      transactionCountPercent: 10,
      grossProfitPercent: 14.2,
    },
  },
  dailySeries: [
    { date: '2026-12-14', label: 'Dec 14', netRevenue: 60000, transactions: 1, grossProfit: 12000 },
    { date: '2026-12-15', label: 'Dec 15', netRevenue: 130000, transactions: 1, grossProfit: 20000 },
  ],
  paymentMix: [
    { method: 'cash', amount: 130000, count: 1, sharePercent: 68.4 },
    { method: 'partial', amount: 60000, count: 1, sharePercent: 31.6 },
  ],
  topProducts: [
    { productId: 'p-rice', name: 'Mama Gold Rice 50kg', sku: 'RICE-50', unitsSold: 3, revenue: 180000, grossProfit: 32000 },
  ],
  slowProducts: [
    { productId: 'p-slow', name: 'Slow Kettle', sku: 'KET-1', stock: 12, unitsSold: 0, lastSoldAt: null },
  ],
  lowStockItems: [
    {
      productId: 'p-rice',
      warehouseId: '11111111-1111-4111-8111-111111111111',
      warehouseName: 'Main Store',
      name: 'Mama Gold Rice 50kg',
      sku: 'RICE-50',
      stock: 3,
      minStockLevel: 5,
      dailyUnits: 0.43,
      estimatedDaysLeft: 7,
    },
  ],
  limitations: ['Cancelled, refunded, and reversed sales are excluded from revenue and profit totals.'],
};

const SCOPE = { ownerId: 'owner-1', organizationId: 'org-1' };

describe('AnalyticsCanvas', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    vi.restoreAllMocks();
  });

  it('renders KPI cards, cost-coverage badge, drill-down links, tabs, and 1-tap Draft restock', async () => {
    const onFilterChange = vi.fn();
    const onDraftRestock = vi.fn();

    await act(async () => {
      root.render(
        <AnalyticsCanvas
          scope={SCOPE}
          filterState={{ type: 'analytics', preset: '7d', warehouseId: 'all', activeTab: 'low_stock' }}
          initialData={SAMPLE_ANALYTICS}
          isOnline={true}
          onFilterChange={onFilterChange}
          onDraftRestock={onDraftRestock}
        />,
      );
    });

    expect(host.querySelector('[data-testid="cost-coverage-badge"]')?.textContent).toContain('75.0% costed');
    expect(host.textContent).toContain('17.8% margin');
    expect(host.textContent).toContain('Mama Gold Rice 50kg');
    expect(host.querySelector('a[href="/reports"]')).not.toBeNull();
    expect(host.querySelector('a[href="/sales"]')).not.toBeNull();
    expect(host.querySelector('a[href="/inventory"]')).not.toBeNull();

    const restockBtn = Array.from(host.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Draft restock',
    );
    expect(restockBtn).toBeDefined();
    await act(async () => {
      restockBtn!.click();
    });

    expect(onDraftRestock).toHaveBeenCalledWith([
      {
        productId: 'p-rice',
        name: 'Mama Gold Rice 50kg',
        sku: 'RICE-50',
        warehouseId: '11111111-1111-4111-8111-111111111111',
        suggestedQty: 7,
      },
    ]);
  });

  it('calls GET /api/ai/analytics directly when filterState updates without burning AI tokens', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify(SAMPLE_ANALYTICS), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const onFilterChange = vi.fn();

    await act(async () => {
      root.render(
        <AnalyticsCanvas
          scope={SCOPE}
          filterState={{ type: 'analytics', preset: '7d', warehouseId: 'all', activeTab: 'top' }}
          initialData={SAMPLE_ANALYTICS}
          isOnline={true}
          onFilterChange={onFilterChange}
          onDraftRestock={vi.fn()}
        />,
      );
    });

    // Initial render with matching initialData should NOT trigger redundant fetch
    expect(fetchMock).not.toHaveBeenCalled();

    const btn30d = Array.from(host.querySelectorAll('button')).find((b) => b.textContent === '30d');
    await act(async () => {
      btn30d!.click();
    });
    expect(onFilterChange).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'analytics', preset: '30d' }),
    );

    await act(async () => {
      root.render(
        <AnalyticsCanvas
          scope={SCOPE}
          filterState={{ type: 'analytics', preset: '30d', warehouseId: 'all', activeTab: 'top' }}
          initialData={SAMPLE_ANALYTICS}
          isOnline={true}
          onFilterChange={onFilterChange}
          onDraftRestock={vi.fn()}
        />,
      );
    });

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/ai/analytics?preset=30d&warehouseId=all&compare=true',
      expect.objectContaining({
        method: 'GET',
        headers: {
          'X-Track-Expected-Owner': SCOPE.ownerId,
          'X-Track-Expected-Organization': SCOPE.organizationId,
        },
      }),
    );
  });
});
