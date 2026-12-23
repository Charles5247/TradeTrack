import { describe, expect, it, vi } from 'vitest';
import { computeBusinessAnalytics, getBusinessAnalytics } from '@/lib/ai/analytics-engine';

const WH_MAIN = '11111111-1111-4111-8111-111111111111';
const WH_BRANCH = '22222222-2222-4222-8222-222222222222';
const NOW = Date.parse('2026-12-15T12:00:00.000Z');

describe('analytics-engine', () => {
  it('excludes void/refund/return reversals while keeping vendor_payment_correction, caps collectedAmount, and computes costed-only gross margin', () => {
    const result = computeBusinessAnalytics(
      {
        warehouses: [
          { id: WH_MAIN, name: 'Main Store', is_main: true },
          { id: WH_BRANCH, name: 'Annex', is_main: false },
        ],
        products: [
          { id: 'p-rice', name: 'Mama Gold Rice 50kg', sku: 'RICE-50', cost_price: 50000, status: 'active' },
          { id: 'p-oil', name: 'Kings Oil 5L', sku: 'OIL-5L', cost_price: 0, status: 'active' },
          { id: 'p-slow', name: 'Slow Kettle', sku: 'KETTLE-1', cost_price: 4000, status: 'active' },
        ],
        inventory: [
          { id: 'inv-1', product_id: 'p-rice', warehouse_id: WH_MAIN, quantity: 3, min_stock_level: 5 },
          { id: 'inv-2', product_id: 'p-oil', warehouse_id: WH_MAIN, quantity: 20, min_stock_level: 4 },
          { id: 'inv-3', product_id: 'p-slow', warehouse_id: WH_MAIN, quantity: 12, min_stock_level: 2 },
        ],
        sales: [
          // Completed sale #1: cash tendered ₦150,000, change ₦20,000 => collected ₦130,000 (total ₦130,000).
          // Item 1: Rice qty 2, revenue 120,000, cost 50,000 * 2 = 100,000 => profit 20,000 (costed).
          // Item 2: Oil qty 1, revenue 10,000, no cost => uncosted!
          {
            id: 's-1',
            warehouse_id: WH_MAIN,
            subtotal: 130000,
            discount: 0,
            tax: 0,
            total: 130000,
            amount_paid: 150000,
            change_amount: 20000,
            payment_method: 'cash',
            status: 'completed',
            created_at: '2026-12-15T09:00:00.000Z',
            sale_items: [
              { product_id: 'p-rice', quantity: 2, unit_price: 60000, cost_price: 0, discount: 0, total: 120000 },
              { product_id: 'p-oil', quantity: 1, unit_price: 10000, cost_price: 0, discount: 0, total: 10000 },
            ],
          },
          // Completed sale #2 (partial payment): total 60,000, paid 40,000 => outstanding 20,000.
          // Has vendor_payment_correction reversal — must NOT be excluded!
          {
            id: 's-2',
            warehouse_id: WH_MAIN,
            subtotal: 65000,
            discount: 5000,
            tax: 0,
            total: 60000,
            amount_paid: 40000,
            change_amount: 0,
            payment_method: 'partial',
            status: 'completed',
            created_at: '2026-12-14T10:00:00.000Z',
            sale_items: [
              { product_id: 'p-rice', quantity: 1, unit_price: 60000, cost_price: 48000, discount: 0, total: 60000 },
            ],
          },
          // Voided sale — must be excluded!
          {
            id: 's-void',
            warehouse_id: WH_MAIN,
            subtotal: 50000,
            discount: 0,
            tax: 0,
            total: 50000,
            amount_paid: 50000,
            change_amount: 0,
            payment_method: 'transfer',
            status: 'completed',
            created_at: '2026-12-14T12:00:00.000Z',
            sale_items: [{ product_id: 'p-rice', quantity: 1, unit_price: 50000, cost_price: 40000, discount: 0, total: 50000 }],
          },
          // Cancelled sale — must be excluded!
          {
            id: 's-cancelled',
            warehouse_id: WH_MAIN,
            subtotal: 25000,
            discount: 0,
            tax: 0,
            total: 25000,
            amount_paid: 0,
            change_amount: 0,
            payment_method: 'cash',
            status: 'cancelled',
            created_at: '2026-12-13T12:00:00.000Z',
            sale_items: [],
          },
          // Previous 7d comparison sale (Dec 5)
          {
            id: 's-prev',
            warehouse_id: WH_MAIN,
            subtotal: 100000,
            discount: 0,
            tax: 0,
            total: 100000,
            amount_paid: 100000,
            change_amount: 0,
            payment_method: 'transfer',
            status: 'completed',
            created_at: '2026-12-05T11:00:00.000Z',
            sale_items: [{ product_id: 'p-rice', quantity: 1, unit_price: 100000, cost_price: 50000, discount: 0, total: 100000 }],
          },
        ],
        reversals: [
          { id: 'rev-1', sale_id: 's-void', kind: 'void', amount: -50000, created_at: '2026-12-14T13:00:00.000Z' },
          { id: 'rev-2', sale_id: 's-2', kind: 'vendor_payment_correction', amount: -5000, created_at: '2026-12-14T13:30:00.000Z' },
        ],
      },
      { preset: '7d', warehouseId: 'all', compare: true },
      NOW,
    );

    expect(result.period).toEqual({
      from: '2026-12-09',
      to: '2026-12-15',
      label: 'Last 7 days',
      days: 7,
    });
    expect(result.comparisonPeriod).toEqual({ from: '2026-12-02', to: '2026-12-08' });

    // s-1 (130k) + s-2 (60k) = 190k net revenue
    expect(result.kpis.netRevenue).toBe(190000);
    expect(result.kpis.discountsTotal).toBe(5000);
    expect(result.kpis.transactionCount).toBe(2);
    expect(result.kpis.averageBasket).toBe(95000);
    // s-1 collected 130k + s-2 collected 40k = 170k; outstanding = 20k
    expect(result.kpis.collectedAmount).toBe(170000);
    expect(result.kpis.outstandingBalance).toBe(20000);
    // Void reversal only (positive magnitude)
    expect(result.kpis.reversalsCount).toBe(1);
    expect(result.kpis.reversalsTotal).toBe(50000);

    // Costed items: Rice 2 units (rev 120k, cost 100k, profit 20k) + Rice 1 unit (rev 60k, cost 48k, profit 12k)
    // Costed revenue = 180k, grossProfit = 32k => margin = 32k / 180k = 17.8% (NOT 32k / 190k!)
    expect(result.kpis.grossProfit).toBe(32000);
    expect(result.kpis.grossMarginPercent).toBe(17.8);
    expect(result.kpis.costedUnits).toBe(3);
    expect(result.kpis.uncostedUnits).toBe(1);
    expect(result.kpis.costCoveragePercent).toBe(75);
    expect(result.kpis.deltas.netRevenuePercent).toBe(90);

    // Zero-filled daily series for 7 days
    expect(result.dailySeries).toHaveLength(7);
    expect(result.dailySeries[0]).toMatchObject({ date: '2026-12-09', netRevenue: 0, transactions: 0 });
    expect(result.dailySeries[6]).toMatchObject({ date: '2026-12-15', netRevenue: 130000, transactions: 1 });

    expect(result.lowStockItems).toHaveLength(1);
    expect(result.lowStockItems[0]).toMatchObject({
      productId: 'p-rice',
      stock: 3,
      minStockLevel: 5,
    });
    expect(result.lowStockItems[0].estimatedDaysLeft).toBe(7);

    // Slow stock includes Kettle (0 sold in period, stock 12)
    expect(result.slowProducts[0]).toMatchObject({
      productId: 'p-slow',
      unitsSold: 0,
      stock: 12,
      lastSoldAt: null,
    });
  });

  it('returns null grossProfit and null grossMarginPercent when all sold items lack cost price', () => {
    const result = computeBusinessAnalytics(
      {
        warehouses: [{ id: WH_MAIN, name: 'Main', is_main: true }],
        products: [{ id: 'p-1', name: 'Uncosted Item', sku: 'UNC-1', cost_price: 0, status: 'active' }],
        inventory: [],
        sales: [
          {
            id: 's-1',
            warehouse_id: WH_MAIN,
            total: 5000,
            amount_paid: 5000,
            change_amount: 0,
            payment_method: 'cash',
            status: 'completed',
            created_at: '2026-12-15T08:00:00.000Z',
            sale_items: [{ product_id: 'p-1', quantity: 2, unit_price: 2500, cost_price: 0, total: 5000 }],
          },
        ],
        reversals: [],
      },
      { preset: '7d' },
      NOW,
    );

    expect(result.kpis.grossProfit).toBeNull();
    expect(result.kpis.grossMarginPercent).toBeNull();
    expect(result.kpis.costCoveragePercent).toBe(0);
    expect(result.kpis.uncostedUnits).toBe(2);
  });

  it('paginates every table in 1000-row batches until fewer than 1000 rows are returned', async () => {
    const makeProductPage = (offset: number, count: number) =>
      Array.from({ length: count }, (_, idx) => ({
        id: `p-${offset + idx}`,
        name: `Product ${offset + idx}`,
        sku: `SKU-${offset + idx}`,
        cost_price: 100,
        status: 'active',
      }));

    const tables: Record<string, unknown[][]> = {
      warehouses: [[{ id: WH_MAIN, name: 'Main', is_main: true }]],
      products: [makeProductPage(0, 1000), makeProductPage(1000, 150)],
      inventory: [[]],
      sales: [[]],
      financial_reversals: [[]],
    };

    const rangeSpy = vi.fn();
    const db = {
      from: (table: string) => {
        const chain = {
          select: () => chain,
          eq: () => chain,
          order: () => chain,
          range: async (from: number, to: number) => {
            rangeSpy(table, from, to);
            const pageIndex = Math.floor(from / 1000);
            return { data: tables[table][pageIndex] ?? [], error: null };
          },
        };
        return chain;
      },
    };

    const result = await getBusinessAnalytics(db, 'org-1', { preset: '30d' }, NOW);
    expect(result.warehouses).toHaveLength(1);
    expect(rangeSpy).toHaveBeenCalledWith('products', 0, 999);
    expect(rangeSpy).toHaveBeenCalledWith('products', 1000, 1999);
  });

  it('filters sales and inventory by warehouseId when a specific warehouse is selected', () => {
    const result = computeBusinessAnalytics(
      {
        warehouses: [
          { id: WH_MAIN, name: 'Main', is_main: true },
          { id: WH_BRANCH, name: 'Annex', is_main: false },
        ],
        products: [{ id: 'p-1', name: 'Flour', sku: 'FLR', cost_price: 1000, status: 'active' }],
        inventory: [
          { id: 'i-1', product_id: 'p-1', warehouse_id: WH_MAIN, quantity: 2, min_stock_level: 5 },
          { id: 'i-2', product_id: 'p-1', warehouse_id: WH_BRANCH, quantity: 30, min_stock_level: 5 },
        ],
        sales: [
          {
            id: 's-main',
            warehouse_id: WH_MAIN,
            total: 2000,
            amount_paid: 2000,
            change_amount: 0,
            payment_method: 'cash',
            status: 'completed',
            created_at: '2026-12-15T10:00:00.000Z',
            sale_items: [{ product_id: 'p-1', quantity: 1, unit_price: 2000, cost_price: 1000, total: 2000 }],
          },
          {
            id: 's-branch',
            warehouse_id: WH_BRANCH,
            total: 9000,
            amount_paid: 9000,
            change_amount: 0,
            payment_method: 'transfer',
            status: 'completed',
            created_at: '2026-12-15T11:00:00.000Z',
            sale_items: [{ product_id: 'p-1', quantity: 4, unit_price: 2250, cost_price: 1000, total: 9000 }],
          },
        ],
        reversals: [],
      },
      { preset: '7d', warehouseId: WH_BRANCH },
      NOW,
    );

    expect(result.selectedWarehouseId).toBe(WH_BRANCH);
    expect(result.kpis.netRevenue).toBe(9000);
    expect(result.kpis.transactionCount).toBe(1);
    expect(result.kpis.lowStockCount).toBe(0);
  });

  it('groups days in Africa/Lagos (WAT), splits payment_breakdown, subtracts non-voided expenses for netOperatingProfit, and computes transferSuggestions', () => {
    const result = computeBusinessAnalytics(
      {
        warehouses: [
          { id: WH_MAIN, name: 'Main Store', is_main: true },
          { id: WH_BRANCH, name: 'Annex', is_main: false },
        ],
        products: [
          { id: 'p-rice', name: 'Rice 50kg', sku: 'RICE-50', cost_price: 40000, status: 'active' },
        ],
        inventory: [
          { id: 'inv-main', product_id: 'p-rice', warehouse_id: WH_MAIN, quantity: 2, min_stock_level: 5 },
          { id: 'inv-branch', product_id: 'p-rice', warehouse_id: WH_BRANCH, quantity: 25, min_stock_level: 5 },
        ],
        sales: [
          // 2026-12-14T23:30:00Z is 2026-12-15 00:30 WAT (Africa/Lagos)
          {
            id: 's-wat',
            warehouse_id: WH_MAIN,
            total: 100000,
            amount_paid: 100000,
            change_amount: 0,
            payment_method: 'split',
            payment_breakdown: { cash: 40000, transfer: 35000, pos_terminal: 25000 },
            status: 'completed',
            created_at: '2026-12-14T23:30:00.000Z',
            sale_items: [
              { product_id: 'p-rice', quantity: 2, unit_price: 50000, cost_price: 40000, total: 100000 },
            ],
          },
        ],
        reversals: [],
        expenses: [
          { id: 'exp-1', amount: 5000, category: 'utilities', incurred_at: '2026-12-15T08:00:00.000Z' },
          { id: 'exp-void', amount: 3000, category: 'transport', incurred_at: '2026-12-15T09:00:00.000Z' },
        ],
        expenseVoids: [{ expense_id: 'exp-void' }],
      },
      { preset: '7d', warehouseId: 'all', compare: false },
      NOW,
    );

    expect(result.timezone).toBe('Africa/Lagos');
    // Sale at 23:30 UTC Dec 14 must land on Dec 15 WAT (last bucket)
    expect(result.dailySeries[6]).toMatchObject({ date: '2026-12-15', netRevenue: 100000, transactions: 1 });
    expect(result.dailySeries[5]).toMatchObject({ date: '2026-12-14', netRevenue: 0, transactions: 0 });
    expect(result.kpis.cashCollected).toBe(40000);
    expect(result.kpis.transferCollected).toBe(35000);
    expect(result.kpis.posTerminalCollected).toBe(25000);
    expect(result.kpis.splitUnallocated).toBe(0);
    expect(result.kpis.grossProfit).toBe(20000);
    expect(result.kpis.totalExpenses).toBe(5000);
    expect(result.kpis.expenseCount).toBe(1);
    expect(result.kpis.netOperatingProfit).toBe(15000);
    expect(result.expensesByCategory).toEqual([{ category: 'utilities', amount: 5000, count: 1 }]);
    expect(result.transferSuggestions).toEqual([
      {
        productId: 'p-rice',
        productName: 'Rice 50kg',
        sku: 'RICE-50',
        fromWarehouseId: WH_BRANCH,
        fromWarehouseName: 'Annex',
        toWarehouseId: WH_MAIN,
        toWarehouseName: 'Main Store',
        availableSurplus: 15,
        suggestedTransferQty: 8,
      },
    ]);
  });

  it('prefers get_ai_business_analytics RPC when available and avoids full-table scans', async () => {
    const rpcPayload = {
      period: { from: '2026-12-09', to: '2026-12-15', label: '2026-12-09 to 2026-12-15', days: 7 },
      comparisonPeriod: null,
      timezone: 'Africa/Lagos' as const,
      warehouses: [{ id: WH_MAIN, name: 'Main Store', isMain: true }],
      selectedWarehouseId: 'all',
      kpis: {
        netRevenue: 50000,
        grossSales: 50000,
        discountsTotal: 0,
        reversalsCount: 0,
        reversalsTotal: 0,
        transactionCount: 1,
        averageBasket: 50000,
        collectedAmount: 50000,
        outstandingBalance: 0,
        grossProfit: 10000,
        grossMarginPercent: 20,
        costedUnits: 1,
        uncostedUnits: 0,
        costCoveragePercent: 100,
        lowStockCount: 0,
        totalExpenses: 2000,
        expenseCount: 1,
        netOperatingProfit: 8000,
        deltas: { netRevenuePercent: null, transactionCountPercent: null, grossProfitPercent: null },
      },
      dailySeries: [],
      paymentMix: [],
      topProducts: [],
      slowProducts: [],
      lowStockItems: [],
      expensesByCategory: [{ category: 'utilities', amount: 2000, count: 1 }],
      transferSuggestions: [],
      limitations: [],
    };
    const fromSpy = vi.fn();
    const rpcSpy = vi.fn().mockResolvedValue({ data: rpcPayload, error: null });

    const result = await getBusinessAnalytics({ rpc: rpcSpy, from: fromSpy }, 'org-1', { preset: '7d', compare: false }, NOW);
    expect(rpcSpy).toHaveBeenCalledWith('get_ai_business_analytics', {
      p_from: '2026-12-09',
      p_to: '2026-12-15',
      p_prev_from: null,
      p_prev_to: null,
      p_warehouse_id: null,
    });
    expect(fromSpy).not.toHaveBeenCalled();
    expect(result.period.label).toBe('Last 7 days');
    expect(result.kpis.netOperatingProfit).toBe(8000);
  });
});
