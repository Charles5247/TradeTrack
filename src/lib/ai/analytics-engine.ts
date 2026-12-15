import { z } from 'zod';
import { AIApiError } from '@/lib/ai/api-error';
import {
  analyticsQuerySchema,
  type AnalyticsDailyPoint,
  type AnalyticsLowStockItem,
  type AnalyticsPaymentMethod,
  type AnalyticsPaymentMixItem,
  type AnalyticsQuery,
  type AnalyticsQueryInput,
  type AnalyticsSlowProduct,
  type AnalyticsTopProduct,
  type BusinessAnalyticsResponse,
} from '@/lib/ai/analytics-contract';

export type { BusinessAnalyticsResponse } from '@/lib/ai/analytics-contract';

const DAY_MS = 86_400_000;
const PAGE_SIZE = 1000;

const finiteNumber = z.coerce.number().finite();
const optionalFiniteNumber = z
  .union([z.number(), z.string(), z.null(), z.undefined()])
  .optional()
  .transform((v) => (v === null || v === undefined || v === '' ? 0 : Number(v)))
  .refine((v) => Number.isFinite(v), 'Expected finite numeric value');

const warehouseRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  is_main: z.boolean().nullable().optional().transform((v) => Boolean(v)),
});

const productRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  sku: z.string().nullable().optional().transform((v) => v ?? ''),
  cost_price: optionalFiniteNumber,
  selling_price: optionalFiniteNumber.optional(),
  status: z.string().optional().default('active'),
});

const inventoryRowSchema = z.object({
  id: z.string(),
  product_id: z.string(),
  warehouse_id: z.string().nullable().optional().transform((v) => v ?? ''),
  quantity: finiteNumber,
  min_stock_level: z
    .union([z.number(), z.string(), z.null(), z.undefined()])
    .optional()
    .transform((v) => (v === null || v === undefined || v === '' ? 5 : Number(v)))
    .refine((v) => Number.isFinite(v), 'Expected finite min_stock_level'),
});

const saleItemRowSchema = z.object({
  product_id: z.string(),
  quantity: finiteNumber,
  unit_price: optionalFiniteNumber,
  cost_price: optionalFiniteNumber,
  discount: optionalFiniteNumber,
  total: optionalFiniteNumber.optional(),
});

const saleRowSchema = z.object({
  id: z.string(),
  warehouse_id: z.string().nullable().optional().transform((v) => v ?? ''),
  subtotal: optionalFiniteNumber.optional(),
  discount: optionalFiniteNumber,
  tax: optionalFiniteNumber,
  total: finiteNumber,
  amount_paid: optionalFiniteNumber,
  change_amount: optionalFiniteNumber,
  payment_method: z
    .enum(['cash', 'transfer', 'pos_terminal', 'split', 'partial'])
    .optional()
    .default('cash'),
  payment_status: z.string().optional().default('paid'),
  status: z.string(),
  created_at: z.string(),
  sale_items: z
    .array(saleItemRowSchema)
    .nullable()
    .optional()
    .transform((v) => v ?? []),
});

const reversalRowSchema = z.object({
  id: z.string(),
  sale_id: z.string(),
  kind: z.string(),
  amount: optionalFiniteNumber,
  created_at: z.string().optional(),
});

export interface AnalyticsDataset {
  warehouses: Array<z.input<typeof warehouseRowSchema>>;
  products: Array<z.input<typeof productRowSchema>>;
  inventory: Array<z.input<typeof inventoryRowSchema>>;
  sales: Array<z.input<typeof saleRowSchema>>;
  reversals: Array<z.input<typeof reversalRowSchema>>;
}

interface ParsedSale {
  id: string;
  warehouse_id: string;
  subtotal: number;
  discount: number;
  tax: number;
  total: number;
  amount_paid: number;
  change_amount: number;
  payment_method: AnalyticsPaymentMethod;
  payment_status: string;
  status: string;
  created_at: string;
  createdMs: number;
  dateKey: string;
  sale_items: Array<{
    product_id: string;
    quantity: number;
    unit_price: number;
    cost_price: number;
    discount: number;
    total: number;
  }>;
}

