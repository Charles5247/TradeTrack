'use client';

import * as React from 'react';
import Link from 'next/link';
import {
  AlertTriangle,
  ArrowDown,
  ArrowRightLeft,
  ArrowUp,
  ArrowUpRight,
  ClipboardList,
  Clock,
  RefreshCw,
  WifiOff,
} from 'lucide-react';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { Button } from '@/components/ui/button';
import { NativeSelect } from '@/components/ui/native-select';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils/cn';
import { formatCurrency, formatDate } from '@/lib/utils/format';
import type {
  AnalyticsLowStockItem,
  AnalyticsPaymentMethod,
  AnalyticsPreset,
  BusinessAnalyticsResponse,
} from '@/lib/ai/analytics-contract';
import type { CanvasViewState } from '@/lib/ai/harness/types';

export type AnalyticsFilterState = Extract<CanvasViewState, { type: 'analytics' }>;

export interface RestockDraftItem {
  productId: string;
  name: string;
  sku: string;
  warehouseId: string;
  suggestedQty: number;
}

export interface AnalyticsCanvasProps {
  scope: { ownerId: string; organizationId: string };
  filterState: AnalyticsFilterState;
  initialData?: BusinessAnalyticsResponse | null;
  isOnline: boolean;
  onFilterChange: (next: AnalyticsFilterState) => void;
  onDraftRestock: (items: RestockDraftItem[]) => void;
}

const PRESET_OPTIONS: Array<{ value: AnalyticsPreset; label: string }> = [
  { value: '7d', label: '7d' },
  { value: '30d', label: '30d' },
  { value: '90d', label: '90d' },
  { value: 'this_month', label: 'This month' },
  { value: 'custom', label: 'Custom' },
];

const PAYMENT_METHOD_LABELS: Record<AnalyticsPaymentMethod, string> = {
  cash: 'Cash',
  transfer: 'Transfer',
  pos_terminal: 'POS Terminal',
  split: 'Split',
  partial: 'Partial',
};

const CHART_TOKENS = [
  'var(--c-chart1)',
  'var(--c-chart2)',
  'var(--c-chart3)',
  'var(--c-chart4)',
  'var(--c-chart5)',
] as const;

function doesInitialDataMatchFilter(
  initialData: BusinessAnalyticsResponse | null,
  filterState: AnalyticsFilterState,
): boolean {
  if (!initialData) return false;
  if (initialData.selectedWarehouseId !== (filterState.warehouseId || 'all')) {
    return false;
  }
  switch (filterState.preset) {
    case '7d':
      return initialData.period.label === 'Last 7 days';
    case '30d':
      return initialData.period.label === 'Last 30 days';
    case '90d':
      return initialData.period.label === 'Last 90 days';
    case 'this_month':
      return initialData.period.label === 'This month';
    case 'custom':
      return (
        initialData.period.from === filterState.from &&
        initialData.period.to === filterState.to
      );
  }
}

function defaultCustomDates(): { from: string; to: string } {
  const now = new Date();
  const to = now.toISOString().slice(0, 10);
  const fromDate = new Date(now.getTime() - 29 * 86_400_000);
  const from = fromDate.toISOString().slice(0, 10);
  return { from, to };
}

function computeSuggestedRestockQty(item: AnalyticsLowStockItem): number {
  const target = Math.max(item.minStockLevel * 2, Math.ceil(item.dailyUnits * 14), 5);
  return Math.max(1, target - Math.max(0, Math.floor(item.stock)));
}

function formatCompactAxisValue(value: number): string {
  if (Math.abs(value) >= 1_000_000) return `₦${(value / 1_000_000).toFixed(1)}m`;
  if (Math.abs(value) >= 1_000) return `₦${Math.round(value / 1_000)}k`;
  return `₦${Math.round(value)}`;
}

function DeltaIndicator({ value }: { value: number | null }) {
  if (value === null) {
    return <span className="text-xs text-[var(--c-textMuted)]">No prior baseline</span>;
  }
  const positive = value >= 0;
  return (
    <span
      className={cn(
        'tt-tabular inline-flex items-center gap-0.5 text-xs font-medium',
        positive ? 'text-[var(--c-success-ink)]' : 'text-[var(--c-danger-ink)]',
      )}
    >
      {positive ? (
        <ArrowUp className="h-3 w-3" aria-hidden="true" />
      ) : (
        <ArrowDown className="h-3 w-3" aria-hidden="true" />
      )}
      {positive ? '+' : ''}
      {value.toFixed(1)}% vs prior
    </span>
  );
}

