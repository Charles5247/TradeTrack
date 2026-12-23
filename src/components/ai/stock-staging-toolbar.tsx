'use client';

import { useEffect, useRef, useState } from 'react';
import { Check, Percent, Search, Sparkles, Tag } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import { useCopy } from '@/i18n/text';
import {
  localPriceAreaSchema,
  localPriceDefaultSchema,
  NIGERIAN_STATES,
} from '@/lib/ai/local-price-contract';
import {
  marketPriceBatchRequestSchema,
  marketPriceBatchResponseSchema,
  type MarketPriceItemResult,
} from '@/lib/ai/market-price-contract';
import type { StockReviewRow, StockReviewScope } from '@/lib/ai/stock-review-draft';
import { cn } from '@/lib/utils/cn';

export type StockStagingFilter =
  | 'all'
  | 'attention'
  | 'missing_price'
  | 'duplicates'
  | 'ready';

export interface StockStagingCounts {
  all: number;
  attention: number;
  missing_price: number;
  duplicates: number;
  ready: number;
}

export interface StockStagingToolbarProps {
  scope: StockReviewScope;
  rows: StockReviewRow[];
  counts: StockStagingCounts;
  currentFilter: StockStagingFilter;
  onFilterChange: (filter: StockStagingFilter) => void;
  readyCount: number;
  onSelectReady: () => void;
  selectReadyDisabled: boolean;
  selectReadyDescribedBy?: string;
  bulk: boolean;
  searchQuery: string;
  onSearchQueryChange: (value: string) => void;
  isOnline: boolean;
  locked: boolean;
  defaultWarehouseId?: string;
  onApplyBulkMarkup: (percent: number) => number;
  onMarketPricesLoaded: (results: Record<string, MarketPriceItemResult>) => void;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MARKUP_PRESETS = [10, 15, 20, 25] as const;
const MAX_BATCH_SIZE = 20;

function validPositiveCost(value: string): boolean {
  return /^\d+(?:\.\d{1,2})?$/.test(value.trim()) && Number(value) > 0 && Number(value) <= 9_999_999_999.99;
}

function isMissingSellingPrice(row: StockReviewRow): boolean {
  return (
    row.state === 'draft' &&
    !row.resolution &&
    row.mode === 'new' &&
    !/^\d+(?:\.\d{1,2})?$/.test(row.sellingPrice.trim())
  );
}

export function StockStagingToolbar({
  scope,
  rows,
  counts,
  currentFilter,
  onFilterChange,
  readyCount,
  onSelectReady,
  selectReadyDisabled,
  selectReadyDescribedBy,
  bulk,
  searchQuery,
  onSearchQueryChange,
  isOnline,
  locked,
  defaultWarehouseId,
  onApplyBulkMarkup,
  onMarketPricesLoaded,
}: StockStagingToolbarProps) {
  const copy = useCopy();
  const [state, setState] = useState<string>('Lagos');
  const [city, setCity] = useState<string>('');
  const [areaEdited, setAreaEdited] = useState(false);
  const [showAreaConfig, setShowAreaConfig] = useState(false);
  const [customMarkup, setCustomMarkup] = useState<string>('');
  const [markupNotice, setMarkupNotice] = useState<string>('');
  const [priceBusy, setPriceBusy] = useState(false);
  const [priceProgress, setPriceProgress] = useState<{ done: number; total: number } | null>(null);
  const [priceStatus, setPriceStatus] = useState<string>('');
  const [priceError, setPriceError] = useState<string>('');

  const mounted = useRef(true);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      abortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!isOnline || areaEdited || !defaultWarehouseId || !UUID_RE.test(defaultWarehouseId)) {
      return;
    }
    const controller = new AbortController();
    void fetch(`/api/ai/local-prices?warehouseId=${encodeURIComponent(defaultWarehouseId)}`, {
      headers: {
        'X-Track-Expected-Owner': scope.ownerId,
        'X-Track-Expected-Organization': scope.organizationId,
      },
      cache: 'no-store',
      signal: controller.signal,
    })
      .then(async res => {
        if (!res.ok) return;
        const parsed = localPriceDefaultSchema.safeParse(await res.json());
        if (parsed.success && parsed.data.area && !controller.signal.aborted && mounted.current) {
          setState(parsed.data.area.state);
          setCity(parsed.data.area.city ?? '');
        }
      })
      .catch(() => {
        /* Default Lagos/Kano remains selectable even when default area is unavailable. */
      });
    return () => controller.abort();
  }, [areaEdited, defaultWarehouseId, isOnline, scope.organizationId, scope.ownerId]);

  const missingPriceRows = rows.filter(isMissingSellingPrice);
  const costedMissingPriceCount = missingPriceRows.filter(row => validPositiveCost(row.unitCost)).length;

  const handleApplyMarkup = (percent: number) => {
    if (locked || !Number.isFinite(percent) || percent < 0 || percent > 500) return;
    const updatedCount = onApplyBulkMarkup(percent);
    if (updatedCount > 0) {
      setMarkupNotice(
        `Applied +${percent}% markup to ${updatedCount} costed item${updatedCount === 1 ? '' : 's'}.`,
      );
    } else {
      setMarkupNotice('No costed items with missing selling prices to update.');
    }
  };

  const handleSuggestMarketPrices = async () => {
    if (priceBusy || locked || !isOnline || missingPriceRows.length === 0) return;
    const parsedArea = localPriceAreaSchema.safeParse({
      state,
      ...(city.trim() ? { city: city.trim() } : {}),
    });
    if (!parsedArea.success) {
      setPriceError('Choose a Nigerian state and check the city name.');
      setShowAreaConfig(true);
      return;
    }

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setPriceBusy(true);
    setPriceError('');
    setPriceStatus('');
    setMarkupNotice('');

    const totalItems = missingPriceRows.length;
    const totalBatches = Math.ceil(totalItems / MAX_BATCH_SIZE);
    setPriceProgress({ done: 0, total: totalBatches });

    const aggregated: Record<string, MarketPriceItemResult> = {};
    try {
      for (let batchIdx = 0; batchIdx < totalBatches; batchIdx += 1) {
        if (controller.signal.aborted || !mounted.current) return;
        const slice = missingPriceRows.slice(
          batchIdx * MAX_BATCH_SIZE,
          (batchIdx + 1) * MAX_BATCH_SIZE,
        );
        // Strictly public product identity only — zero unitCost, supplier, or orgId.
        const payload = marketPriceBatchRequestSchema.parse({
          area: parsedArea.data,
          items: slice.map(row => ({
            clientKey: row.receiptId,
            name: (row.newName || row.source).trim().slice(0, 160) || 'Product',
            stockUnit: row.stockUnit || 'piece',
          })),
        });

        const response = await fetch('/api/ai/market-prices', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Track-Expected-Owner': scope.ownerId,
            'X-Track-Expected-Organization': scope.organizationId,
          },
          body: JSON.stringify(payload),
          cache: 'no-store',
          signal: controller.signal,
        });

        const body = await response.json().catch(() => null);
        if (!response.ok) {
          throw new Error(
            typeof body?.error === 'string'
              ? body.error
              : 'Could not check Nigerian market prices right now.',
          );
        }
        const parsedResponse = marketPriceBatchResponseSchema.parse(body);
        for (const result of parsedResponse.results) {
          aggregated[result.clientKey] = result;
        }

        if (mounted.current && !controller.signal.aborted) {
          setPriceProgress({ done: batchIdx + 1, total: totalBatches });
          onMarketPricesLoaded({ ...aggregated });
        }
      }

      if (mounted.current && !controller.signal.aborted) {
        const resultList = Object.values(aggregated);
        const suggestedCount = resultList.filter(
          item => item.suggestedPriceNgn !== null && item.status !== 'no_market_offer',
        ).length;
        setPriceStatus(
          suggestedCount > 0
            ? `Found market price suggestions for ${suggestedCount} of ${resultList.length} item${resultList.length === 1 ? '' : 's'} (${parsedArea.data.city ? `${parsedArea.data.city}, ` : ''}${parsedArea.data.state}).`
            : `No public online offers matched in ${parsedArea.data.state} — use the quick markup bar below.`,
        );
      }
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === 'AbortError') return;
      if (mounted.current) {
        setPriceError(
          cause instanceof Error
            ? cause.message
            : 'Could not check market prices. You can still use the quick markup bar.',
        );
      }
    } finally {
      if (mounted.current) {
        setPriceBusy(false);
        setPriceProgress(null);
      }
    }
  };

  const filterChips: Array<{ key: StockStagingFilter; label: string; count: number }> = [
    { key: 'all', label: 'All items', count: counts.all },
    { key: 'attention', label: 'Needs attention', count: counts.attention },
    { key: 'missing_price', label: 'Missing selling price', count: counts.missing_price },
    { key: 'duplicates', label: 'Duplicates', count: counts.duplicates },
    { key: 'ready', label: 'Ready to approve', count: counts.ready },
  ];

  const customPercentNumber = Number(customMarkup);
  const canApplyCustom =
    !locked &&
    costedMissingPriceCount > 0 &&
    customMarkup.trim() !== '' &&
    Number.isFinite(customPercentNumber) &&
    customPercentNumber >= 0 &&
    customPercentNumber <= 500;

  return (
    <div className="space-y-3 rounded-xl border border-[var(--c-border)] bg-[var(--c-surface)] p-3.5">
      {/* Live filter chips + Select ready */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          role="group"
          aria-label={copy('Filter stock review items')}
          className="flex flex-wrap items-center gap-1.5"
        >
          {filterChips.map(chip => {
            const active = currentFilter === chip.key;
            return (
              <button
                key={chip.key}
                type="button"
                aria-pressed={active}
                onClick={() => onFilterChange(chip.key)}
                className={cn(
                  'inline-flex min-h-11 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors',
                  active
                    ? 'border-[var(--c-primary)] bg-[color-mix(in_oklch,var(--c-primary)_11%,var(--c-surface))] font-semibold text-[var(--c-primary)]'
                    : 'border-[var(--c-border)] bg-[var(--c-surfaceAlt)] text-[var(--c-textMuted)] hover:border-[var(--c-borderStrong)] hover:text-[var(--c-text)]',
                )}
              >
                {copy(chip.label)}{' '}
                <span className="tt-tabular rounded bg-[color-mix(in_oklch,var(--c-primary)_8%,var(--c-surface))] px-1.5 py-0.5 text-[11px] font-semibold">
                  {chip.count}
                </span>
              </button>
            );
          })}
        </div>

        <Button
          type="button"
          variant="ghost"
          aria-describedby={selectReadyDescribedBy}
          disabled={selectReadyDisabled || readyCount === 0}
          onClick={onSelectReady}
          className="min-h-11"
        >
          <Check className="size-4" aria-hidden="true" />
          {copy('Select ready')}
        </Button>
      </div>

      {/* Pricing & Bulk Markup Bar (shown when any new item needs a selling price) */}
      {missingPriceRows.length > 0 && (
        <div
          data-testid="staging-pricing-tools"
          className="space-y-2.5 border-t border-[var(--c-border)] pt-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                disabled={!isOnline || locked || priceBusy}
                onClick={() => void handleSuggestMarketPrices()}
                className="min-h-11 border-[color-mix(in_oklch,var(--c-primary)_40%,var(--c-border))] bg-[color-mix(in_oklch,var(--c-primary)_7%,var(--c-surface))] text-[var(--c-text)]"
              >
                <Sparkles className="size-4 text-[var(--c-primary)]" aria-hidden="true" />
                {priceBusy && priceProgress
                  ? `Checking prices ${priceProgress.done}/${priceProgress.total}...`
                  : copy('Suggest missing selling prices')}
              </Button>

              <button
                type="button"
                onClick={() => setShowAreaConfig(v => !v)}
                aria-expanded={showAreaConfig}
                className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-[var(--c-border)] bg-[var(--c-surfaceAlt)] px-3 text-xs font-medium text-[var(--c-textMuted)] hover:border-[var(--c-borderStrong)] hover:text-[var(--c-text)]"
              >
                <Tag className="size-3.5" aria-hidden="true" />
                <span>
                  {copy('Area')}: {city.trim() ? `${city.trim()}, ` : ''}
                  {state}
                </span>
              </button>
            </div>

            <span className="tt-tabular text-xs text-[var(--c-textMuted)]">
              {missingPriceRows.length} {copy(missingPriceRows.length === 1 ? 'item' : 'items')}{' '}
              {copy('missing selling price')}
            </span>
          </div>

          {showAreaConfig && (
            <div className="grid grid-cols-1 gap-2 rounded-lg border border-[var(--c-border)] bg-[var(--c-surfaceAlt)] p-2.5 sm:grid-cols-2">
              <label className="grid gap-1 text-xs font-medium text-[var(--c-textMuted)]">
                {copy('State or FCT')}
                <NativeSelect
                  aria-label={copy('Market price state')}
                  value={state}
                  disabled={priceBusy}
                  onChange={event => {
                    setAreaEdited(true);
                    setState(event.target.value);
                  }}
                  className="min-h-11 text-base md:text-sm"
                >
                  {NIGERIAN_STATES.map(option => (
                    <option key={option} value={option}>
                      {option}
                    </option>
                  ))}
                </NativeSelect>
              </label>
              <label className="grid gap-1 text-xs font-medium text-[var(--c-textMuted)]">
                {copy('City (optional, e.g. Kano, Ikeja)')}
                <Input
                  aria-label={copy('Market price city')}
                  value={city}
                  maxLength={64}
                  disabled={priceBusy}
                  placeholder="Lagos / Kano"
                  onChange={event => {
                    setAreaEdited(true);
                    setCity(event.target.value);
                  }}
                  className="min-h-11 text-base md:text-sm"
                />
              </label>
            </div>
          )}

          {/* 1-tap Bulk Markup Bar (purely local arithmetic, zero network needed) */}
          {costedMissingPriceCount > 0 && (
            <div
              role="group"
              aria-label={copy('Bulk markup presets')}
              className="flex flex-wrap items-center gap-1.5"
            >
              <span className="inline-flex items-center gap-1 pr-1 text-xs font-medium text-[var(--c-textMuted)]">
                <Percent className="size-3.5" aria-hidden="true" />
                {copy('Quick markup')} ({costedMissingPriceCount}):
              </span>
              {MARKUP_PRESETS.map(pct => (
                <Button
                  key={pct}
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={locked}
                  onClick={() => handleApplyMarkup(pct)}
                  className="tt-tabular min-h-11 px-2.5 text-xs"
                >
                  +{pct}%
                </Button>
              ))}
              <div className="flex items-center gap-1">
                <Input
                  type="number"
                  inputMode="decimal"
                  min="0"
                  max="500"
                  step="0.5"
                  aria-label={copy('Custom markup percentage')}
                  placeholder={copy('Custom %')}
                  value={customMarkup}
                  disabled={locked}
                  onChange={event => setCustomMarkup(event.target.value)}
                  className="tt-tabular min-h-11 w-24 text-base md:text-sm"
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!canApplyCustom}
                  onClick={() => {
                    if (canApplyCustom) handleApplyMarkup(customPercentNumber);
                  }}
                  className="min-h-11 px-3 text-xs"
                >
                  {copy('Apply')}
                </Button>
              </div>
            </div>
          )}

          {priceStatus && (
            <p role="status" className="text-xs text-[var(--c-textMuted)]">
              {priceStatus}
            </p>
          )}
          {markupNotice && (
            <p role="status" className="text-xs font-medium text-[var(--c-success-ink)]">
              {markupNotice}
            </p>
          )}
          {priceError && (
            <p role="alert" className="text-xs text-[var(--c-danger-ink)]">
              {priceError}
            </p>
          )}
        </div>
      )}

      {/* Search filter for bulk reviews */}
      {bulk && (
        <label className="grid gap-1 text-xs font-medium text-[var(--c-textMuted)]">
          <span>{copy('Find an item by name or SKU')}</span>
          <div className="relative">
            <Search
              className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-[var(--c-textMuted)]"
              aria-hidden="true"
            />
            <Input
              type="search"
              value={searchQuery}
              onChange={event => onSearchQueryChange(event.target.value)}
              className="min-h-11 pl-9 text-base md:text-sm"
            />
          </div>
        </label>
      )}
    </div>
  );
}