export interface ResolvedAnalyticsPeriod {
  from: string;
  to: string;
  label: string;
  days: number;
  startMs: number;
  endMs: number;
  comparison: {
    from: string;
    to: string;
    startMs: number;
    endMs: number;
  } | null;
}

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function round1(value: number): number {
  return Math.round((value + Number.EPSILON) * 10) / 10;
}

function toUtcDateString(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function addUtcDays(isoDate: string, deltaDays: number): string {
  const ms = Date.parse(`${isoDate}T00:00:00.000Z`) + deltaDays * DAY_MS;
  return toUtcDateString(new Date(ms));
}

function formatDayLabel(isoDate: string): string {
  return new Intl.DateTimeFormat('en-NG', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(`${isoDate}T00:00:00.000Z`));
}

export function resolveAnalyticsPeriod(
  query: AnalyticsQuery,
  nowInput: Date | number = new Date(),
): ResolvedAnalyticsPeriod {
  const now = typeof nowInput === 'number' ? new Date(nowInput) : nowInput;
  const todayStr = toUtcDateString(
    new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())),
  );

  let from: string;
  let to: string;
  let label: string;

  switch (query.preset) {
    case '7d':
      to = todayStr;
      from = addUtcDays(to, -6);
      label = 'Last 7 days';
      break;
    case '30d':
      to = todayStr;
      from = addUtcDays(to, -29);
      label = 'Last 30 days';
      break;
    case '90d':
      to = todayStr;
      from = addUtcDays(to, -89);
      label = 'Last 90 days';
      break;
    case 'this_month':
      to = todayStr;
      from = `${todayStr.slice(0, 8)}01`;
      label = 'This month';
      break;
    case 'custom':
      from = query.from!;
      to = query.to!;
      label = `${from} to ${to}`;
      break;
  }

  const startMs = Date.parse(`${from}T00:00:00.000Z`);
  const endMs = Date.parse(`${to}T23:59:59.999Z`);
  const days = Math.max(1, Math.floor((Date.parse(`${to}T00:00:00.000Z`) - startMs) / DAY_MS) + 1);

  let comparison: ResolvedAnalyticsPeriod['comparison'] = null;
  if (query.compare) {
    const prevTo = addUtcDays(from, -1);
    const prevFrom = addUtcDays(prevTo, -(days - 1));
    comparison = {
      from: prevFrom,
      to: prevTo,
      startMs: Date.parse(`${prevFrom}T00:00:00.000Z`),
      endMs: Date.parse(`${prevTo}T23:59:59.999Z`),
    };
  }

  return { from, to, label, days, startMs, endMs, comparison };
}

function summarizePeriodFinancials(
  sales: ParsedSale[],
  productCostMap: Map<string, number>,
) {
  let netRevenue = 0;
  let grossSales = 0;
  let discountsTotal = 0;
  let collectedAmount = 0;
  let outstandingBalance = 0;
  let costedUnits = 0;
  let uncostedUnits = 0;
  let costedRevenue = 0;
  let costedGrossProfit = 0;
  let missingItemSales = 0;

  for (const sale of sales) {
    netRevenue += sale.total;
    grossSales += sale.subtotal;
    discountsTotal += sale.discount;

    const collectedForSale = Math.min(
      sale.total,
      Math.max(0, sale.amount_paid - sale.change_amount),
    );
    collectedAmount += collectedForSale;
    outstandingBalance += Math.max(0, sale.total - collectedForSale);

    if (sale.sale_items.length === 0) {
      missingItemSales += 1;
    }

    for (const item of sale.sale_items) {
      const productCost = productCostMap.get(item.product_id) ?? 0;
      const unitCost = item.cost_price > 0 ? item.cost_price : productCost > 0 ? productCost : null;
      if (unitCost !== null) {
        costedUnits += item.quantity;
        costedRevenue += item.total;
        costedGrossProfit += item.total - unitCost * item.quantity;
      } else {
        uncostedUnits += item.quantity;
      }
    }
  }

  const transactionCount = sales.length;
  const averageBasket = transactionCount > 0 ? round2(netRevenue / transactionCount) : 0;
  const grossProfit = costedUnits > 0 ? round2(costedGrossProfit) : null;
  const grossMarginPercent =
    costedRevenue > 0 && grossProfit !== null
      ? round1((costedGrossProfit / costedRevenue) * 100)
      : null;
  const totalUnits = costedUnits + uncostedUnits;
  const costCoveragePercent = totalUnits > 0 ? round1((costedUnits / totalUnits) * 100) : 100;

  return {
    netRevenue: round2(netRevenue),
    grossSales: round2(grossSales),
    discountsTotal: round2(discountsTotal),
    transactionCount,
    averageBasket,
    collectedAmount: round2(collectedAmount),
    outstandingBalance: round2(outstandingBalance),
    grossProfit,
    rawGrossProfit: costedUnits > 0 ? costedGrossProfit : null,
    grossMarginPercent,
    costedUnits,
    uncostedUnits,
    costCoveragePercent,
    missingItemSales,
  };
}

