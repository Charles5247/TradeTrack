import { z } from 'zod';

export const analyticsUuidSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'Invalid identifier');

export const analyticsPresetSchema = z.enum(['7d', '30d', '90d', 'this_month', 'custom']);
export type AnalyticsPreset = z.infer<typeof analyticsPresetSchema>;

function isValidIsoCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(ms)) return false;
  return new Date(ms).toISOString().slice(0, 10) === value;
}

export const analyticsQuerySchema = z
  .object({
    preset: analyticsPresetSchema.default('30d'),
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    warehouseId: z.union([z.literal('all'), analyticsUuidSchema]).default('all'),
    compare: z
      .union([z.boolean(), z.enum(['true', 'false']).transform((v) => v === 'true')])
      .default(true),
  })
  .strict()
  .refine((q) => {
    if (q.preset !== 'custom') return true;
    if (!q.from || !q.to || q.from > q.to) return false;
    if (!isValidIsoCalendarDate(q.from) || !isValidIsoCalendarDate(q.to)) return false;
    const fromMs = Date.parse(`${q.from}T00:00:00.000Z`);
    const toMs = Date.parse(`${q.to}T00:00:00.000Z`);
    const days = Math.floor((toMs - fromMs) / 86_400_000) + 1;
    return days >= 1 && days <= 366;
  }, 'Custom range requires valid from and to dates (max 366 days).');

export type AnalyticsQueryInput = z.input<typeof analyticsQuerySchema>;
export type AnalyticsQuery = z.output<typeof analyticsQuerySchema>;

export type AnalyticsPaymentMethod = 'cash' | 'transfer' | 'pos_terminal' | 'split' | 'partial';

export interface AnalyticsWarehouseSummary {
  id: string;
  name: string;
  isMain: boolean;
}

export interface AnalyticsKpis {
  netRevenue: number;
  grossSales: number;
  discountsTotal: number;
  reversalsCount: number;
  reversalsTotal: number;
  transactionCount: number;
  averageBasket: number;
  collectedAmount: number;
  outstandingBalance: number;
  grossProfit: number | null;
  grossMarginPercent: number | null;
  costedUnits: number;
  uncostedUnits: number;
  costCoveragePercent: number;
  lowStockCount: number;
  totalExpenses?: number;
  expenseCount?: number;
  netOperatingProfit?: number | null;
  cashCollected?: number;
  transferCollected?: number;
  posTerminalCollected?: number;
  splitUnallocated?: number;
  deltas: {
    netRevenuePercent: number | null;
    transactionCountPercent: number | null;
    grossProfitPercent: number | null;
  };
}

export interface AnalyticsExpenseCategorySummary {
  category: string;
  amount: number;
  count: number;
}

export interface AnalyticsTransferSuggestion {
  productId: string;
  productName: string;
  sku: string;
  fromWarehouseId: string;
  fromWarehouseName: string;
  toWarehouseId: string;
  toWarehouseName: string;
  availableSurplus: number;
  suggestedTransferQty: number;
}

export interface AnalyticsDailyPoint {
  date: string;
  label: string;
  netRevenue: number;
  transactions: number;
  grossProfit: number | null;
}

export interface AnalyticsPaymentMixItem {
  method: AnalyticsPaymentMethod;
  amount: number;
  count: number;
  sharePercent: number;
}

export interface AnalyticsTopProduct {
  productId: string;
  name: string;
  sku: string;
  unitsSold: number;
  revenue: number;
  grossProfit: number | null;
}

export interface AnalyticsSlowProduct {
  productId: string;
  name: string;
  sku: string;
  stock: number;
  unitsSold: number;
  lastSoldAt: string | null;
}

export interface AnalyticsLowStockItem {
  productId: string;
  warehouseId: string;
  warehouseName: string;
  name: string;
  sku: string;
  stock: number;
  minStockLevel: number;
  dailyUnits: number;
  estimatedDaysLeft: number | null;
}

export interface BusinessAnalyticsResponse {
  period: { from: string; to: string; label: string; days: number };
  comparisonPeriod: { from: string; to: string } | null;
  timezone?: 'Africa/Lagos';
  warehouses: AnalyticsWarehouseSummary[];
  selectedWarehouseId: string;
  kpis: AnalyticsKpis;
  dailySeries: AnalyticsDailyPoint[];
  paymentMix: AnalyticsPaymentMixItem[];
  topProducts: AnalyticsTopProduct[];
  slowProducts: AnalyticsSlowProduct[];
  lowStockItems: AnalyticsLowStockItem[];
  expensesByCategory?: AnalyticsExpenseCategorySummary[];
  transferSuggestions?: AnalyticsTransferSuggestion[];
  limitations: string[];
}
