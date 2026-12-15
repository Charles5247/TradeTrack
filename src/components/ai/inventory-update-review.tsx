'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  Clock3,
  RefreshCw,
  WifiOff,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import { Badge } from '@/components/ui/badge';
import { useCopy } from '@/i18n/text';
import type {
  InventoryOperationRecord,
  InventoryPreviewItem,
  InventoryUpdateRequestItem,
} from '@/lib/ai/inventory-update-contract';

export interface InventoryUpdateReviewProps {
  scope: { ownerId: string; organizationId: string };
  operation: InventoryOperationRecord;
  isOnline: boolean;
  onOperationChange: (next: InventoryOperationRecord) => void;
  onRefreshPreview: (items: InventoryUpdateRequestItem[]) => Promise<void>;
  onClose?: () => void;
}

const REASON_OPTIONS = [
  { value: 'stock_count', label: 'Stock count' },
  { value: 'damage', label: 'Damage' },
  { value: 'expired', label: 'Expired' },
  { value: 'shrinkage', label: 'Shrinkage / loss' },
  { value: 'return', label: 'Customer return' },
  { value: 'other', label: 'Other' },
] as const;

type StockReasonCode = (typeof REASON_OPTIONS)[number]['value'];

function formatNairaFromMinor(minor: number): string {
  const value = minor / 100;
  return `₦${value.toLocaleString('en-NG', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function itemKey(item: InventoryPreviewItem, index: number): string {
  return `${item.kind}:${item.productId}:${'warehouseId' in item ? item.warehouseId : 'all'}:${index}`;
}

function itemTypeLabel(kind: InventoryPreviewItem['kind']): string {
  switch (kind) {
    case 'stock_adjustment':
      return 'Stock adjustment';
    case 'reorder_level_update':
      return 'Reorder alert';
    case 'selling_price_update':
      return 'Selling price';
  }
}

function statusBadgeVariant(status: InventoryOperationRecord['status']) {
  switch (status) {
    case 'executed':
      return 'success';
    case 'conflict':
    case 'expired':
      return 'destructive';
    case 'approved':
      return 'warning';
    default:
      return 'info';
  }
}

export function InventoryUpdateReview(props: InventoryUpdateReviewProps) {
  return (
    <InventoryUpdateReviewInner
      key={`${props.operation.operationId}:${props.operation.reviewDigest}`}
      {...props}
    />
  );
}

function InventoryUpdateReviewInner({
  scope,
  operation,
  isOnline,
  onOperationChange,
  onRefreshPreview,
  onClose,
}: InventoryUpdateReviewProps) {
  const copy = useCopy();
  const [reasonEdits, setReasonEdits] = useState<
    Record<number, { reasonCode: StockReasonCode; note: string }>
  >({});
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [lostResponsePending, setLostResponsePending] = useState(false);
  const [error, setError] = useState('');
  const [errorCode, setErrorCode] = useState('');
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const hasReasonEdits = useMemo(() => {
    return Object.entries(reasonEdits).some(([idxStr, edit]) => {
      const item = operation.previewItems[Number(idxStr)];
      if (!item || item.kind !== 'stock_adjustment') return false;
      return edit.reasonCode !== item.reasonCode || edit.note.trim() !== item.note.trim();
    });
  }, [operation.previewItems, reasonEdits]);

  const invalidNoteIndex = useMemo(() => {
    return operation.previewItems.findIndex((item, index) => {
      if (item.kind !== 'stock_adjustment') return false;
      const effectiveNote = (reasonEdits[index]?.note ?? item.note).trim();
      return effectiveNote.length < 3 || effectiveNote.length > 300;
    });
  }, [operation.previewItems, reasonEdits]);

  const buildRequestItems = (): InventoryUpdateRequestItem[] => {
    return operation.requestedItems.map((req, index) => {
      if (req.kind !== 'stock_adjustment') return req;
      const edit = reasonEdits[index];
      if (!edit) return req;
      return {
        ...req,
        reasonCode: edit.reasonCode,
        note: edit.note.trim(),
      };
    });
  };

  const headers = {
    'Content-Type': 'application/json',
    'X-Track-Expected-Owner': scope.ownerId,
    'X-Track-Expected-Organization': scope.organizationId,
  };

  const checkOperationStatus = async () => {
    if (!isOnline || busy) return;
    setBusy(true);
    setError('');
    try {
      const response = await fetch('/api/ai/inventory-updates', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          action: 'status',
          operationId: operation.operationId,
        }),
      });
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || 'Could not check update status.');
      }
      if (mounted.current && data.operation) {
        setLostResponsePending(false);
        onOperationChange(data.operation as InventoryOperationRecord);
      }
    } catch (cause) {
      if (mounted.current) {
        setError(cause instanceof Error ? cause.message : 'Could not check update status.');
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const handleRefresh = async () => {
    if (!isOnline || refreshing || busy || invalidNoteIndex !== -1) return;
    setRefreshing(true);
    setError('');
    setErrorCode('');
    try {
      await onRefreshPreview(buildRequestItems());
    } catch (cause) {
      if (mounted.current) {
        setError(cause instanceof Error ? cause.message : 'Could not refresh preview.');
      }
    } finally {
      if (mounted.current) setRefreshing(false);
    }
  };

  const handleApproveAndApply = async () => {
    if (!isOnline || busy || refreshing || hasReasonEdits || invalidNoteIndex !== -1) return;
    setBusy(true);
    setError('');
    setErrorCode('');
    try {
      let currentOp = operation;
      if (currentOp.status === 'previewed') {
        const approveRes = await fetch('/api/ai/inventory-updates', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            action: 'approve',
            operationId: currentOp.operationId,
            reviewDigest: currentOp.reviewDigest,
          }),
        });
        let approveData: { error?: string; code?: string; operation?: InventoryOperationRecord };
        try {
          approveData = await approveRes.json();
        } catch {
          setLostResponsePending(true);
          throw new Error('Connection interrupted while approving. Check original status before retrying.');
        }
        if (!approveRes.ok) {
          if (approveData.operation && mounted.current) {
            onOperationChange(approveData.operation);
          }
          if (mounted.current && approveData.code) {
            setErrorCode(approveData.code);
          }
          throw new Error(approveData.error || 'Could not approve changes.');
        }
        if (approveData.operation) {
          currentOp = approveData.operation;
          if (mounted.current) onOperationChange(currentOp);
        }
      }

      if (currentOp.status === 'executed') return;

      let executeRes: Response;
      try {
        executeRes = await fetch('/api/ai/inventory-updates', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            action: 'execute',
            operationId: currentOp.operationId,
            reviewDigest: currentOp.reviewDigest,
            confirm: true,
          }),
        });
      } catch {
        // Transport timeout/drop after approval: recover status before allowing retry.
        try {
          const statusRes = await fetch('/api/ai/inventory-updates', {
            method: 'POST',
            headers,
            body: JSON.stringify({ action: 'status', operationId: currentOp.operationId }),
          });
          if (statusRes.ok) {
            const statusData = await statusRes.json();
            if (mounted.current && statusData.operation) {
              onOperationChange(statusData.operation as InventoryOperationRecord);
              if (statusData.operation.status === 'executed') {
                setLostResponsePending(false);
                return;
              }
            }
          }
        } catch {
          /* Fall through to explicit status recovery UI. */
        }
        if (mounted.current) setLostResponsePending(true);
        throw new Error('Could not confirm if the update completed. Check status before trying again.');
      }

      let executeData: { error?: string; code?: string; operation?: InventoryOperationRecord };
      try {
        executeData = await executeRes.json();
      } catch {
        if (mounted.current) setLostResponsePending(true);
        throw new Error('Response could not be read. Check original status before trying again.');
      }

      if (!executeRes.ok) {
        if (executeData.operation && mounted.current) {
          onOperationChange(executeData.operation);
        }
        if (mounted.current && executeData.code) {
          setErrorCode(executeData.code);
        }
        if (executeRes.status >= 500 && mounted.current) {
          setLostResponsePending(true);
        }
        throw new Error(executeData.error || 'Could not apply inventory changes.');
      }

      if (mounted.current && executeData.operation) {
        setLostResponsePending(false);
        onOperationChange(executeData.operation);
      }
    } catch (cause) {
      if (mounted.current) {
        setError(cause instanceof Error ? cause.message : 'Could not apply inventory changes.');
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const isConflictOrExpired =
    operation.status === 'conflict' ||
    operation.status === 'expired' ||
    errorCode === 'STALE_PREVIEW' ||
    errorCode === 'APPROVAL_EXPIRED' ||
    errorCode === 'PAYLOAD_CHANGED';
  const isExecuted = operation.status === 'executed';
  const isEditable = operation.status === 'previewed' && !isConflictOrExpired;
  const canApply =
    isOnline &&
    !busy &&
    !refreshing &&
    !isExecuted &&
    !isConflictOrExpired &&
    !hasReasonEdits &&
    invalidNoteIndex === -1 &&
    (operation.status === 'previewed' || operation.status === 'approved');

  return (
    <section
      aria-label={copy('Review inventory updates')}
      className="mx-auto max-w-3xl space-y-4 rounded-xl border border-border bg-card p-4 sm:p-6"
    >
      <header className="flex items-start justify-between gap-3 border-b border-border pb-4">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="tt-section-title">{copy('Review inventory updates')}</h2>
            <Badge variant={statusBadgeVariant(operation.status)}>
              {copy(
                operation.status === 'executed'
                  ? 'Applied'
                  : operation.status === 'conflict'
                    ? 'Stock changed'
                    : operation.status === 'expired'
                      ? 'Preview expired'
                      : operation.status === 'approved'
                        ? 'Approved'
                        : 'Awaiting approval',
              )}
            </Badge>
          </div>
          <p className="text-sm text-muted-foreground">
            {copy('Check each before and after value below. Nothing changes in your catalog until you approve and apply.')}
          </p>
          <p className="tt-tabular text-xs text-muted-foreground">
            {copy('Preview expires')}: {new Date(operation.expiresAt).toLocaleTimeString()}
          </p>
        </div>

        {onClose && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={onClose}
            aria-label={copy('Close update review')}
            className="min-h-11 min-w-11 shrink-0"
          >
            <X className="size-5" aria-hidden="true" />
          </Button>
        )}
      </header>

      {!isOnline && !isExecuted && (
        <div
          role="status"
          className="flex items-start gap-2.5 rounded-lg border border-[color-mix(in_oklch,var(--c-warn),transparent_65%)] bg-[color-mix(in_oklch,var(--c-warn),var(--c-surface)_88%)] p-3 text-sm text-[var(--c-warn-ink)]"
        >
          <WifiOff className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <div>
            <strong>{copy("You're offline")}</strong>
            <p>{copy('Reconnect to approve, refresh, or apply inventory updates.')}</p>
          </div>
        </div>
      )}

      {isConflictOrExpired && !isExecuted && (
        <div
          role="alert"
          className="space-y-3 rounded-lg border border-[color-mix(in_oklch,var(--c-danger),transparent_70%)] bg-[color-mix(in_oklch,var(--c-danger),transparent_93%)] p-3.5 text-sm text-[var(--c-danger-ink)]"
        >
          <div className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <div className="space-y-1">
              <strong>
                {copy(
                  operation.status === 'expired' || errorCode === 'APPROVAL_EXPIRED'
                    ? 'This preview expired before changes were applied.'
                    : 'Stock or prices changed since this preview was prepared.',
                )}
              </strong>
              <p>{copy('Refresh the preview to inspect the current values before approving.')}</p>
            </div>
          </div>

          {operation.result?.conflicts && operation.result.conflicts.length > 0 && (
            <ul className="list-disc space-y-1 pl-5 text-xs">
              {operation.result.conflicts.map((conflict, idx) => (
                <li key={`${conflict.productId}:${idx}`}>
                  {conflict.productName}: {conflict.reason}
                </li>
              ))}
            </ul>
          )}

          <Button
            type="button"
            variant="outline"
            disabled={!isOnline || refreshing || invalidNoteIndex !== -1}
            onClick={() => void handleRefresh()}
            className="min-h-11 bg-card text-foreground"
          >
            <RefreshCw className="size-4" aria-hidden="true" />
            <span>{copy(refreshing ? 'Refreshing preview...' : 'Refresh preview')}</span>
          </Button>
        </div>
      )}

      {error && !isConflictOrExpired && (
        <p
          role="alert"
          className="rounded-lg border border-[color-mix(in_oklch,var(--c-danger),transparent_70%)] bg-[color-mix(in_oklch,var(--c-danger),transparent_93%)] p-3 text-sm text-[var(--c-danger-ink)]"
        >
          {error}
        </p>
      )}

      {lostResponsePending && !isExecuted && (
        <div role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-[var(--c-surfaceAlt)] p-3 text-sm">
          <span>{copy('Checking the original operation prevents duplicate stock changes.')}</span>
          <Button
            type="button"
            variant="outline"
            disabled={!isOnline || busy}
            onClick={() => void checkOperationStatus()}
            className="min-h-11"
          >
            <Clock3 className="size-4" aria-hidden="true" />
            <span>{copy('Check original status')}</span>
          </Button>
        </div>
      )}

      <div className="space-y-3">
        {operation.previewItems.map((item, index) => {
          const reasonEdit = reasonEdits[index];
          return (
            <article
              key={itemKey(item, index)}
              className="space-y-3 rounded-xl border border-border bg-[var(--c-bg)] p-4"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <h3 className="text-sm font-semibold text-foreground">{item.productName}</h3>
                  <p className="text-xs text-muted-foreground">
                    {item.sku}
                    {'warehouseName' in item ? ` · ${item.warehouseName}` : ''}
                  </p>
                </div>
                <Badge variant="secondary">{copy(itemTypeLabel(item.kind))}</Badge>
              </div>

              {item.kind === 'stock_adjustment' && (
                <>
                  <div className="grid grid-cols-3 items-center gap-2 rounded-lg border border-border bg-card p-3 text-sm">
                    <div>
                      <span className="block text-xs text-muted-foreground">{copy('Before')}</span>
                      <strong className="tt-tabular font-semibold">
                        {item.oldQuantity} {item.stockUnit}
                      </strong>
                    </div>
                    <div className="text-center">
                      <span className="block text-xs text-muted-foreground">{copy('Change')}</span>
                      <strong
                        className={`tt-tabular font-semibold ${
                          item.quantityDelta > 0
                            ? 'text-[var(--c-success-ink)]'
                            : 'text-[var(--c-danger-ink)]'
                        }`}
                      >
                        {item.quantityDelta > 0 ? `+${item.quantityDelta}` : item.quantityDelta}
                      </strong>
                    </div>
                    <div className="text-end">
                      <span className="block text-xs text-muted-foreground">{copy('After')}</span>
                      <strong className="tt-tabular font-semibold">
                        {item.newQuantity} {item.stockUnit}
                      </strong>
                    </div>
                  </div>

                  <div className="grid gap-3 sm:grid-cols-[minmax(150px,0.7fr)_minmax(0,1.3fr)]">
                    <label className="grid gap-1 text-xs font-medium text-muted-foreground">
                      <span>{copy('Reason')}</span>
                      <NativeSelect
                        disabled={!isEditable || busy || refreshing}
                        value={reasonEdit?.reasonCode ?? item.reasonCode}
                        onChange={event =>
                          setReasonEdits(prev => ({
                            ...prev,
                            [index]: {
                              reasonCode: event.target.value as StockReasonCode,
                              note: prev[index]?.note ?? item.note,
                            },
                          }))
                        }
                        className="min-h-11 text-base md:text-sm"
                      >
                        {REASON_OPTIONS.map(opt => (
                          <option key={opt.value} value={opt.value}>
                            {copy(opt.label)}
                          </option>
                        ))}
                      </NativeSelect>
                    </label>

                    <label className="grid gap-1 text-xs font-medium text-muted-foreground">
                      <span>{copy('Reason note (min 3 characters)')}</span>
                      <Input
                        disabled={!isEditable || busy || refreshing}
                        value={reasonEdit?.note ?? item.note}
                        maxLength={300}
                        onChange={event =>
                          setReasonEdits(prev => ({
                            ...prev,
                            [index]: {
                              reasonCode: (prev[index]?.reasonCode ?? item.reasonCode) as StockReasonCode,
                              note: event.target.value,
                            },
                          }))
                        }
                        error={
                          (reasonEdit?.note ?? item.note).trim().length < 3
                            ? copy('Enter at least 3 characters for the audit log.')
                            : undefined
                        }
                        className="min-h-11 text-base md:text-sm"
                      />
                    </label>
                  </div>
                </>
              )}

              {item.kind === 'reorder_level_update' && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card p-3 text-sm">
                  <div>
                    <span className="block text-xs text-muted-foreground">{copy('Current reorder level')}</span>
                    <strong className="tt-tabular font-semibold">
                      {item.oldMinStockLevel === null ? copy('Not set') : `${item.oldMinStockLevel} ${item.stockUnit}`}
                    </strong>
                  </div>
                  <ArrowRight className="size-4 text-muted-foreground" aria-hidden="true" />
                  <div className="text-end">
                    <span className="block text-xs text-muted-foreground">{copy('New reorder level')}</span>
                    <strong className="tt-tabular font-semibold">
                      {item.newMinStockLevel} {item.stockUnit}
                    </strong>
                  </div>
                </div>
              )}

              {item.kind === 'selling_price_update' && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card p-3 text-sm">
                  <div>
                    <span className="block text-xs text-muted-foreground">{copy('Current selling price')}</span>
                    <strong className="tt-tabular font-semibold">
                      {formatNairaFromMinor(item.oldSellingPriceMinor)}
                    </strong>
                  </div>
                  <ArrowRight className="size-4 text-muted-foreground" aria-hidden="true" />
                  <div className="text-end">
                    <span className="block text-xs text-muted-foreground">{copy('New selling price')}</span>
                    <strong className="tt-tabular font-semibold text-[var(--c-primary)]">
                      {formatNairaFromMinor(item.newSellingPriceMinor)}
                    </strong>
                  </div>
                </div>
              )}
            </article>
          );
        })}
      </div>

      {hasReasonEdits && !isExecuted && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-[var(--c-surfaceAlt)] p-3 text-sm"
        >
          <span>{copy('Reason details changed. Refresh the preview so the approval digest matches your edit.')}</span>
          <Button
            type="button"
            variant="outline"
            disabled={!isOnline || refreshing || invalidNoteIndex !== -1}
            onClick={() => void handleRefresh()}
            className="min-h-11"
          >
            <RefreshCw className="size-4" aria-hidden="true" />
            <span>{copy(refreshing ? 'Refreshing...' : 'Refresh preview')}</span>
          </Button>
        </div>
      )}

      {isExecuted ? (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[color-mix(in_oklch,var(--c-success),transparent_65%)] bg-[color-mix(in_oklch,var(--c-success),transparent_90%)] p-4 text-sm text-[var(--c-success-ink)]"
        >
          <div className="flex items-center gap-2.5">
            <Check className="size-5 shrink-0" aria-hidden="true" />
            <div>
              <strong>{copy('Inventory updates applied')}</strong>
              <p className="tt-tabular text-xs">
                {operation.result?.appliedCount ?? operation.previewItems.length}{' '}
                {copy('change(s) recorded in audit log and stock ledger.')}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Link
              href="/inventory"
              className="inline-flex min-h-11 items-center rounded-lg border border-border bg-card px-3 text-xs font-semibold text-foreground hover:bg-muted"
            >
              {copy('Open inventory')}
            </Link>
            <Link
              href="/products"
              className="inline-flex min-h-11 items-center rounded-lg border border-border bg-card px-3 text-xs font-semibold text-foreground hover:bg-muted"
            >
              {copy('Open products')}
            </Link>
          </div>
        </div>
      ) : (
        <footer className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-4">
          {!isConflictOrExpired && (
            <Button
              type="button"
              variant="outline"
              disabled={!isOnline || busy || refreshing || invalidNoteIndex !== -1}
              onClick={() => void handleRefresh()}
              className="min-h-11"
            >
              <RefreshCw className="size-4" aria-hidden="true" />
              <span>{copy('Refresh preview')}</span>
            </Button>
          )}
          <Button
            type="button"
            disabled={!canApply}
            onClick={() => void handleApproveAndApply()}
            className="min-h-11"
          >
            <Check className="size-4" aria-hidden="true" />
            <span>
              {copy(
                busy
                  ? 'Applying changes...'
                  : operation.status === 'approved'
                    ? 'Apply approved changes'
                    : 'Approve & Apply Changes',
              )}
            </span>
          </Button>
        </footer>
      )}
    </section>
  );
}