function pctDelta(current: number | null, previous: number | null): number | null {
  if (current === null || previous === null || previous <= 0) return null;
  return round1(((current - previous) / previous) * 100);
}

export function computeBusinessAnalytics(
  dataset: AnalyticsDataset,
  queryInput: AnalyticsQueryInput = {},
  nowInput: Date | number = new Date(),
): BusinessAnalyticsResponse {
  const query = analyticsQuerySchema.parse(queryInput);
  const warehouses = z.array(warehouseRowSchema).parse(dataset.warehouses);
  const products = z.array(productRowSchema).parse(dataset.products);
  const inventory = z.array(inventoryRowSchema).parse(dataset.inventory);
  const rawSales = z.array(saleRowSchema).parse(dataset.sales);
  const reversals = z.array(reversalRowSchema).parse(dataset.reversals);

  if (
    query.warehouseId !== 'all' &&
    !warehouses.some((w) => w.id === query.warehouseId)
  ) {
    throw new AIApiError(400, 'INVALID_REQUEST', 'Selected warehouse was not found in this business.');
  }

  const period = resolveAnalyticsPeriod(query, nowInput);

  const warehouseMap = new Map(warehouses.map((w) => [w.id, w]));
  const productMap = new Map(products.map((p) => [p.id, p]));
  const productCostMap = new Map(products.map((p) => [p.id, p.cost_price]));

  const parsedSales: ParsedSale[] = rawSales.map((s) => {
    const createdMs = Date.parse(s.created_at);
    const dateKey = Number.isFinite(createdMs) ? toUtcDateString(new Date(createdMs)) : '';
    const items = s.sale_items.map((item) => ({
      product_id: item.product_id,
      quantity: item.quantity,
      unit_price: item.unit_price,
      cost_price: item.cost_price,
      discount: item.discount,
      total:
        item.total !== undefined
          ? item.total
          : round2(item.unit_price * item.quantity - item.discount),
    }));
    const subtotal = s.subtotal !== undefined ? s.subtotal : round2(s.total + s.discount - s.tax);
    return {
      ...s,
      subtotal,
      createdMs,
      dateKey,
      sale_items: items,
    };
  });

  const saleById = new Map(parsedSales.map((s) => [s.id, s]));

  // Reversals that exclude a sale from valid revenue: void, refund, return.
  // vendor_payment_correction is explicitly ignored per contract §3.5.
  const excludingReversals = reversals.filter(
    (r) => r.kind === 'void' || r.kind === 'refund' || r.kind === 'return',
  );
  const reversedSaleIds = new Set(excludingReversals.map((r) => r.sale_id));

  const matchesWarehouse = (warehouseId: string) =>
    query.warehouseId === 'all' || warehouseId === query.warehouseId;

  const validSales = parsedSales.filter(
    (s) =>
      s.status === 'completed' &&
      !reversedSaleIds.has(s.id) &&
      matchesWarehouse(s.warehouse_id),
  );

  const periodSales = validSales.filter(
    (s) => s.createdMs >= period.startMs && s.createdMs <= period.endMs,
  );
  const previousSales = period.comparison
    ? validSales.filter(
        (s) =>
          s.createdMs >= period.comparison!.startMs &&
          s.createdMs <= period.comparison!.endMs,
      )
    : [];

  const periodReversals = excludingReversals.filter((r) => {
    const linkedSale = saleById.get(r.sale_id);
    if (query.warehouseId !== 'all') {
      if (!linkedSale || linkedSale.warehouse_id !== query.warehouseId) return false;
    }
    const tsRaw = r.created_at ?? linkedSale?.created_at;
    if (!tsRaw) return false;
    const ms = Date.parse(tsRaw);
    return Number.isFinite(ms) && ms >= period.startMs && ms <= period.endMs;
  });

  const reversalsCount = periodReversals.length;
  const reversalsTotal = round2(
    periodReversals.reduce((sum, r) => sum + Math.abs(r.amount), 0),
  );

  const currentSummary = summarizePeriodFinancials(periodSales, productCostMap);
  const previousSummary = period.comparison
    ? summarizePeriodFinancials(previousSales, productCostMap)
    : null;

  // Daily series (zero-filled for every date in [from..to])
  const dailyBuckets = new Map<
    string,
    {
      netRevenue: number;
      transactions: number;
      costedUnits: number;
      costedProfit: number;
    }
  >();
  for (let i = 0; i < period.days; i += 1) {
    const date = addUtcDays(period.from, i);
    dailyBuckets.set(date, {
      netRevenue: 0,
      transactions: 0,
      costedUnits: 0,
      costedProfit: 0,
    });
  }

  for (const sale of periodSales) {
    const bucket = dailyBuckets.get(sale.dateKey);
    if (!bucket) continue;
    bucket.netRevenue += sale.total;
    bucket.transactions += 1;
    for (const item of sale.sale_items) {
      const productCost = productCostMap.get(item.product_id) ?? 0;
      const unitCost = item.cost_price > 0 ? item.cost_price : productCost > 0 ? productCost : null;
      if (unitCost !== null) {
        bucket.costedUnits += item.quantity;
        bucket.costedProfit += item.total - unitCost * item.quantity;
      }
    }
  }

  const dailySeries: AnalyticsDailyPoint[] = [...dailyBuckets.entries()].map(
    ([date, bucket]) => ({
      date,
      label: formatDayLabel(date),
      netRevenue: round2(bucket.netRevenue),
      transactions: bucket.transactions,
      grossProfit:
        bucket.transactions === 0
          ? 0
          : bucket.costedUnits > 0
            ? round2(bucket.costedProfit)
            : null,
    }),
  );

  // Payment mix
  const paymentGroups = new Map<AnalyticsPaymentMethod, { amount: number; count: number }>();
  for (const sale of periodSales) {
    const entry = paymentGroups.get(sale.payment_method) ?? { amount: 0, count: 0 };
    entry.amount += sale.total;
    entry.count += 1;
    paymentGroups.set(sale.payment_method, entry);
  }
  const paymentMix: AnalyticsPaymentMixItem[] = [...paymentGroups.entries()]
    .map(([method, entry]) => {
      const amount = round2(entry.amount);
      return {
        method,
        amount,
        count: entry.count,
        sharePercent:
          currentSummary.netRevenue > 0
            ? round1((amount / currentSummary.netRevenue) * 100)
            : 0,
      };
    })
    .sort((a, b) => b.amount - a.amount || b.count - a.count);

  // Product sales in period & last-sold across all valid sales in warehouse scope
  const periodProductStats = new Map<
    string,
    { unitsSold: number; revenue: number; costedUnits: number; costedProfit: number }
  >();
  for (const sale of periodSales) {
    for (const item of sale.sale_items) {
      const entry = periodProductStats.get(item.product_id) ?? {
        unitsSold: 0,
        revenue: 0,
        costedUnits: 0,
        costedProfit: 0,
      };
      entry.unitsSold += item.quantity;
      entry.revenue += item.total;
      const productCost = productCostMap.get(item.product_id) ?? 0;
      const unitCost = item.cost_price > 0 ? item.cost_price : productCost > 0 ? productCost : null;
      if (unitCost !== null) {
        entry.costedUnits += item.quantity;
        entry.costedProfit += item.total - unitCost * item.quantity;
      }
      periodProductStats.set(item.product_id, entry);
    }
  }

  const lastSoldMap = new Map<string, string>();
  for (const sale of validSales) {
    for (const item of sale.sale_items) {
      const prev = lastSoldMap.get(item.product_id);
      if (!prev || sale.created_at > prev) {
        lastSoldMap.set(item.product_id, sale.created_at);
      }
    }
  }

  const topProducts: AnalyticsTopProduct[] = [...periodProductStats.entries()]
    .map(([productId, stat]) => {
      const prod = productMap.get(productId);
      return {
        productId,
        name: prod?.name ?? 'Unknown product',
        sku: prod?.sku ?? '',
        unitsSold: stat.unitsSold,
        revenue: round2(stat.revenue),
        grossProfit: stat.costedUnits > 0 ? round2(stat.costedProfit) : null,
      };
    })
    .sort((a, b) => b.revenue - a.revenue || b.unitsSold - a.unitsSold)
    .slice(0, 15);

  // Inventory scoped to selected warehouse
  const filteredInventory = inventory.filter((inv) => matchesWarehouse(inv.warehouse_id));
  const stockByProduct = new Map<string, number>();
  for (const inv of filteredInventory) {
    stockByProduct.set(inv.product_id, (stockByProduct.get(inv.product_id) ?? 0) + inv.quantity);
  }

  const slowProducts: AnalyticsSlowProduct[] = products
    .filter((p) => p.status === 'active')
    .map((p) => ({
      productId: p.id,
      name: p.name,
      sku: p.sku,
      stock: stockByProduct.get(p.id) ?? 0,
      unitsSold: periodProductStats.get(p.id)?.unitsSold ?? 0,
      lastSoldAt: lastSoldMap.get(p.id) ?? null,
    }))
    .filter((p) => p.stock > 0)
    .sort((a, b) => a.unitsSold - b.unitsSold || b.stock - a.stock)
    .slice(0, 15);

  const lowStockItems: AnalyticsLowStockItem[] = filteredInventory
    .map((inv) => {
      const prod = productMap.get(inv.product_id);
      if (!prod || prod.status !== 'active') return null;
      if (inv.quantity > inv.min_stock_level) return null;
      const unitsSold = periodProductStats.get(inv.product_id)?.unitsSold ?? 0;
      const dailyUnits = round2(unitsSold / period.days);
      const estimatedDaysLeft =
        period.days >= 7 && dailyUnits > 0 ? round1(inv.quantity / dailyUnits) : null;
      return {
        productId: inv.product_id,
        warehouseId: inv.warehouse_id,
        warehouseName: warehouseMap.get(inv.warehouse_id)?.name ?? 'Warehouse',
        name: prod.name,
        sku: prod.sku,
        stock: inv.quantity,
        minStockLevel: inv.min_stock_level,
        dailyUnits,
        estimatedDaysLeft,
      };
    })
    .filter((item): item is AnalyticsLowStockItem => item !== null)
    .sort((a, b) => {
      const aDays = a.estimatedDaysLeft ?? Number.POSITIVE_INFINITY;
      const bDays = b.estimatedDaysLeft ?? Number.POSITIVE_INFINITY;
      return aDays - bDays || a.stock - b.stock;
    });

  const limitations: string[] = [
    'Cancelled, refunded, and reversed sales are excluded from revenue and profit totals.',
  ];
  if (currentSummary.uncostedUnits > 0) {
    limitations.push(
      `${currentSummary.uncostedUnits} sold unit(s) had no recorded cost price and are excluded from gross profit and margin (${currentSummary.costCoveragePercent}% cost coverage).`,
    );
  }
  if (currentSummary.missingItemSales > 0) {
    limitations.push(
      `${currentSummary.missingItemSales} completed sale(s) had no itemized product lines, so product rankings reflect itemized sales only.`,
    );
  }
  if (lowStockItems.some((item) => item.estimatedDaysLeft !== null)) {
    limitations.push(
      'Days-of-stock estimates assume the observed daily sales pace continues and are not a guarantee.',
    );
  }

  return {
    period: {
      from: period.from,
      to: period.to,
      label: period.label,
      days: period.days,
    },
    comparisonPeriod: period.comparison
      ? { from: period.comparison.from, to: period.comparison.to }
      : null,
    warehouses: warehouses.map((w) => ({
      id: w.id,
      name: w.name,
      isMain: w.is_main,
    })),
    selectedWarehouseId: query.warehouseId,
    kpis: {
      netRevenue: currentSummary.netRevenue,
      grossSales: currentSummary.grossSales,
      discountsTotal: currentSummary.discountsTotal,
      reversalsCount,
      reversalsTotal,
      transactionCount: currentSummary.transactionCount,
      averageBasket: currentSummary.averageBasket,
      collectedAmount: currentSummary.collectedAmount,
      outstandingBalance: currentSummary.outstandingBalance,
      grossProfit: currentSummary.grossProfit,
      grossMarginPercent: currentSummary.grossMarginPercent,
      costedUnits: currentSummary.costedUnits,
      uncostedUnits: currentSummary.uncostedUnits,
      costCoveragePercent: currentSummary.costCoveragePercent,
      lowStockCount: lowStockItems.length,
      deltas: {
        netRevenuePercent: previousSummary
          ? pctDelta(currentSummary.netRevenue, previousSummary.netRevenue)
          : null,
        transactionCountPercent: previousSummary
          ? pctDelta(currentSummary.transactionCount, previousSummary.transactionCount)
          : null,
        grossProfitPercent: previousSummary
          ? pctDelta(currentSummary.rawGrossProfit, previousSummary.rawGrossProfit)
          : null,
      },
    },
    dailySeries,
    paymentMix,
    topProducts,
    slowProducts,
    lowStockItems,
    limitations,
  };
}