export function AnalyticsCanvas({
  scope,
  filterState,
  initialData = null,
  isOnline,
  onFilterChange,
  onDraftRestock,
}: AnalyticsCanvasProps) {
  const currentFilterKey = JSON.stringify({
    preset: filterState.preset,
    from: filterState.from ?? null,
    to: filterState.to ?? null,
    warehouseId: filterState.warehouseId || 'all',
  });

  const [fetchResult, setFetchResult] = React.useState<{
    key: string;
    nonce: number;
    data: BusinessAnalyticsResponse | null;
    error: string | null;
  } | null>(null);
  const [refreshNonce, setRefreshNonce] = React.useState(0);
  const [restockChecklistOverride, setRestockChecklistOverride] = React.useState<boolean | null>(null);

  const hasValidCustomRange =
    filterState.preset !== 'custom' ||
    Boolean(filterState.from && filterState.to && filterState.from <= filterState.to);

  const matchesCurrentFetch =
    fetchResult !== null &&
    fetchResult.key === currentFilterKey &&
    fetchResult.nonce === refreshNonce;

  const matchesInitial =
    refreshNonce === 0 && doesInitialDataMatchFilter(initialData, filterState);

  const shouldFetch = isOnline && hasValidCustomRange && !matchesCurrentFetch && !matchesInitial;

  React.useEffect(() => {
    if (!shouldFetch) return undefined;

    const controller = new AbortController();
    const params = new URLSearchParams({
      preset: filterState.preset,
      warehouseId: filterState.warehouseId || 'all',
      compare: 'true',
    });
    if (filterState.preset === 'custom' && filterState.from && filterState.to) {
      params.set('from', filterState.from);
      params.set('to', filterState.to);
    }

    fetch(`/api/ai/analytics?${params.toString()}`, {
      method: 'GET',
      headers: {
        'X-Track-Expected-Owner': scope.ownerId,
        'X-Track-Expected-Organization': scope.organizationId,
      },
      signal: controller.signal,
    })
      .then(async (res) => {
        const body = (await res.json().catch(() => null)) as
          | BusinessAnalyticsResponse
          | { error?: string }
          | null;
        if (!res.ok) {
          const msg =
            body && 'error' in body && typeof body.error === 'string'
              ? body.error
              : 'Could not load sales analytics.';
          throw new Error(msg);
        }
        return body as BusinessAnalyticsResponse;
      })
      .then((analytics) => {
        setFetchResult({
          key: currentFilterKey,
          nonce: refreshNonce,
          data: analytics,
          error: null,
        });
      })
      .catch((err: unknown) => {
        if ((err as { name?: string })?.name === 'AbortError') return;
        setFetchResult((prev) => ({
          key: currentFilterKey,
          nonce: refreshNonce,
          data: prev?.data ?? null,
          error: err instanceof Error ? err.message : 'Could not load sales analytics.',
        }));
      });

    return () => controller.abort();
  }, [
    currentFilterKey,
    filterState.from,
    filterState.preset,
    filterState.to,
    filterState.warehouseId,
    refreshNonce,
    scope.organizationId,
    scope.ownerId,
    shouldFetch,
  ]);

  const data = fetchResult?.data ?? initialData ?? null;
  const error = matchesCurrentFetch ? fetchResult.error : null;
  const loading = shouldFetch;

  const activeTab = filterState.activeTab ?? 'top';
  const hasTransferSuggestions = (data?.transferSuggestions?.length ?? 0) > 0;
  const showRestockChecklist = restockChecklistOverride ?? hasTransferSuggestions;

  const hasExpensesData = Boolean(
    data &&
      (data.kpis.totalExpenses !== undefined ||
        data.kpis.netOperatingProfit !== undefined ||
        (data.expensesByCategory && data.expensesByCategory.length > 0)),
  );
  const netOperatingProfitValue =
    data?.kpis.netOperatingProfit !== undefined
      ? data.kpis.netOperatingProfit
      : data?.kpis.grossProfit !== null && data?.kpis.grossProfit !== undefined
        ? data.kpis.grossProfit - (data.kpis.totalExpenses ?? 0)
        : null;
  const hasCollectedBreakdown = Boolean(
    data &&
      (data.kpis.cashCollected !== undefined ||
        data.kpis.transferCollected !== undefined ||
        data.kpis.posTerminalCollected !== undefined),
  );

  const transferCoveredByKey = React.useMemo(() => {
    const map = new Map<string, number>();
    for (const suggestion of data?.transferSuggestions ?? []) {
      const key = `${suggestion.productId}:${suggestion.toWarehouseId}`;
      map.set(key, (map.get(key) ?? 0) + suggestion.suggestedTransferQty);
    }
    return map;
  }, [data?.transferSuggestions]);

  const remainingRestockItems = React.useMemo(() => {
    return (data?.lowStockItems ?? [])
      .map((item) => {
        const key = `${item.productId}:${item.warehouseId}`;
        const needed = computeSuggestedRestockQty(item);
        const coveredByTransfer = transferCoveredByKey.get(key) ?? 0;
        const remainingQty = Math.max(0, needed - coveredByTransfer);
        return { item, needed, coveredByTransfer, remainingQty };
      })
      .filter((entry) => entry.remainingQty > 0);
  }, [data?.lowStockItems, transferCoveredByKey]);

  const handlePresetSelect = (preset: AnalyticsPreset) => {
    if (preset === 'custom') {
      const defaults = defaultCustomDates();
      onFilterChange({
        ...filterState,
        preset: 'custom',
        from: filterState.from ?? defaults.from,
        to: filterState.to ?? defaults.to,
      });
      return;
    }
    onFilterChange({
      ...filterState,
      preset,
      from: undefined,
      to: undefined,
    });
  };

  const handleWarehouseChange = (event: React.ChangeEvent<HTMLSelectElement>) => {
    onFilterChange({
      ...filterState,
      warehouseId: event.target.value,
    });
  };

  const handleTabSelect = (tab: 'top' | 'slow' | 'low_stock') => {
    onFilterChange({
      ...filterState,
      activeTab: tab,
    });
  };

  const paymentChartData = React.useMemo(
    () =>
      (data?.paymentMix ?? []).map((item) => ({
        ...item,
        label: PAYMENT_METHOD_LABELS[item.method] ?? item.method,
      })),
    [data?.paymentMix],
  );

  return (
    <section
      aria-label="Business analytics"
      className="flex flex-col gap-4 text-[var(--c-text)]"
      data-testid="analytics-canvas"
    >
      {/* Header & Filter Bar */}
      <div className="flex flex-col gap-3 rounded-xl border border-[var(--c-border)] bg-[var(--c-surface)] p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold tracking-tight text-[var(--c-text)]">
                Sales &amp; Stock Analytics
              </h2>
              {data && (
                <span
                  data-testid="timezone-badge"
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--c-border)] bg-[var(--c-surfaceAlt)] px-2 py-0.5 text-[11px] font-medium text-[var(--c-textMuted)]"
                >
                  <Clock className="h-3 w-3" aria-hidden="true" />
                  {data.timezone ?? 'Africa/Lagos'}
                </span>
              )}
            </div>
            {data && (
              <p className="text-xs text-[var(--c-textMuted)]">
                {data.period.label} ({data.period.from} to {data.period.to})
              </p>
            )}
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!isOnline || loading}
            onClick={() => setRefreshNonce((n) => n + 1)}
            className="min-h-11 px-3"
          >
            <RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} aria-hidden="true" />
            Refresh
          </Button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Date range">
            {PRESET_OPTIONS.map((option) => {
              const selected = filterState.preset === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => handlePresetSelect(option.value)}
                  className={cn(
                    'min-h-11 rounded-lg border px-3 text-sm font-medium transition-colors',
                    selected
                      ? 'border-[var(--c-primary)] bg-[var(--c-primary)] text-[var(--c-primaryFg)]'
                      : 'border-[var(--c-border)] bg-[var(--c-surfaceAlt)] text-[var(--c-text)] hover:border-[var(--c-borderStrong)]',
                  )}
                >
                  {option.label}
                </button>
              );
            })}
          </div>

          <div className="min-w-[180px] flex-1 sm:max-w-[240px]">
            <NativeSelect
              aria-label="Filter by warehouse"
              value={filterState.warehouseId || 'all'}
              onChange={handleWarehouseChange}
              className="min-h-11 text-base md:text-sm"
            >
              <option value="all">All warehouses</option>
              {(data?.warehouses ?? []).map((wh) => (
                <option key={wh.id} value={wh.id}>
                  {wh.name}
                  {wh.isMain ? ' (Main)' : ''}
                </option>
              ))}
            </NativeSelect>
          </div>
        </div>

        {filterState.preset === 'custom' && (
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <label className="flex flex-col gap-1 text-xs font-medium text-[var(--c-textMuted)]">
              From date
              <input
                type="date"
                value={filterState.from ?? ''}
                max={filterState.to ?? undefined}
                onChange={(event) =>
                  onFilterChange({ ...filterState, from: event.target.value })
                }
                className="min-h-11 rounded-lg border border-[var(--c-border)] bg-[var(--c-surface)] px-3 text-base text-[var(--c-text)] md:text-sm"
              />
            </label>
            <label className="flex flex-col gap-1 text-xs font-medium text-[var(--c-textMuted)]">
              To date
              <input
                type="date"
                value={filterState.to ?? ''}
                min={filterState.from ?? undefined}
                onChange={(event) =>
                  onFilterChange({ ...filterState, to: event.target.value })
                }
                className="min-h-11 rounded-lg border border-[var(--c-border)] bg-[var(--c-surface)] px-3 text-base text-[var(--c-text)] md:text-sm"
              />
            </label>
          </div>
        )}
      </div>

      {!isOnline && (
        <div
          role="status"
          className="flex items-center gap-2 rounded-xl border border-[var(--c-border)] bg-[var(--c-surfaceAlt)] px-3.5 py-2.5 text-xs text-[var(--c-text)]"
        >
          <WifiOff className="h-4 w-4 shrink-0 text-[var(--c-warn-ink)]" aria-hidden="true" />
          <span>
            {data
              ? 'You are offline — showing the last loaded figures. Reconnect to change filters or refresh.'
              : 'You are offline — reconnect to load sales and stock analytics.'}
          </span>
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--c-border)] bg-[var(--c-surface)] px-4 py-3 text-sm text-[var(--c-danger-ink)]"
        >
          <span>{error}</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setRefreshNonce((n) => n + 1)}
            className="min-h-11 px-3"
          >
            Try again
          </Button>
        </div>
      )}

      {loading && !data && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2" aria-busy="true">
          {[0, 1, 2, 3].map((idx) => (
            <div
              key={idx}
              className="flex flex-col gap-2 rounded-xl border border-[var(--c-border)] bg-[var(--c-surface)] p-4"
            >
              <Skeleton className="h-3.5 w-24" />
              <Skeleton className="h-7 w-28" />
              <Skeleton className="h-3.5 w-32" />
            </div>
          ))}
        </div>
      )}

      {data && (
        <>
          {/* 4 KPI Cards (2x2 generous grid for 62% Split Command Canvas) */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5 rounded-xl border border-[var(--c-border)] bg-[var(--c-surface)] p-4">
              <span className="text-xs font-medium text-[var(--c-textMuted)]">Net Revenue</span>
              <span className="tt-tabular text-xl font-bold text-[var(--c-text)]">
                {formatCurrency(data.kpis.netRevenue)}
              </span>
              <DeltaIndicator value={data.kpis.deltas.netRevenuePercent} />
              <span className="tt-tabular text-xs text-[var(--c-textMuted)]">
                Collected {formatCurrency(data.kpis.collectedAmount)}
                {data.kpis.outstandingBalance > 0
                  ? ` · Unpaid ${formatCurrency(data.kpis.outstandingBalance)}`
                  : ''}
              </span>
              {data.kpis.reversalsCount > 0 && (
                <span className="tt-tabular text-xs text-[var(--c-warn-ink)]">
                  {data.kpis.reversalsCount} reversal{data.kpis.reversalsCount === 1 ? '' : 's'} (
                  {formatCurrency(data.kpis.reversalsTotal)}) excluded
                </span>
              )}
            </div>

            <div className="flex flex-col gap-1.5 rounded-xl border border-[var(--c-border)] bg-[var(--c-surface)] p-4">
              <span className="text-xs font-medium text-[var(--c-textMuted)]">Transactions</span>
              <span className="tt-tabular text-xl font-bold text-[var(--c-text)]">
                {data.kpis.transactionCount.toLocaleString()}
              </span>
              <DeltaIndicator value={data.kpis.deltas.transactionCountPercent} />
              <span className="tt-tabular text-xs text-[var(--c-textMuted)]">
                Avg basket {formatCurrency(data.kpis.averageBasket)}
              </span>
            </div>

            <div className="flex flex-col gap-1.5 rounded-xl border border-[var(--c-border)] bg-[var(--c-surface)] p-4">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-[var(--c-textMuted)]">
                  Gross Profit &amp; Margin
                </span>
                <span
                  data-testid="cost-coverage-badge"
                  className={cn(
                    'tt-tabular shrink-0 whitespace-nowrap rounded-md border border-[var(--c-border)] bg-[var(--c-surfaceAlt)] px-2 py-0.5 text-[11px] font-semibold',
                    data.kpis.costCoveragePercent >= 90
                      ? 'text-[var(--c-success-ink)]'
                      : 'text-[var(--c-warn-ink)]',
                  )}
                >
                  {data.kpis.costCoveragePercent.toFixed(1)}% costed
                </span>
              </div>
              <span className="tt-tabular text-xl font-bold text-[var(--c-text)]">
                {data.kpis.grossProfit !== null
                  ? formatCurrency(data.kpis.grossProfit)
                  : 'Cost missing'}
              </span>
              <DeltaIndicator value={data.kpis.deltas.grossProfitPercent} />
              <span className="tt-tabular text-xs text-[var(--c-textMuted)]">
                {data.kpis.grossMarginPercent !== null
                  ? `${data.kpis.grossMarginPercent.toFixed(1)}% margin on costed sales`
                  : 'Add buying costs to calculate margin'}
              </span>
            </div>

            <div className="flex flex-col gap-1.5 rounded-xl border border-[var(--c-border)] bg-[var(--c-surface)] p-4">
              <span className="text-xs font-medium text-[var(--c-textMuted)]">
                Low-Stock Alerts
              </span>
              <span className="tt-tabular text-xl font-bold text-[var(--c-text)]">
                {data.kpis.lowStockCount.toLocaleString()}
              </span>
              <span className="text-xs text-[var(--c-textMuted)]">
                {data.kpis.lowStockCount === 0
                  ? 'All tracked items above reorder point'
                  : 'At or below minimum stock level'}
              </span>
            </div>

            {hasExpensesData && (
              <div
                data-testid="net-operating-profit-card"
                className="flex flex-col gap-1.5 rounded-xl border border-[var(--c-border)] bg-[var(--c-surface)] p-4 sm:col-span-2"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-medium text-[var(--c-textMuted)]">
                    Net Operating Profit (After Shop Expenses)
                  </span>
                  <span className="tt-tabular text-xs text-[var(--c-textMuted)]">
                    {data.kpis.expenseCount !== undefined
                      ? `${data.kpis.expenseCount.toLocaleString()} shop expense${data.kpis.expenseCount === 1 ? '' : 's'}`
                      : 'Shop expenses'}
                    : {formatCurrency(data.kpis.totalExpenses ?? 0)}
                  </span>
                </div>
                <span
                  className={cn(
                    'tt-tabular text-xl font-bold',
                    netOperatingProfitValue !== null && netOperatingProfitValue < 0
                      ? 'text-[var(--c-danger-ink)]'
                      : 'text-[var(--c-text)]',
                  )}
                >
                  {netOperatingProfitValue !== null
                    ? formatCurrency(netOperatingProfitValue)
                    : 'Cost missing'}
                </span>
                <span className="tt-tabular text-xs text-[var(--c-textMuted)]">
                  {data.kpis.grossProfit !== null
                    ? `Gross profit ${formatCurrency(data.kpis.grossProfit)} minus ${formatCurrency(data.kpis.totalExpenses ?? 0)} shop expenses`
                    : 'Add buying costs to calculate net operating profit after expenses'}
                </span>
              </div>
            )}
          </div>

          {hasExpensesData && ((data.expensesByCategory?.length ?? 0) > 0 || (data.kpis.totalExpenses ?? 0) > 0) && (
            <div
              data-testid="shop-expenses-card"
              className="flex flex-col gap-3 rounded-xl border border-[var(--c-border)] bg-[var(--c-surface)] p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-[var(--c-text)]">Shop Expenses</h3>
                  <p className="tt-tabular text-xs text-[var(--c-textMuted)]">
                    Total {formatCurrency(data.kpis.totalExpenses ?? 0)} in period
                  </p>
                </div>
                <Link
                  href="/shop-expenses"
                  className="inline-flex min-h-11 items-center gap-1 rounded-lg border border-[var(--c-border)] bg-[var(--c-surfaceAlt)] px-3 text-xs font-medium text-[var(--c-text)] hover:border-[var(--c-borderStrong)]"
                >
                  Open expenses
                  <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                </Link>
              </div>
              {data.expensesByCategory && data.expensesByCategory.length > 0 ? (
                <ul className="divide-y divide-[var(--c-border)]">
                  {data.expensesByCategory.map((expense) => {
                    const totalExp = data.kpis.totalExpenses ?? 0;
                    const share = totalExp > 0 ? Math.min(100, Math.round((expense.amount / totalExp) * 100)) : 0;
                    return (
                      <li key={expense.category} className="flex items-center justify-between gap-3 py-2 text-sm">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate font-medium text-[var(--c-text)]">
                              {expense.category}
                            </span>
                            <span className="tt-tabular shrink-0 font-semibold text-[var(--c-text)]">
                              {formatCurrency(expense.amount)}
                            </span>
                          </div>
                          <div className="mt-1 flex items-center gap-2">
                            <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[var(--c-surfaceAlt)]">
                              <div
                                className="h-full rounded-full bg-[var(--c-chart2)]"
                                style={{ width: `${share}%` }}
                              />
                            </div>
                            <span className="tt-tabular shrink-0 text-xs text-[var(--c-textMuted)]">
                              {expense.count} {expense.count === 1 ? 'entry' : 'entries'}
                            </span>
                          </div>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p className="text-xs text-[var(--c-textMuted)]">
                  No shop expenses recorded in this period.
                </p>
              )}
            </div>
          )}

          {/* Charts */}
          <div className="grid grid-cols-1 gap-4 2xl:grid-cols-3">
            <div className="flex flex-col gap-3 rounded-xl border border-[var(--c-border)] bg-[var(--c-surface)] p-4 2xl:col-span-2">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-[var(--c-text)]">Sales Trend</h3>
                <span className="text-xs text-[var(--c-textMuted)]">
                  Daily revenue{data.kpis.grossProfit !== null ? ' & gross profit' : ''}
                </span>
              </div>
              <div className="h-[240px] w-full min-w-0">
                <ResponsiveContainer width="100%" height={240}>
                  <AreaChart
                    data={data.dailySeries}
                    margin={{ top: 8, right: 8, left: 0, bottom: 0 }}
                  >
                    <defs>
                      <linearGradient id="analytics-rev-grad" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor="var(--c-chart1)" stopOpacity={0.28} />
                        <stop offset="100%" stopColor="var(--c-chart1)" stopOpacity={0} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid
                      strokeDasharray="3 3"
                      stroke="var(--c-border)"
                      vertical={false}
                    />
                    <XAxis
                      dataKey="label"
                      tick={{ fontSize: 11, fill: 'var(--c-textMuted)' }}
                      tickLine={false}
                      axisLine={false}
                      minTickGap={16}
                    />
                    <YAxis
                      tick={{ fontSize: 11, fill: 'var(--c-textMuted)' }}
                      tickLine={false}
                      axisLine={false}
                      tickFormatter={(v) => formatCompactAxisValue(Number(v))}
                      width={52}
                    />
                    <Tooltip
                      formatter={(value, name) => [
                        formatCurrency(Number(value ?? 0)),
                        name === 'netRevenue' ? 'Net revenue' : 'Gross profit',
                      ]}
                      contentStyle={{
                        backgroundColor: 'var(--c-surface)',
                        border: '1px solid var(--c-border)',
                        borderRadius: '10px',
                        color: 'var(--c-text)',
                        fontSize: '12px',
                      }}
                    />
                    <Area
                      type="monotone"
                      dataKey="netRevenue"
                      stroke="var(--c-chart1)"
                      strokeWidth={2}
                      fill="url(#analytics-rev-grad)"
                    />
                    {data.kpis.grossProfit !== null && (
                      <Area
                        type="monotone"
                        dataKey="grossProfit"
                        stroke="var(--c-chart3)"
                        strokeWidth={1.75}
                        strokeDasharray="4 4"
                        fill="none"
                        connectNulls={false}
                      />
                    )}
                  </AreaChart>
                </ResponsiveContainer>
              </div>
            </div>

            <div className="flex flex-col gap-3 rounded-xl border border-[var(--c-border)] bg-[var(--c-surface)] p-4">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-[var(--c-text)]">Payment Mix</h3>
                <span className="text-xs text-[var(--c-textMuted)]">By total sales</span>
              </div>
              {paymentChartData.length === 0 ? (
                <div className="flex h-[240px] items-center justify-center text-sm text-[var(--c-textMuted)]">
                  No completed sales in this period.
                </div>
              ) : (
                <div className="h-[240px] w-full min-w-0">
                  <ResponsiveContainer width="100%" height={240}>
                    <BarChart
                      data={paymentChartData}
                      margin={{ top: 8, right: 8, left: 0, bottom: 0 }}
                    >
                      <CartesianGrid
                        strokeDasharray="3 3"
                        stroke="var(--c-border)"
                        vertical={false}
                      />
                      <XAxis
                        dataKey="label"
                        tick={{ fontSize: 11, fill: 'var(--c-textMuted)' }}
                        tickLine={false}
                        axisLine={false}
                      />
                      <YAxis
                        tick={{ fontSize: 11, fill: 'var(--c-textMuted)' }}
                        tickLine={false}
                        axisLine={false}
                        tickFormatter={(v) => formatCompactAxisValue(Number(v))}
                        width={48}
                      />
                      <Tooltip
                        formatter={(value) => [formatCurrency(Number(value ?? 0)), 'Total']}
                        contentStyle={{
                          backgroundColor: 'var(--c-surface)',
                          border: '1px solid var(--c-border)',
                          borderRadius: '10px',
                          color: 'var(--c-text)',
                          fontSize: '12px',
                        }}
                      />
                      <Bar dataKey="amount" radius={[6, 6, 0, 0]}>
                        {paymentChartData.map((entry, idx) => (
                          <Cell
                            key={entry.method}
                            fill={CHART_TOKENS[idx % CHART_TOKENS.length]}
                          />
                        ))}
                      </Bar>
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              )}

              {hasCollectedBreakdown && (
                <dl
                  data-testid="collected-channel-breakdown"
                  className="grid grid-cols-1 gap-1.5 border-t border-[var(--c-border)] pt-2.5 text-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-[var(--c-textMuted)]">Cash collected</dt>
                    <dd className="tt-tabular font-semibold text-[var(--c-text)]">
                      {formatCurrency(data.kpis.cashCollected ?? 0)}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-[var(--c-textMuted)]">Bank transfer collected</dt>
                    <dd className="tt-tabular font-semibold text-[var(--c-text)]">
                      {formatCurrency(data.kpis.transferCollected ?? 0)}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-[var(--c-textMuted)]">POS terminal collected</dt>
                    <dd className="tt-tabular font-semibold text-[var(--c-text)]">
                      {formatCurrency(data.kpis.posTerminalCollected ?? 0)}
                    </dd>
                  </div>
                  {(data.kpis.splitUnallocated ?? 0) > 0 && (
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-[var(--c-textMuted)]">Split (unallocated)</dt>
                      <dd className="tt-tabular font-semibold text-[var(--c-warn-ink)]">
                        {formatCurrency(data.kpis.splitUnallocated!)}
                      </dd>
                    </div>
                  )}
                </dl>
              )}
            </div>
          </div>

          {/* Product & Stock Tabs */}
          <div className="flex flex-col gap-3 rounded-xl border border-[var(--c-border)] bg-[var(--c-surface)] p-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--c-border)] pb-2">
              <div className="flex flex-nowrap items-center gap-1 overflow-x-auto" role="tablist" aria-label="Product performance">
                {[
                  { id: 'top' as const, label: `Top Sellers (${data.topProducts.length})` },
                  { id: 'slow' as const, label: `Slow / Dead Stock (${data.slowProducts.length})` },
                  { id: 'low_stock' as const, label: `Low Stock & Days Left (${data.lowStockItems.length})` },
                ].map((tab) => {
                  const isActive = activeTab === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={isActive}
                      onClick={() => handleTabSelect(tab.id)}
                      className={cn(
                        'min-h-11 shrink-0 whitespace-nowrap rounded-lg px-3 text-sm font-medium transition-colors',
                        isActive
                          ? 'bg-[var(--c-surfaceAlt)] text-[var(--c-primary)] font-semibold'
                          : 'text-[var(--c-textMuted)] hover:text-[var(--c-text)]',
                      )}
                    >
                      {tab.label}
                    </button>
                  );
                })}
              </div>

              {activeTab === 'low_stock' && data.lowStockItems.length > 0 && (
                <Button
                  type="button"
                  variant={showRestockChecklist ? 'outline' : 'default'}
                  size="sm"
                  aria-expanded={showRestockChecklist}
                  onClick={() => setRestockChecklistOverride(!showRestockChecklist)}
                  className="min-h-11 px-3"
                >
                  <ClipboardList className="h-4 w-4" aria-hidden="true" />
                  {showRestockChecklist ? 'Hide restock checklist' : 'Restock checklist'}
                </Button>
              )}
            </div>

            {activeTab === 'top' && (
              <div role="tabpanel" aria-label="Top Sellers" className="tt-responsive-table w-full min-w-0 overflow-x-hidden sm:overflow-x-auto">
                {data.topProducts.length === 0 ? (
                  <p className="py-6 text-center text-sm text-[var(--c-textMuted)]">
                    No itemized product sales in this period.
                  </p>
                ) : (
                  <table className="w-full min-w-0 text-left text-sm sm:min-w-[460px]">
                    <thead>
                      <tr className="border-b border-[var(--c-border)] text-xs text-[var(--c-textMuted)]">
                        <th className="py-2 pr-3 font-medium">Product</th>
                        <th className="py-2 px-3 text-right font-medium">Units</th>
                        <th className="py-2 px-3 text-right font-medium">Revenue</th>
                        <th className="py-2 pl-3 text-right font-medium">Profit</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.topProducts.map((item) => (
                        <tr
                          key={item.productId}
                          className="border-b border-[var(--c-border)] last:border-b-0"
                        >
                          <td data-label="Product" className="py-2.5 pr-3">
                            <div className="font-medium text-[var(--c-text)]">{item.name}</div>
                            {item.sku && (
                              <div className="text-xs text-[var(--c-textMuted)]">{item.sku}</div>
                            )}
                          </td>
                          <td data-label="Units" className="tt-tabular py-2.5 px-3 text-right">
                            {item.unitsSold.toLocaleString()}
                          </td>
                          <td data-label="Revenue" className="tt-tabular py-2.5 px-3 text-right font-medium">
                            {formatCurrency(item.revenue)}
                          </td>
                          <td data-label="Profit" className="tt-tabular py-2.5 pl-3 text-right text-[var(--c-textMuted)]">
                            {item.grossProfit !== null ? formatCurrency(item.grossProfit) : '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            )}

            {activeTab === 'slow' && (
              <div role="tabpanel" aria-label="Slow or Dead Stock" className="tt-responsive-table w-full min-w-0 overflow-x-hidden sm:overflow-x-auto">
                {data.slowProducts.length === 0 ? (
                  <p className="py-6 text-center text-sm text-[var(--c-textMuted)]">
                    No stocked products found in this view.
                  </p>
                ) : (
                  <table className="w-full min-w-0 text-left text-sm sm:min-w-[460px]">
                    <thead>
                      <tr className="border-b border-[var(--c-border)] text-xs text-[var(--c-textMuted)]">
                        <th className="py-2 pr-3 font-medium">Product</th>
                        <th className="py-2 px-3 text-right font-medium">Stock</th>
                        <th className="py-2 px-3 text-right font-medium">Sold in period</th>
                        <th className="py-2 pl-3 text-right font-medium">Last sold</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.slowProducts.map((item) => (
                        <tr
                          key={item.productId}
                          className="border-b border-[var(--c-border)] last:border-b-0"
                        >
                          <td data-label="Product" className="py-2.5 pr-3">
                            <div className="font-medium text-[var(--c-text)]">{item.name}</div>
                            {item.sku && (
                              <div className="text-xs text-[var(--c-textMuted)]">{item.sku}</div>
                            )}
                          </td>
                          <td data-label="Stock" className="tt-tabular py-2.5 px-3 text-right">
                            {item.stock.toLocaleString()}
                          </td>
                          <td data-label="Sold in period" className="tt-tabular py-2.5 px-3 text-right">
                            {item.unitsSold.toLocaleString()}
                          </td>
                          <td data-label="Last sold" className="py-2.5 pl-3 text-right text-[var(--c-textMuted)]">
                            {item.lastSoldAt ? formatDate(item.lastSoldAt) : 'No recorded sale'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            )}

            {activeTab === 'low_stock' && (
              <div role="tabpanel" aria-label="Low Stock and Days Left" className="min-w-0 space-y-4">
                {showRestockChecklist && data.lowStockItems.length > 0 && (
                  <div
                    data-testid="transfer-first-checklist"
                    className="space-y-3 rounded-xl border border-[var(--c-border)] bg-[var(--c-surfaceAlt)] p-3.5 text-sm"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <h3 className="font-semibold text-[var(--c-text)]">
                          Transfer-First Restock Checklist
                        </h3>
                        <p className="text-xs text-[var(--c-textMuted)]">
                          Move surplus stock between warehouses before buying new stock. Unreceived items are never marked as received here.
                        </p>
                      </div>
                    </div>

                    {data.transferSuggestions && data.transferSuggestions.length > 0 && (
                      <div className="space-y-2 rounded-lg border border-[var(--c-border)] bg-[var(--c-surface)] p-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--c-primary)]">
                            <ArrowRightLeft className="h-3.5 w-3.5" aria-hidden="true" />
                            Step 1 — Transfer surplus from another warehouse first
                          </span>
                          <Link
                            href="/transfers"
                            className="inline-flex min-h-11 items-center gap-1 rounded-lg border border-[var(--c-border)] bg-[var(--c-surfaceAlt)] px-3 text-xs font-medium text-[var(--c-text)] hover:border-[var(--c-borderStrong)]"
                          >
                            Open transfers
                            <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                          </Link>
                        </div>
                        <ul className="divide-y divide-[var(--c-border)] text-xs">
                          {data.transferSuggestions.map((suggestion) => (
                            <li
                              key={`${suggestion.productId}:${suggestion.fromWarehouseId}:${suggestion.toWarehouseId}`}
                              className="flex flex-wrap items-center justify-between gap-2 py-2"
                            >
                              <div>
                                <span className="font-medium text-[var(--c-text)]">
                                  Transfer from {suggestion.fromWarehouseName} first
                                </span>
                                <span className="block text-[var(--c-textMuted)]">
                                  {suggestion.productName} ({suggestion.sku}) → {suggestion.toWarehouseName}
                                </span>
                              </div>
                              <div className="tt-tabular text-right">
                                <strong className="block text-[var(--c-text)]">
                                  {suggestion.suggestedTransferQty} units
                                </strong>
                                <span className="text-[var(--c-textMuted)]">
                                  {suggestion.availableSurplus} surplus available
                                </span>
                              </div>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {remainingRestockItems.length > 0 && (
                      <div className="space-y-2 rounded-lg border border-[var(--c-border)] bg-[var(--c-surface)] p-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-[var(--c-text)]">
                            {data.transferSuggestions && data.transferSuggestions.length > 0
                              ? 'Step 2 — Remaining items to purchase / order'
                              : 'Items to purchase / order (not yet received)'}
                          </span>
                          <div className="flex flex-wrap items-center gap-2">
                            <Link
                              href="/purchase-orders"
                              className="inline-flex min-h-11 items-center gap-1 rounded-lg border border-[var(--c-border)] bg-[var(--c-surfaceAlt)] px-3 text-xs font-medium text-[var(--c-text)] hover:border-[var(--c-borderStrong)]"
                            >
                              Open purchase orders
                              <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                            </Link>
                            <Button
                              type="button"
                              size="sm"
                              onClick={() =>
                                onDraftRestock(
                                  remainingRestockItems.map(({ item, remainingQty }) => ({
                                    productId: item.productId,
                                    name: item.name,
                                    sku: item.sku,
                                    warehouseId: item.warehouseId,
                                    suggestedQty: remainingQty,
                                  })),
                                )
                              }
                              className="min-h-11 px-3"
                            >
                              Plan restock order in chat
                            </Button>
                          </div>
                        </div>
                        <ul className="divide-y divide-[var(--c-border)] text-xs">
                          {remainingRestockItems.map(({ item, remainingQty, coveredByTransfer }) => (
                            <li
                              key={`${item.productId}:${item.warehouseId}`}
                              className="flex flex-wrap items-center justify-between gap-2 py-1.5"
                            >
                              <span className="text-[var(--c-text)]">
                                {item.name} ({item.warehouseName})
                                {coveredByTransfer > 0
                                  ? ` · ${coveredByTransfer} covered by transfer`
                                  : ''}
                              </span>
                              <span className="tt-tabular font-medium text-[var(--c-text)]">
                                Order {remainingQty} units
                              </span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                )}
                {data.lowStockItems.length === 0 ? (
                  <p className="py-6 text-center text-sm text-[var(--c-textMuted)]">
                    No products are below their minimum stock level.
                  </p>
                ) : (
                  <div className="tt-responsive-table w-full min-w-0 overflow-x-hidden sm:overflow-x-auto">
                  <table className="w-full min-w-0 text-left text-sm sm:min-w-[540px]">
                    <thead>
                      <tr className="border-b border-[var(--c-border)] text-xs text-[var(--c-textMuted)]">
                        <th className="py-2 pr-3 font-medium">Product</th>
                        <th className="py-2 px-3 font-medium">Warehouse</th>
                        <th className="py-2 px-3 text-right font-medium">Stock / Min</th>
                        <th className="py-2 px-3 text-right font-medium">Days left</th>
                        <th className="py-2 pl-3 text-right font-medium">Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.lowStockItems.map((item) => (
                        <tr
                          key={`${item.productId}:${item.warehouseId}`}
                          className="border-b border-[var(--c-border)] last:border-b-0"
                        >
                          <td data-label="Product" className="py-2.5 pr-3">
                            <div className="font-medium text-[var(--c-text)]">{item.name}</div>
                            {item.sku && (
                              <div className="text-xs text-[var(--c-textMuted)]">{item.sku}</div>
                            )}
                          </td>
                          <td data-label="Warehouse" className="py-2.5 px-3 text-[var(--c-textMuted)]">
                            {item.warehouseName}
                          </td>
                          <td data-label="Stock / Min" className="tt-tabular py-2.5 px-3 text-right font-medium">
                            {item.stock} / {item.minStockLevel}
                          </td>
                          <td data-label="Days left" className="tt-tabular py-2.5 px-3 text-right">
                            {item.estimatedDaysLeft !== null ? (
                              <span
                                className={cn(
                                  'font-medium',
                                  item.estimatedDaysLeft <= 3
                                    ? 'text-[var(--c-danger-ink)]'
                                    : 'text-[var(--c-warn-ink)]',
                                )}
                              >
                                ~{item.estimatedDaysLeft}d
                              </span>
                            ) : (
                              <span className="text-[var(--c-textMuted)]">—</span>
                            )}
                          </td>
                          <td data-label="Action" className="py-2 pl-3 text-right">
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() =>
                                onDraftRestock([
                                  {
                                    productId: item.productId,
                                    name: item.name,
                                    sku: item.sku,
                                    warehouseId: item.warehouseId,
                                    suggestedQty: computeSuggestedRestockQty(item),
                                  },
                                ])
                              }
                              className="min-h-11 px-3"
                            >
                              Draft restock
                            </Button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Drill-Down Links & Limitations */}
          <div className="flex flex-col gap-3 rounded-xl border border-[var(--c-border)] bg-[var(--c-surface)] p-4">
            <div className="flex flex-wrap items-center gap-2">
              <Link
                href="/reports"
                className="inline-flex min-h-11 items-center gap-1 rounded-lg border border-[var(--c-border)] bg-[var(--c-surfaceAlt)] px-3 text-sm font-medium text-[var(--c-text)] hover:border-[var(--c-borderStrong)]"
              >
                Full reports
                <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
              </Link>
              <Link
                href="/sales"
                className="inline-flex min-h-11 items-center gap-1 rounded-lg border border-[var(--c-border)] bg-[var(--c-surfaceAlt)] px-3 text-sm font-medium text-[var(--c-text)] hover:border-[var(--c-borderStrong)]"
              >
                Sales ledger
                <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
              </Link>
              <Link
                href="/inventory"
                className="inline-flex min-h-11 items-center gap-1 rounded-lg border border-[var(--c-border)] bg-[var(--c-surfaceAlt)] px-3 text-sm font-medium text-[var(--c-text)] hover:border-[var(--c-borderStrong)]"
              >
                Inventory
                <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
              </Link>
            </div>

            {data.limitations.length > 0 && (
              <div className="flex items-start gap-2 border-t border-[var(--c-border)] pt-3 text-xs text-[var(--c-textMuted)]">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--c-warn-ink)]" aria-hidden="true" />
                <ul className="flex flex-col gap-1">
                  {data.limitations.map((note, idx) => (
                    <li key={idx}>{note}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </>
      )}
    </section>
  );
}