interface SupabasePagedClient {
  from(table: string): {
    select(columns: string): {
      eq(column: string, value: string): {
        order(column: string): {
          range(from: number, to: number): PromiseLike<{ data: unknown[] | null; error: unknown }>;
        };
      };
    };
  };
}

async function readAllPaged(
  db: SupabasePagedClient,
  table: string,
  columns: string,
  organizationId: string,
): Promise<unknown[]> {
  const rows: unknown[] = [];
  for (let start = 0; ; start += PAGE_SIZE) {
    const { data, error } = await db
      .from(table)
      .select(columns)
      .eq('organization_id', organizationId)
      .order('id')
      .range(start, start + PAGE_SIZE - 1);
    if (error || !Array.isArray(data)) {
      throw new AIApiError(503, 'AI_UNAVAILABLE', 'Analytics service is unavailable right now.');
    }
    rows.push(...data);
    if (data.length < PAGE_SIZE) {
      return rows;
    }
  }
}

export async function getBusinessAnalytics(
  db: unknown,
  organizationId: string,
  queryInput: AnalyticsQueryInput = {},
  nowInput: Date | number = new Date(),
): Promise<BusinessAnalyticsResponse> {
  const query = analyticsQuerySchema.parse(queryInput);
  const client = db as SupabasePagedClient;

  const [warehouses, products, inventory, sales, reversals] = await Promise.all([
    readAllPaged(client, 'warehouses', 'id,name,is_main', organizationId),
    readAllPaged(client, 'products', 'id,name,sku,cost_price,selling_price,status', organizationId),
    readAllPaged(client, 'inventory', 'id,product_id,warehouse_id,quantity,min_stock_level', organizationId),
    readAllPaged(
      client,
      'sales',
      'id,warehouse_id,subtotal,discount,tax,total,amount_paid,change_amount,payment_method,payment_status,status,created_at,sale_items(product_id,quantity,unit_price,cost_price,discount,total)',
      organizationId,
    ),
    readAllPaged(client, 'financial_reversals', 'id,sale_id,kind,amount,created_at', organizationId),
  ]);

  return computeBusinessAnalytics(
    {
      warehouses: warehouses as AnalyticsDataset['warehouses'],
      products: products as AnalyticsDataset['products'],
      inventory: inventory as AnalyticsDataset['inventory'],
      sales: sales as AnalyticsDataset['sales'],
      reversals: reversals as AnalyticsDataset['reversals'],
    },
    query,
    nowInput,
  );
}
