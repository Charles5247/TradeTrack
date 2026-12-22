'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { MotionConfig, motion } from 'framer-motion';
import { ArrowLeft, ArrowRight, Check, Clock3, FileText, Receipt, Sparkles, TriangleAlert, WifiOff } from 'lucide-react';
import { createClient } from '@/lib/supabase/client';
import { getDB } from '@/lib/offline/db';
import { loadStockReview, saveStockReview, initializeStockReviewRows, saveServerStockReview,
  previewStockSelection, approveStockSelection, submitStockReviewReceipt, submitStockReviewBatch,
  recordStockExecution, recordStockExecutionBatch, clearStockReview, isStockReviewFullyDone,
  resolveFirstStockLocation, stageFirstStockLocation, toServerRow,
  type StockReviewAttempt, type StockReviewDraft, type StockReviewRow, type StockReviewScope } from '@/lib/ai/stock-review-draft';
import { useAuthStore } from '@/store';
import { useCopy } from '@/i18n/text';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import type { ImportRow } from '@/lib/imports/preview';
import { STOCK_UNITS } from '@/lib/industries';
import { useOnlineStatus } from '@/hooks/use-online-status';
import { generateId } from '@/lib/utils/id';
import { saveWarehouse, WarehouseCreateRejected } from '@/lib/warehouses/save-warehouse';
import styles from './stock-receiving-review.module.css';
import { LocalPriceCheck } from './local-price-check';
import { StockStagingToolbar, type StockStagingFilter } from './stock-staging-toolbar';
import type { MarketPriceItemResult } from '@/lib/ai/market-price-contract';
import { StockReviewRequestError, type DuplicateResolution } from '@/lib/ai/stock-review-contract';
import { applyDraftPatchBundle, restoreDraftPatchUndo, type DraftPatchUndoSnapshot } from '@/lib/ai/harness/draft-patcher';
import type { PendingDraftPatchBundle } from '@/lib/ai/harness/types';

type Product = { id: string; name: string; sku: string; barcode: string | null; stock_unit: string; cost_price: number; organization_id: string; status?: string | null; medical_stock_managed?: boolean | null };
type Warehouse = { id: string; name: string; is_main: boolean; organization_id: string; description?: string | null; address?: string | null };
type ReviewProps = {
  job: string;
  rows: ImportRow[];
  onBusyChange?: (busy: boolean) => void;
  onBackToOverview?: () => void;
  visible?: boolean;
  localPrices?: boolean;
  priceWrites?: boolean;
  pendingPatchBundle?: PendingDraftPatchBundle | null;
  onPatchApplied?: (patchId: string) => void;
  onDraftRowsChange?: (rows: StockReviewRow[]) => void;
  onReviewAutoClosed?: (jobId: string) => void;
  onStartNewStockIntake?: () => void;
};
type RowCorrections = Partial<Pick<StockReviewRow, 'productId' | 'warehouseId' | 'quantity' | 'unitCost' | 'zeroConfirmed' | 'mode' | 'newName' | 'newSku' | 'stockUnit' | 'sellingPrice' | 'resolution'>>;
const pageSize = 20;
const emptyRows: StockReviewRow[] = [];
const resolutionLabels = {
  combined_duplicate: 'Combined with another row',
  excluded_duplicate: 'Repeated row set aside',
  deferred_duplicate: 'Set aside for manual receiving',
} satisfies Record<DuplicateResolution['kind'], string>;

function ReviewPages({ label, page, length, onPage }: { label: string; page: number; length: number; onPage: (page: number) => void }) {
  const copy = useCopy();
  if (length <= pageSize) return null;
  return <nav aria-label={copy(label)} className={styles.pagination}>
    <Button variant="outline" disabled={page === 0} onClick={() => onPage(page - 1)}>{copy('Previous page')}</Button>
    <span role="status">{copy('Showing')} {page * pageSize + 1}–{Math.min(length, (page + 1) * pageSize)} {copy('of')} {length}</span>
    <Button variant="outline" disabled={(page + 1) * pageSize >= length} onClick={() => onPage(page + 1)}>{copy('Next page')}</Button>
  </nav>;
}

function correctedRows(rows: StockReviewRow[], corrections: Map<string, RowCorrections>) {
  return rows.map(row => row.state === 'draft' && corrections.has(row.receiptId)
    ? { ...row, ...corrections.get(row.receiptId), error: undefined, changes: undefined } : row);
}

async function loadAll<T>(table: 'products' | 'warehouses', columns: string, orgId: string): Promise<T[]> {
  const db = createClient();
  const rows: T[] = [];
  for (let start = 0; ; start += 500) {
    const { data, error } = await db.from(table).select(columns).eq('organization_id', orgId).range(start, start + 499);
    if (error) throw error;
    rows.push(...(data as T[]));
    if (!data || data.length < 500) return rows;
  }
}
function validCost(value: string) { return /^\d+(?:\.\d{1,2})?$/.test(value.trim()) && Number(value) <= 9999999999.99; }
function validQuantity(value: string) {
  return /^\d+$/.test(value.trim()) && Number(value) > 0 && Number(value) <= 2147483647;
}
const warehouseColumns = 'id,name,is_main,organization_id,description,address';
const productColumns = 'id,name,sku,barcode,stock_unit,cost_price,organization_id,status,medical_stock_managed';

function availableProduct(product: Product) { return !product.medical_stock_managed && (!product.status || product.status === 'active'); }

function internalSku(receiptId: string) { return `AUTO-${receiptId.replace(':', '-')}`; }

function rowIssues(row: StockReviewRow, product: Product | undefined, warehouse: Warehouse | undefined) {
  const issues: string[] = [];
  if (row.mode === 'new') {
    if (!row.newName.trim() || row.newName.trim().length > 255) issues.push('Enter a product name up to 255 characters.');
    if (!row.newSku.trim() || row.newSku.trim().length > 100) issues.push('Enter a SKU up to 100 characters.');
    if (!STOCK_UNITS.some(unit => unit === row.stockUnit)) issues.push('Choose a stock unit.');
    if (!validCost(row.sellingPrice)) issues.push('Enter your selling price per unit.');
  } else if (!product) issues.push('Choose the matching product.');
  if (!warehouse) issues.push(row.warehouseId ? 'Choose a current stock location.' : 'Choose a receiving location.');
  if (!validQuantity(row.quantity)) issues.push('Enter the quantity received in whole stock units.');
  if (!validCost(row.unitCost)) issues.push('Enter the buying cost per unit with at most two decimal places.');
  else if (Number(row.unitCost) === 0 && !row.zeroConfirmed) issues.push('Confirm the zero buying cost.');
  return issues;
}
function sourceStockUnit(source?: ImportRow): string | undefined {
  return STOCK_UNITS.find(unit => unit === source?.stock_unit)
    ?? (source?.source_unit || source?.stock_unit === 'unknown' ? 'unknown' : undefined);
}

function comparableDuplicate(first: StockReviewRow, second: StockReviewRow, source: ImportRow[], firstIndex: number, secondIndex: number, unit?: string) {
  if (!unit || !first.warehouseId || first.warehouseId !== second.warehouseId || first.mode !== second.mode) return false;
  if (first.mode === 'existing' && (!first.productId || first.productId !== second.productId)) return false;
  if (first.mode === 'new' && (first.newName.trim().toLowerCase() !== second.newName.trim().toLowerCase()
    || first.newSku.trim().toLowerCase() !== second.newSku.trim().toLowerCase() || first.stockUnit !== second.stockUnit
    || costMinor(first.sellingPrice) === null || costMinor(first.sellingPrice) !== costMinor(second.sellingPrice))) return false;
  const sourceUnits = [sourceStockUnit(source[firstIndex]), sourceStockUnit(source[secondIndex])];
  if (sourceUnits.some(value => value && value !== unit)) return false;
  const barcodes = [source[firstIndex]?.barcode, source[secondIndex]?.barcode].map(value => String(value ?? '').trim().toLowerCase());
  if (barcodes.every(Boolean) && barcodes[0] !== barcodes[1]) return false;
  const cost = costMinor(first.unitCost);
  return cost !== null && cost === costMinor(second.unitCost) && (cost > BigInt(0) || (first.zeroConfirmed && second.zeroConfirmed))
    && validQuantity(first.quantity) && validQuantity(second.quantity);
}

function normalizeCatalogText(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function buildTrigrams(text: string): Set<string> {
  const padded = text.length < 3 ? text.padEnd(3, ' ') : text;
  const set = new Set<string>();
  for (let i = 0; i <= padded.length - 3; i += 1) {
    set.add(padded.slice(i, i + 3));
  }
  return set;
}

export function computeCatalogSimilarity(query: string, candidate: string): number {
  const a = normalizeCatalogText(query);
  const b = normalizeCatalogText(candidate);
  if (!a || !b) return 0;
  if (a === b) return 1;

  const aTokens = new Set(a.split(' ').filter(Boolean));
  const bTokens = new Set(b.split(' ').filter(Boolean));
  let sharedTokens = 0;
  for (const token of aTokens) {
    if (bTokens.has(token)) sharedTokens += 1;
  }
  const tokenDice = (2 * sharedTokens) / (aTokens.size + bTokens.size);

  const aTrigrams = buildTrigrams(a);
  const bTrigrams = buildTrigrams(b);
  let sharedTrigrams = 0;
  for (const gram of aTrigrams) {
    if (bTrigrams.has(gram)) sharedTrigrams += 1;
  }
  const trigramDice = (2 * sharedTrigrams) / (aTrigrams.size + bTrigrams.size);

  return 0.5 * tokenDice + 0.5 * trigramDice;
}

export function findBestFuzzyCatalogMatch(
  queryName: string,
  products: Product[],
  threshold = 0.62,
): { product: Product; score: number } | null {
  const clean = normalizeCatalogText(queryName);
  if (clean.length < 3) return null;
  let best: { product: Product; score: number } | null = null;
  for (const product of products) {
    const score = computeCatalogSimilarity(clean, product.name);
    if (score >= threshold && (!best || score > best.score)) {
      best = { product, score };
    }
  }
  return best;
}

function initialRows(
  sourceRows: ImportRow[], products: Product[], warehouses: Warehouse[], job: string, photo: boolean,
): StockReviewRow[] {
  const mainLocations = warehouses.filter(item => item.is_main);
  const main = warehouses.length === 1 ? warehouses[0].id : mainLocations.length === 1 ? mainLocations[0].id : '';
  const byIdentifier = new Map<string, Product[]>();
  for (const product of products) {
    for (const [field, value] of Object.entries({ barcode: product.barcode, sku: product.sku, name: product.name })) {
      if (!value) continue;
      const key = `${field}:${value.toLowerCase()}`;
      const matches = byIdentifier.get(key);
      if (matches) matches.push(product);
      else byIdentifier.set(key, [product]);
    }
  }
  return sourceRows.map((source, index) => {
    const name = String(source.name || '').trim(), sku = String(source.sku || '').trim(), barcode = String(source.barcode || '').trim();
    const candidates = Array.from(new Set([`barcode:${barcode.toLowerCase()}`, `sku:${sku.toLowerCase()}`, `name:${name.toLowerCase()}`]
      .flatMap(key => byIdentifier.get(key) ?? [])));
    const product = candidates.length === 1 ? candidates[0] : undefined;
    // Keep fuzzy matches safe in mode: 'new' so the Owner explicitly confirms matching an existing product.
    if (candidates.length === 0 && name) {
      findBestFuzzyCatalogMatch(name, products);
    }
    const printedUnit = sourceStockUnit(source);
    const stockUnit = printedUnit && printedUnit !== 'unknown' ? printedUnit : (printedUnit || photo) ? '' : 'piece';
    const unitConversionConflict = printedUnit === 'unknown'
      || (!!printedUnit && candidates.length > 0 && printedUnit !== product?.stock_unit);
    const receiptId = `${job}:${index}`;
    return { receiptId, source: name || `Source row ${index + 1}`,
      mode: candidates.length === 0 ? 'new' : 'existing', newName: name, newSku: sku || (candidates.length === 0 ? internalSku(receiptId) : ''), stockUnit,
      sellingPrice: String(source.selling_price ?? ''), productId: product?.id ?? '',
      warehouseId: main, quantity: unitConversionConflict ? '' : String(source.opening_stock ?? ''),
      unitCost: unitConversionConflict ? '' : String(source.cost_price ?? ''),
      zeroConfirmed: false, state: 'draft' };
  });
}
const amountFormat = new Intl.NumberFormat('en-NG');
function money(minor: string | bigint) {
  const text = String(minor).padStart(3, '0');
  return `₦${amountFormat.format(BigInt(text.slice(0, -2)))}.${text.slice(-2)}`;
}

function costMinor(unitCost: string) {
  if (!validCost(unitCost)) return null;
  const [whole, fraction = ''] = unitCost.trim().split('.');
  return BigInt(`${whole}${fraction.padEnd(2, '0')}`);
}

function lineTotalMinor(quantity: string, unitCost: string) {
  const cost = costMinor(unitCost);
  return cost === null || !validQuantity(quantity) ? null : BigInt(quantity.trim()) * cost;
}

function extractedTotal(rows: ImportRow[]) {
  if (!rows.length) return null;
  let total = BigInt(0);
  for (const row of rows) {
    const line = lineTotalMinor(String(row.opening_stock ?? ''), String(row.cost_price ?? ''));
    if (line === null) return null;
    total += line;
  }
  return total;
}

const SOURCE_LABELS = {
  text: 'Supplier message or item list',
  csv: 'CSV stock list',
  xlsx: 'Excel stock list',
  image: 'Invoice or stock image',
  audio: 'Voice message',
  legacy: 'Saved stock list',
} as const;

function SourceEvidence({ draft, rowIndex }: { draft: StockReviewDraft; rowIndex?: number }) {
  const copy = useCopy();
  const [showOriginal, setShowOriginal] = useState(false);
  const source = draft.source;
  const large = draft.sourceRows.length > pageSize;
  const extracted = rowIndex === undefined ? draft.sourceRows.slice(0, large ? 8 : pageSize) : draft.sourceRows.slice(rowIndex, rowIndex + 1);
  const total = rowIndex === undefined ? extractedTotal(draft.sourceRows) : null;
  return <div className={styles.sourcePaper}>
    <div className={styles.sourcePaperHeading}>
      <strong>{copy(source ? SOURCE_LABELS[source.kind] : 'Stock list')}</strong>
      <p>{copy(rowIndex === undefined ? 'Extracted source rows' : 'Extracted source row')} {rowIndex !== undefined && rowIndex + 1}</p>
    </div>
    {extracted.map((row, index) => {
      const cost = costMinor(String(row.cost_price ?? ''));
      const quantity = String(row.opening_stock ?? '');
      const line = cost === null || !validQuantity(quantity) ? null : BigInt(quantity.trim()) * cost;
      return <div key={index} className={styles.sourceLine}>
        <strong>{row.name || copy('Unnamed item')}</strong>
        {row.sku && <p>{row.sku}</p>}
        {row.source_reference && <p>{copy('Source line')} · {row.source_reference}</p>}
        {row.source_unit && <p>{copy('Unit as printed')} · {row.source_unit}</p>}
        <div><span>{quantity || '—'} × {cost === null ? '—' : money(cost)}</span>
          <strong>{line === null ? '—' : money(line)}</strong></div>
      </div>;
    })}
    {large && rowIndex === undefined && <p>{copy('Showing the first eight lines. Use View source on any item to see its original line.')}</p>}
    {total !== null && <div className={styles.sourceTotal}><span>{copy('Extracted total')}</span><strong>{money(total)}</strong></div>}
    {source?.evidence_available && source.text !== null ? <details className={styles.sourceOriginal} onToggle={event => setShowOriginal(event.currentTarget.open)}>
      <summary>{copy('Original source evidence')}</summary>
      {(!large || showOriginal) && <pre tabIndex={0}>{source.text}</pre>}
      {source.kind === 'xlsx' && <p>{copy('This is the spreadsheet text captured for the review. The original workbook is not stored here.')}</p>}
    </details> : <p className={styles.sourceOriginal}>{copy('The original file or text is unavailable here. Check the extracted rows against your delivery.')}</p>}
    {source?.hash && <details className={styles.sourceReference}>
      <summary>{copy('Source reference')}</summary><p>{source.hash}</p>
    </details>}
  </div>;
}

function display(value: unknown) { return typeof value === 'string' ? value : JSON.stringify(value) ?? '—'; }

export function StockReceivingReview({
  job,
  rows,
  onBusyChange,
  onBackToOverview,
  visible = true,
  localPrices,
  priceWrites,
  pendingPatchBundle,
  onPatchApplied,
  onDraftRowsChange,
  onReviewAutoClosed,
  onStartNewStockIntake,
}: ReviewProps) {
  const user = useAuthStore(state => state.user), copy = useCopy();
  if (!user?.organization_id || user.role !== 'business_owner' || user.status !== 'active')
    return <p role="alert">{copy('An active business owner must sign in to review these receipts.')}</p>;
  return <StockReceivingReviewForAccount key={`${user.organization_id}:${user.id}:${job}`}
    scope={{ ownerId: user.id, organizationId: user.organization_id }} job={job} sourceRowCount={rows.length} visible={visible} localPrices={localPrices} priceWrites={priceWrites} onBusyChange={onBusyChange} onBackToOverview={onBackToOverview} pendingPatchBundle={pendingPatchBundle} onPatchApplied={onPatchApplied} onDraftRowsChange={onDraftRowsChange} onReviewAutoClosed={onReviewAutoClosed} onStartNewStockIntake={onStartNewStockIntake} />;
}

function StockReceivingReviewForAccount({
  scope,
  job,
  sourceRowCount,
  onBusyChange,
  onBackToOverview,
  visible,
  localPrices,
  priceWrites,
  pendingPatchBundle,
  onPatchApplied,
  onDraftRowsChange,
  onReviewAutoClosed,
  onStartNewStockIntake,
}: Omit<ReviewProps, 'rows'> & { scope: StockReviewScope; sourceRowCount: number }) {
  const copy = useCopy();
  const isOnline = useOnlineStatus();
  const [products, setProducts] = useState<Product[]>([]), [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [warehouseCatalogKnown, setWarehouseCatalogKnown] = useState(false);
  const [locationName, setLocationName] = useState('Main Shop'), [showLocationForm, setShowLocationForm] = useState(false);
  const [locationNotice, setLocationNotice] = useState('');
  const [draft, setDraft] = useState<StockReviewDraft | null>(null), current = useRef<StockReviewDraft | null>(null);
  const mounted = useRef(true), working = useRef(false);
  const corrections = useRef(new Map<string, RowCorrections>());
  const saving = useRef(false), flushRequested = useRef(false);
  const queuedDuplicate = useRef<(() => void) | null>(null);
  const [duplicateQueued, setDuplicateQueued] = useState(false);
  const [savingCorrections, setSavingCorrections] = useState(false), [correctionError, setCorrectionError] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]), [physicalReceived, setPhysicalReceived] = useState(false);
  const [loading, setLoading] = useState(true), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [catalogError, setCatalogError] = useState(''), [reviewing, setReviewing] = useState(false), [reload, setReload] = useState(0);
  const [filter, setFilter] = useState<StockStagingFilter | null>(null);
  const [focusedRow, setFocusedRow] = useState<string | null>(null);
  const [editor, setEditor] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [dismissedFuzzyIds, setDismissedFuzzyIds] = useState<Set<string>>(() => new Set());
  const [confirmedPhotoUnits, setConfirmedPhotoUnits] = useState<Set<string>>(() => new Set());
  const [newlyArrivedIds, setNewlyArrivedIds] = useState<Set<string>>(() => new Set());
  const [marketPricesByReceiptId, setMarketPricesByReceiptId] = useState<Record<string, MarketPriceItemResult>>({});
  const [deliveryReference, setDeliveryReference] = useState('');
  const [checkDelivery, setCheckDelivery] = useState(false);
  const [distinctDelivery, setDistinctDelivery] = useState(false);
  const [resolutionNotice, setResolutionNotice] = useState('');
  const [page, setPage] = useState(0);
  const [approvalPage, setApprovalPage] = useState(0);
  const [autoClosed, setAutoClosed] = useState(false);
  const [resultPage, setResultPage] = useState(0);
  const [resultRequested, setResultRequested] = useState(false);
  const [editingRemaining, setEditingRemaining] = useState(false);
  const [chatUndoState, setChatUndoState] = useState<{
    patchId: string;
    labels: string[];
    snapshot: DraftPatchUndoSnapshot;
    highlightedIndices: number[];
  } | null>(null);
  const appliedPatchIds = useRef<Set<string>>(new Set());
  const previouslyOnline = useRef(isOnline);
  const heading = useRef<HTMLHeadingElement>(null);
  const { ownerId, organizationId } = scope;
  const sameAccount = useCallback(() => {
    const active = useAuthStore.getState().user;
    return mounted.current && active?.id === ownerId && active.organization_id === organizationId
      && active.role === 'business_owner' && active.status === 'active';
  }, [ownerId, organizationId]);
  const accept = useCallback((saved: StockReviewDraft) => {
    if (!sameAccount()) throw new Error('The signed-in account changed. Reopen this review.');
    current.current = saved;
    setDraft(corrections.current.size && saved.rows
      ? { ...saved, rows: correctedRows(saved.rows, corrections.current), dirty: true, selection: undefined } : saved);
    return saved;
  }, [sameAccount]);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { onBusyChange?.(loading || busy || savingCorrections || correctionError); }, [loading, busy, savingCorrections, correctionError, onBusyChange]);
  useEffect(() => () => { onBusyChange?.(false); }, [onBusyChange]);
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const onlineAtOpen = navigator.onLine;
        const scopedDraft = loadStockReview({ ownerId, organizationId });
        const [productResult, warehouseResult, savedResult] = await Promise.allSettled([
          onlineAtOpen ? loadAll<Product>('products', productColumns, organizationId) : Promise.reject(new Error('Offline')),
          onlineAtOpen ? loadAll<Warehouse>('warehouses', warehouseColumns, organizationId) : Promise.reject(new Error('Offline')),
          scopedDraft,
        ]);
        if (cancelled || !sameAccount()) return;
        if (savedResult.status === 'rejected') throw savedResult.reason;
        let saved = savedResult.value;
        if (!saved || saved.job !== job) throw new Error('This saved stock review is no longer active. Reopen the assistant.');
        let availableProducts = productResult.status === 'fulfilled' ? productResult.value : [];
        let availableWarehouses = warehouseResult.status === 'fulfilled' ? warehouseResult.value : [];
        if (productResult.status === 'rejected' || warehouseResult.status === 'rejected') {
          try {
            const db = await getDB();
            const [cachedProducts, cachedWarehouses] = await Promise.all([db.getAll('products'), db.getAll('warehouses')]);
            if (cancelled || !sameAccount()) return;
            if (productResult.status === 'rejected') availableProducts = cachedProducts.filter(item => item.organization_id === organizationId);
            if (warehouseResult.status === 'rejected') availableWarehouses = cachedWarehouses.filter(item => item.organization_id === organizationId);
          } catch { /* Pending receipts remain recoverable without catalog access. */ }
          setCatalogError('Showing available catalog data from this device. Reconnect and reload the review to check current stock.');
        } else setCatalogError('');
        availableProducts = availableProducts.filter(item => item.organization_id === organizationId);
        availableWarehouses = availableWarehouses.filter(item => item.organization_id === organizationId);
        setProducts(availableProducts); setWarehouses(availableWarehouses);
        setWarehouseCatalogKnown(warehouseResult.status === 'fulfilled');
        if (!saved.rows) saved = await initializeStockReviewRows({ ownerId, organizationId }, saved,
          initialRows(saved.sourceRows, availableProducts.filter(availableProduct), availableWarehouses, job, saved.source?.kind === 'image'));
        else if (!saved.pendingApproval && !saved.conflict && saved.rows.some(row => row.state === 'draft' && row.mode === 'new' && !row.newSku.trim())) {
          saved = await saveStockReview({ ownerId, organizationId }, saved, saved.rows.map(row => row.state === 'draft' && row.mode === 'new' && !row.newSku.trim()
            ? { ...row, newSku: internalSku(row.receiptId) } : row));
        }
        if (cancelled || !sameAccount()) return;
        accept(saved);
      } catch (cause) { if (!cancelled && sameAccount()) setError(cause instanceof Error ? cause.message : 'Could not open the saved stock review.'); }
      finally { if (!cancelled && sameAccount()) setLoading(false); }
    })();
    return () => { cancelled = true; };
  }, [accept, job, ownerId, organizationId, reload, sameAccount]);
  const run = (action: () => Promise<void>) => {
    if (working.current || saving.current || corrections.current.size || !sameAccount()) return;
    working.current = true; setBusy(true); setError('');
    void action().catch(async cause => {
      if (!sameAccount()) return;
      setError(cause instanceof Error ? cause.message : 'This stock change has not been confirmed.');
      if (cause instanceof StockReviewRequestError && ['DELIVERY_REFERENCE_REQUIRED', 'DELIVERY_DISTINCT_CONFIRMATION_REQUIRED'].includes(cause.code)) {
        setCheckDelivery(true); setDistinctDelivery(false);
      }
      // Recover cached pending approval/operations after a lost response without dispatching them.
      try { const saved = await loadStockReview(scope); if (saved && sameAccount()) accept(saved); } catch { /* Retain the current review and original error. */ }
    }).finally(() => { working.current = false; if (sameAccount()) setBusy(false); });
  };
  const saveCorrections = (): void => {
    if (saving.current || working.current || !sameAccount()) return;
    saving.current = true; setSavingCorrections(true); setCorrectionError(false); setError('');
    let deviceFailed = false;
    // Device and account writes share one serial lane. Inputs remain editable;
    // newer field values are coalesced and applied after the in-flight revision.
    void (async () => {
      while (sameAccount()) {
        const active = current.current;
        if (!active?.rows || active.pendingApproval) return;
        if (corrections.current.size) {
          const batch = new Map(corrections.current); corrections.current.clear();
          try { accept(await saveStockReview(scope, active, correctedRows(active.rows, batch))); }
          catch (cause) {
            deviceFailed = true;
            // Keep every unsaved value. A later correction wins over the failed
            // batch for the same field, never the other way around.
            for (const [id, changes] of batch)
              corrections.current.set(id, { ...changes, ...corrections.current.get(id) });
            if (sameAccount()) {
              setCorrectionError(true);
              setError(cause instanceof Error ? cause.message : 'Corrections could not be saved on this device. Keep this screen open and retry.');
            }
            return;
          }
          continue;
        }
        if (active.conflict || !flushRequested.current) return;
        flushRequested.current = false;
        if (navigator.onLine && active.dirty && !active.rows.some(row => row.state !== 'draft' && row.state !== 'saved')) {
          try { accept(await saveServerStockReview(scope, active)); }
          catch (cause) {
            if (!sameAccount()) return;
            if (cause instanceof StockReviewRequestError && cause.code === 'REVISION_CONFLICT') {
              const latest = await loadStockReview(scope).catch(() => null);
              if (!sameAccount()) return;
              if (latest?.job === active.job && !latest.syncError) {
                accept(latest);
                continue;
              }
            }
            const message = cause instanceof Error ? cause.message : 'Corrections were not saved to your account.';
            accept({ ...active, syncError: message });
          }
        }
      }
    })().finally(() => {
      saving.current = false;
      if (!sameAccount()) return;
      setSavingCorrections(false);
      // A new event can arrive after the loop returns but before this microtask.
      const active = current.current;
      if (!deviceFailed && active?.rows && !active.pendingApproval && !active.conflict
        && (corrections.current.size || flushRequested.current)) {
        saveCorrections();
        return;
      }
      const choice = queuedDuplicate.current;
      if (choice) {
        queuedDuplicate.current = null;
        setDuplicateQueued(false);
        if (deviceFailed || !active?.rows || active.pendingApproval || active.conflict) {
          setResolutionNotice(copy('Your choice was not applied. Resolve the draft save issue, then compare these rows again.'));
        } else choice();
      }
    });
  };
  const flushCorrections = () => {
    if (working.current || !sameAccount()) return;
    flushRequested.current = true; saveCorrections();
  };
  const editRows = (updates: Map<string, RowCorrections>, discrete = false) => {
    const active = current.current;
    if (working.current || !sameAccount() || !active?.rows || active.pendingApproval || active.conflict
      || Array.from(updates).some(([id]) => active.rows?.find(row => row.receiptId === id)?.state !== 'draft')) return false;
    for (const [id, changes] of updates) corrections.current.set(id, { ...corrections.current.get(id), ...changes });
    setDraft(value => value?.rows ? { ...value, rows: correctedRows(value.rows, updates), dirty: true, selection: undefined } : value);
    setReviewing(false); setSelectedIds(ids => ids.filter(id => !updates.has(id))); setPhysicalReceived(false);
    if (discrete) flushRequested.current = true;
    saveCorrections();
    return true;
  };
  const edit = (receiptId: string, changes: RowCorrections, discrete = false) => editRows(new Map([[receiptId, changes]]), discrete);
  const rows = draft?.rows || emptyRows;
  useEffect(() => {
    if (draft?.rows) onDraftRowsChange?.(draft.rows);
  }, [draft?.rows, onDraftRowsChange]);

  useEffect(() => {
    const active = current.current;
    if (
      loading ||
      working.current ||
      !active ||
      active.job !== job ||
      sourceRowCount <= active.sourceRows.length
    ) {
      return;
    }
    const previousCount = active.sourceRows.length;
    let cancelled = false;
    void loadStockReview(scope)
      .then(latest => {
        if (cancelled || !sameAccount() || !latest || latest.job !== job) return;
        const addedIds = (latest.rows ?? [])
          .slice(previousCount)
          .map(item => item.receiptId);
        if (addedIds.length > 0) {
          setNewlyArrivedIds(prev => new Set([...prev, ...addedIds]));
        }
        accept(latest);
      })
      .catch(() => {
        /* Keep existing view intact if live sync reload fails transiently. */
      });
    return () => {
      cancelled = true;
    };
  }, [accept, job, loading, sameAccount, scope, sourceRowCount]);

  useEffect(() => {
    if (
      !pendingPatchBundle ||
      pendingPatchBundle.jobId !== job ||
      appliedPatchIds.current.has(pendingPatchBundle.patchId) ||
      loading ||
      busy ||
      saving.current ||
      working.current ||
      !current.current?.rows ||
      current.current.pendingApproval ||
      current.current.conflict
    ) {
      return;
    }
    const active = current.current;
    const currentRows = active.rows!;
    const selectedSet = new Set(selectedIds);
    const selectedIndices = currentRows
      .map((item, idx) => (selectedSet.has(item.receiptId) ? idx : -1))
      .filter(idx => idx >= 0);

    const patched = applyDraftPatchBundle(
      { job: active.job, rows: currentRows },
      selectedIndices,
      pendingPatchBundle,
    );
    appliedPatchIds.current.add(pendingPatchBundle.patchId);

    const highlightedIndices = patched.nextRows
      .map((nextRow, idx) => {
        const prevRow = currentRows[idx];
        const prevSelected = selectedSet.has(prevRow.receiptId);
        const nextSelected = patched.nextSelectedIndices.includes(idx);
        const changed =
          prevSelected !== nextSelected ||
          JSON.stringify(toServerRow(prevRow, idx)) !== JSON.stringify(toServerRow(nextRow, idx));
        return changed ? idx : -1;
      })
      .filter(idx => idx >= 0);

    void (async () => {
      try {
        const saved = await saveStockReview(scope, active, patched.nextRows);
        if (!sameAccount()) return;
        accept(saved);
        setSelectedIds(
          patched.nextSelectedIndices
            .map(idx => patched.nextRows[idx]?.receiptId)
            .filter((id): id is string => Boolean(id)),
        );
        setReviewing(false);
        setPhysicalReceived(false);
        setChatUndoState({
          patchId: pendingPatchBundle.patchId,
          labels: patched.appliedLabels.length ? patched.appliedLabels : pendingPatchBundle.summary,
          snapshot: patched.undoSnapshot,
          highlightedIndices,
        });
        onPatchApplied?.(pendingPatchBundle.patchId);
      } catch (cause) {
        if (sameAccount()) {
          setError(cause instanceof Error ? cause.message : 'Could not apply chat edits to draft.');
        }
      }
    })();
  }, [accept, busy, job, loading, onPatchApplied, pendingPatchBundle, sameAccount, scope, selectedIds]);

  const undoChatPatch = async () => {
    if (!chatUndoState || working.current || saving.current || !sameAccount()) return;
    const active = current.current;
    if (!active?.rows || active.pendingApproval || active.conflict) return;
    const restored = restoreDraftPatchUndo(chatUndoState.snapshot);
    try {
      const saved = await saveStockReview(scope, active, restored.rows);
      if (!sameAccount()) return;
      accept(saved);
      setSelectedIds(
        restored.selectedIndices
          .map(idx => restored.rows[idx]?.receiptId)
          .filter((id): id is string => Boolean(id)),
      );
      setReviewing(false);
      setPhysicalReceived(false);
      setChatUndoState(null);
      setResolutionNotice(copy('Last chat edit undone.'));
    } catch (cause) {
      if (sameAccount()) {
        setError(cause instanceof Error ? cause.message : 'Could not undo chat edit.');
      }
    }
  };
  const bulk = rows.length > pageSize;
  const selectableProducts = useMemo(() => products.filter(availableProduct), [products]);
  const productById = useMemo(() => new Map(selectableProducts.map(product => [product.id, product])), [selectableProducts]);
  const warehouseById = useMemo(() => new Map(warehouses.map(warehouse => [warehouse.id, warehouse])), [warehouses]);
  const productNames = useMemo(() => new Set(products.map(product => product.name.trim().toLowerCase())), [products]);
  const productSkus = useMemo(() => new Set(products.map(product => product.sku.trim().toLowerCase())), [products]);
  const seen = new Map<string, Set<string>>();
  const keysByRow = new Map<string, string[]>();
  const resolvedByTarget = new Map<number, number[]>();
  const sourceIndexById = new Map<string, number>();
  rows.forEach((row, index) => {
    sourceIndexById.set(row.receiptId, index);
    if (!row.resolution) return;
    const targetIndex = row.resolution.target_row_index;
    const contributors = resolvedByTarget.get(targetIndex) ?? [];
    contributors.push(index);
    resolvedByTarget.set(targetIndex, contributors);
  });
  for (const row of rows) {
    if (row.resolution) continue;
    const keys = row.mode === 'new'
      ? [row.newName.trim() && `name:${row.newName.trim().toLowerCase()}`, row.newSku.trim() && `sku:${row.newSku.trim().toLowerCase()}`]
      : [row.productId && `product:${row.productId}`];
    if (row.savedProductId) keys.push(`product:${row.savedProductId}`);
    keysByRow.set(row.receiptId, keys);
    for (const key of keys.filter(Boolean)) {
      if (!seen.has(key)) seen.set(key, new Set());
      seen.get(key)!.add(row.receiptId);
    }
  }
  const fuzzyMatchById = useMemo(() => {
    const map = new Map<string, { product: Product; score: number }>();
    for (const row of rows) {
      if (row.state !== 'draft' || row.resolution || row.mode !== 'new' || dismissedFuzzyIds.has(row.receiptId)) {
        continue;
      }
      const candidateName = row.newName || row.source;
      if (!candidateName) continue;
      const match = findBestFuzzyCatalogMatch(candidateName, selectableProducts);
      if (match) map.set(row.receiptId, match);
    }
    return map;
  }, [dismissedFuzzyIds, rows, selectableProducts]);
  const issuesByRow = new Map(rows.filter(row => row.state === 'draft' && !row.resolution).map(row => {
    const product = productById.get(row.productId);
    const issues = rowIssues(row, product, warehouseById.get(row.warehouseId));
    const rowIndex = sourceIndexById.get(row.receiptId);
    const printedUnit = rowIndex !== undefined ? sourceStockUnit(draft?.sourceRows[rowIndex]) : undefined;
    if (draft?.source?.kind === 'image' && !printedUnit) {
      if (row.mode === 'new' && !STOCK_UNITS.some(unit => unit === row.stockUnit)) {
        issues.push('Confirm unit: choose the stock unit for this photo item.');
      } else if (row.mode === 'existing' && product && !confirmedPhotoUnits.has(row.receiptId)) {
        issues.push(`Confirm unit: verify quantity and cost are in ${product.stock_unit}.`);
      }
    }
    if (row.mode === 'new' && (productNames.has(row.newName.trim().toLowerCase()) || productSkus.has(row.newSku.trim().toLowerCase())))
      issues.push('A product with this name or SKU is already in your catalog. Match it before receiving.');
    if (fuzzyMatchById.has(row.receiptId))
      issues.push('Confirm whether this matches an existing product or keep as new.');
    if (keysByRow.get(row.receiptId)?.some(key => (seen.get(key)?.size ?? 0) > 1))
      issues.push('This product appears on multiple lines. Editing saves the draft. Choose Compare repeated rows to resolve the repeat.');
    return [row.receiptId, issues] as const;
  }));
  const eligible = (row: StockReviewRow) => !catalogError && issuesByRow.get(row.receiptId)?.length === 0;
  const selectedIdSet = new Set(selectedIds);
  const selected = rows.filter(row => selectedIdSet.has(row.receiptId) && eligible(row));
  const needsAttention = rows.filter(row => row.state === 'draft' && !row.resolution && (!eligible(row) || !!row.error));
  const missingPriceRows = rows.filter(row => row.state === 'draft' && !row.resolution && row.mode === 'new' && !validCost(row.sellingPrice));
  const duplicateFilterRows = rows.filter(row => Boolean(row.resolution) || (row.state === 'draft' && !row.resolution && Boolean(keysByRow.get(row.receiptId)?.some(key => (seen.get(key)?.size ?? 0) > 1))));
  const readyRows = rows.filter(row => eligible(row) && !row.error);
  const completedCount = rows.filter(row => row.state === 'saved').length;
  const pendingApprovalRows = new Set(draft?.pendingApproval?.groups.map(group => group.row_index));
  const awaitingResult = (row: StockReviewRow, index: number) => row.state === 'queued' || row.state === 'confirmation_pending'
    || (row.state === 'draft' && pendingApprovalRows.has(index));
  const pendingCount = rows.filter(awaitingResult).length;
  const remainingCount = rows.filter((row, index) => row.state === 'draft' && !row.resolution && !pendingApprovalRows.has(index)).length;
  const currentFilter = filter ?? (bulk ? (needsAttention.length ? 'attention' : 'ready') : 'all');
  const attentionSet = new Set(needsAttention);
  const missingPriceSet = new Set(missingPriceRows);
  const duplicateSet = new Set(duplicateFilterRows);
  const readySet = new Set(readyRows);
  const search = query.trim().toLowerCase();
  const visibleRows = rows.map((row, index) => ({ row, index })).filter(({ row }) =>
    (currentFilter === 'all' || row.receiptId === focusedRow || row.receiptId === editor
      || (currentFilter === 'attention' ? attentionSet
        : currentFilter === 'missing_price' ? missingPriceSet
        : currentFilter === 'duplicates' ? duplicateSet
        : readySet).has(row))
    && (!search || [row.source, row.newName, row.newSku, productById.get(row.productId)?.name, productById.get(row.productId)?.sku]
      .some(value => value?.toLowerCase().includes(search))));
  const currentPage = Math.min(page, Math.max(0, Math.ceil(visibleRows.length / pageSize) - 1));
  const pageRows = visibleRows.slice(currentPage * pageSize, (currentPage + 1) * pageSize);
  const selection = reviewing && !draft?.pendingApproval ? draft?.selection : undefined;
  const hasOutcome = resultRequested || !!draft?.pendingApproval || pendingCount > 0 || completedCount > 0;
  const stage = selection ? 'approval' : draft?.pendingApproval || (hasOutcome && !editingRemaining) ? 'result' : 'review';
  const locked = loading || busy || !!draft?.pendingApproval || !!draft?.conflict;
  const actionsLocked = locked || savingCorrections || correctionError;
  const duplicateActionsLocked = locked || correctionError || duplicateQueued;
  const onlineActionsLocked = actionsLocked || !isOnline;
  const missingLocation = rows.some(row => row.state === 'draft' && !row.warehouseId);
  useEffect(() => {
    if (!loading && visible) heading.current?.focus();
  }, [loading, stage, visible]);
  useEffect(() => {
    const reconnected = isOnline && !previouslyOnline.current;
    previouslyOnline.current = isOnline;
    if (reconnected && catalogError && !working.current && !saving.current && !corrections.current.size) {
      queueMicrotask(() => {
        if (!sameAccount() || working.current || saving.current || corrections.current.size) return;
        setLoading(true); setReload(value => value + 1);
      });
    }
  }, [catalogError, isOnline, sameAccount]);

  const setupFirstLocation = () => run(async () => {
    const active = current.current;
    if (!active || active.pendingApproval || active.conflict) return;
    const online = navigator.onLine;
    setLocationNotice('');
    const readLocations = async () => {
      const locations = (await loadAll<Warehouse>('warehouses', warehouseColumns, organizationId))
        .filter(item => item.organization_id === organizationId);
      if (!sameAccount()) throw new Error('The signed-in account changed. Reopen this review.');
      setWarehouses(locations);
      setWarehouseCatalogKnown(true);
      return locations;
    };
    const existing = online ? await readLocations() : warehouses;
    const refreshProducts = async () => {
      if (!online || !catalogError) return;
      const confirmedProducts = await loadAll<Product>('products', productColumns, organizationId);
      if (!sameAccount()) return;
      setProducts(confirmedProducts.filter(item => item.organization_id === organizationId));
      setCatalogError('');
    };
    let location = active.firstLocation;
    if (!location) {
      if (existing.length || !warehouseCatalogKnown) return;
      const name = locationName.trim();
      if (!name || name.length > 255) throw new Error('Enter a stock location name up to 255 characters.');
      const db = await getDB();
      const cached = (await db.getAll('warehouses')).filter(row => row.organization_id === organizationId);
      for (const row of cached) {
        const queued = await db.getAllFromIndex('sync_queue', 'by-queue-key', ['warehouses', row.id, 'INSERT']);
        if (queued.some(item => item.status !== 'synced')) {
          setLocationNotice('A stock location is already saved on this device. Check its sync status before creating another.');
          return;
        }
      }
      if (!sameAccount()) return;
      location = { id: generateId(), name };
      accept(await stageFirstStockLocation(scope, active, location));
    }
    const { id, name } = location;
    const confirmLocation = async (locations: Warehouse[]) => {
      const confirmed = locations.find(item => item.id === id);
      if (!confirmed) return false;
      if (confirmed.name !== name || !confirmed.is_main || confirmed.description || confirmed.address) {
        accept(await resolveFirstStockLocation(scope, current.current!));
        setLocationNotice('This location changed. Choose the current location before receiving stock.');
      } else {
        accept(await resolveFirstStockLocation(scope, current.current!, confirmed.id));
        setLocationNotice('Stock location confirmed. Check your items and continue.');
      }
      setShowLocationForm(false);
      await refreshProducts();
      return true;
    };
    if (online && await confirmLocation(existing)) return;
    if (active.firstLocation) {
      const db = await getDB();
      const queued = await db.getAllFromIndex('sync_queue', 'by-queue-key', ['warehouses', id, 'INSERT']);
      if (!sameAccount()) return;
      if (queued.some(item => item.status !== 'synced')) {
        setLocationNotice(queued.some(item => item.status === 'failed')
          ? 'This location could not sync. Use Upload / sync now, then check this location again.'
          : 'Location saved on this device. Waiting to sync.');
        return;
      }
    }
    if (existing.length) {
      accept(await resolveFirstStockLocation(scope, current.current!));
      setLocationNotice('A stock location is now available. Choose where to receive these items.');
      await refreshProducts();
      return;
    }
    if (!sameAccount()) return;
    const outcome = await saveWarehouse({ organizationId, id,
      data: { name, description: '', address: '', is_main: true } }).catch(async cause => {
      if (!active.firstLocation && cause instanceof WarehouseCreateRejected && sameAccount()) {
        accept(await resolveFirstStockLocation(scope, current.current!));
      }
      throw cause;
    });
    if (!sameAccount()) return;
    if (outcome === 'pending') {
      setLocationNotice('Location saved on this device. Waiting to sync.');
      return;
    }
    if (!await confirmLocation(await readLocations())) throw new Error('The location is awaiting server confirmation. Check it again before receiving stock.');
  });

  const fillLocations = (warehouseId: string) => run(async () => {
    const active = current.current;
    if (!active?.rows || !warehouseById.has(warehouseId)) return;
    accept(await saveStockReview(scope, active, active.rows.map(row => row.state === 'draft' && !row.warehouseId
      ? { ...row, warehouseId, error: undefined, changes: undefined } : row)));
    setSelectedIds([]); setPhysicalReceived(false);
  });
  const prepare = () => run(async () => {
    if (!navigator.onLine) throw new Error('Reconnect to review current stock changes.');
    if (!physicalReceived || !current.current || selected.length === 0) return;
    const indices = selected.map(row => rows.indexOf(row));
    const next = await previewStockSelection(scope, current.current, indices, deliveryReference, distinctDelivery);
    accept(next); setDeliveryReference(next.selection?.delivery_reference ?? deliveryReference); setApprovalPage(0); setReviewing(true);
  });
  const execute = async (index: number) => {
    if (!sameAccount()) throw new Error('The signed-in account changed. Reopen this review.');
    if (!navigator.onLine) throw new Error('Reconnect to check this receipt before continuing.');
    const active = current.current, row = active?.rows?.[index];
    if (!active || !row?.attempt || row.state !== 'confirmation_pending') return;
    const result = await submitStockReviewReceipt(scope, row.attempt);
    if (!sameAccount()) throw new Error('The signed-in account changed. Reopen this review.');
    accept(await recordStockExecution(scope, current.current!, result));
  };
  const apply = () => run(async () => {
    if (!navigator.onLine) throw new Error('Reconnect before approving stock. No new stock has been submitted.');
    const active = current.current;
    if (!active?.selection || !reviewing) return;
    const indices = active.selection.groups.map(group => group.row_index);
    const approved = accept(await approveStockSelection(scope, active));
    setResultPage(0);
    setResultRequested(true);
    setEditingRemaining(false);
    setReviewing(false); setSelectedIds([]); setPhysicalReceived(false);
    if (approved.pendingApproval) return;
    const batchSize = 10;
    if (indices.length > 2) {
      for (let start = 0; start < indices.length; start += batchSize) {
        if (!sameAccount()) throw new Error('The signed-in account changed. Reopen this review.');
        const chunkIndices = indices.slice(start, start + batchSize);
        const latestBefore = current.current;
        const attempts = chunkIndices
          .map(idx => latestBefore?.rows?.[idx])
          .filter((row): row is StockReviewRow & { attempt: StockReviewAttempt } =>
            Boolean(row?.attempt && row.state === 'confirmation_pending'),
          )
          .map(row => row.attempt);
        if (attempts.length === 0) continue;
        try {
          const results = await submitStockReviewBatch(scope, attempts);
          if (!sameAccount()) throw new Error('The signed-in account changed. Reopen this review.');
          accept(await recordStockExecutionBatch(scope, current.current!, results));
        } catch {
          // Fall back to row-by-row execution for this chunk so any completed row is preserved cleanly.
          for (const index of chunkIndices) {
            if (!sameAccount()) throw new Error('The signed-in account changed. Reopen this review.');
            try { await execute(index); }
            catch (cause) {
              if (!sameAccount()) throw cause;
              const latest = current.current;
              if (latest?.rows) accept(await saveStockReview(scope, latest, latest.rows.map((row, rowIndex) => rowIndex === index
                ? { ...row, error: 'Receipt confirmation pending. Check its original status before retrying.' } : row)));
            }
          }
        }
      }
    } else {
      for (const index of indices) {
        if (!sameAccount()) throw new Error('The signed-in account changed. Reopen this review.');
        try { await execute(index); }
        catch (cause) {
          if (!sameAccount()) throw cause;
          const latest = current.current;
          if (latest?.rows) accept(await saveStockReview(scope, latest, latest.rows.map((row, rowIndex) => rowIndex === index
            ? { ...row, error: 'Receipt confirmation pending. Check its original status before retrying.' } : row)));
        }
      }
    }

    // Automatically close the review once every row is saved or resolved so the owner
    // can immediately receive another stock list without manually clicking "Close review".
    const finalDraft = current.current;
    if (sameAccount() && onReviewAutoClosed && finalDraft && isStockReviewFullyDone(finalDraft)) {
      try {
        await clearStockReview(scope, finalDraft);
        if (sameAccount()) {
          setAutoClosed(true);
          onReviewAutoClosed(finalDraft.job);
        }
      } catch {
        // Non-fatal: completed receipts are already committed; owner can still close manually if needed.
      }
    }
  });
  const check = (index?: number, retry = false, discardLocalEdits = false) => run(async () => {
    if (!navigator.onLine) throw new Error('Reconnect to check the original receipt.');
    const original = index === undefined ? undefined : current.current?.rows?.[index]?.attempt;
    const saved = await loadStockReview(scope, { discardLocalEdits });
    if (!saved) throw new Error('This review could not be reopened.');
    accept(saved); setReviewing(false); setSelectedIds([]); setPhysicalReceived(false);
    if (stage === 'result') setResultRequested(true);
    if (saved.syncError) throw new Error(saved.syncError);
    if (retry && index !== undefined) {
      const row = saved.rows?.[index];
      if (row?.state === 'saved' || row?.state === 'draft') return;
      if (!row?.attempt?.approval_id || row.attempt.operation_id !== original?.operation_id)
        throw new Error('Keep the original receipt. Its reviewed approval must be resolved before any retry.');
      await execute(index);
    }
  });
  const stageIndex = stage === 'review' ? 1 : stage === 'approval' ? 2 : 3;
  const title = stage === 'review' ? 'Check the stock' : stage === 'approval' ? 'Approve changes' : 'Receipt summary';
  const subtitle = stage === 'review' ? 'Compare the source, correct the details, then choose what to receive.'
    : stage === 'approval' ? 'Review exactly what this receipt will change.' : 'See which items were received and what needs attention.';
  const sourceLabel = copy(draft?.source ? SOURCE_LABELS[draft.source.kind] : 'Saved stock list');
  const sourceTotal = stage === 'review' && draft ? extractedTotal(draft.sourceRows) : null;
  const navigationLocked = loading || busy || savingCorrections || correctionError;
  const navigateBack = () => {
    if (!working.current && !saving.current && corrections.current.size === 0) onBackToOverview?.();
  };
  const rowWarnings = (row: StockReviewRow) => <>
    {row.error && <p role="alert" className={styles.rowError}>{row.error}</p>}
    {row.changes?.map(change => <p key={change.field} className={styles.rowError}>{change.field}: {copy('Reviewed')} {display(change.reviewed)} → {copy('Current')} {display(change.current)}. {copy('Check the proposed row above and review again.')}</p>)}
  </>;
  const applyBulkMarkup = (percent: number): number => {
    if (actionsLocked || working.current || !sameAccount()) return 0;
    const updates = new Map<string, RowCorrections>();
    for (const row of rows) {
      if (
        row.state === 'draft' &&
        !row.resolution &&
        row.mode === 'new' &&
        !validCost(row.sellingPrice) &&
        validCost(row.unitCost) &&
        Number(row.unitCost) > 0
      ) {
        const selling = Math.min(9_999_999_999.99, Number((Number(row.unitCost) * (1 + percent / 100)).toFixed(2)));
        updates.set(row.receiptId, { sellingPrice: selling.toFixed(2) });
      }
    }
    if (updates.size === 0) return 0;
    return editRows(updates, true) ? updates.size : 0;
  };
  const selectionTotal = selected.reduce((sum, row) => sum + (lineTotalMinor(row.quantity, row.unitCost) ?? BigInt(0)), BigInt(0));
  const sourceReference = (index: number) => draft?.sourceRows[index]?.source_reference || `${copy('Source row')} ${index + 1}`;
  const resolveDuplicate = (target: StockReviewRow, targetIndex: number, donor: StockReviewRow, kind: DuplicateResolution['kind']) => {
    const donorIndex = sourceIndexById.get(donor.receiptId);
    if (donorIndex === undefined || queuedDuplicate.current) return;
    const applyChoice = () => {
      const latest = current.current;
      const stillMatches = (index: number, expected: StockReviewRow) => {
        const actual = latest?.rows?.[index];
        return actual?.state === 'draft' && !actual.resolution && actual.receiptId === expected.receiptId
          && JSON.stringify(toServerRow(actual, index)) === JSON.stringify(toServerRow(expected, index));
      };
      if (!stillMatches(targetIndex, target) || !stillMatches(donorIndex, donor)) {
        setResolutionNotice(copy('These rows changed while saving. Check both rows again before choosing.'));
        return;
      }
      const updates = new Map<string, RowCorrections>([[donor.receiptId, { mode: 'existing', productId: '', resolution: {
        kind, target_row_index: targetIndex, original_mode: donor.mode, original_product_id: donor.productId || null,
      } }]]);
      updates.set(target.receiptId, kind === 'combined_duplicate' ? { quantity: String(Number(target.quantity) + Number(donor.quantity)) } : {});
      if (!editRows(updates, true)) return;
      setResolutionNotice(copy(kind === 'combined_duplicate' ? 'Rows combined in the draft. Review the new quantity before approving.'
        : kind === 'deferred_duplicate' ? 'One row was set aside for manual receiving. Check the remaining row before approving it.'
          : 'Repeated row set aside. Its source stays in the draft.'));
      requestAnimationFrame(() => heading.current?.focus());
    };
    setResolutionNotice('');
    if (saving.current) {
      queuedDuplicate.current = applyChoice;
      setDuplicateQueued(true);
    } else applyChoice();
  };
  const restoreDuplicate = (donor: StockReviewRow) => {
    const resolution = donor.resolution;
    if (!resolution) return;
    const target = rows[resolution.target_row_index];
    if (target?.state !== 'draft') return;
    const updates = new Map<string, RowCorrections>([[donor.receiptId, { mode: resolution.original_mode,
      productId: resolution.original_product_id ?? '', resolution: undefined }]]);
    updates.set(target.receiptId, resolution.kind === 'combined_duplicate'
      ? { quantity: String(Number(target.quantity) - Number(donor.quantity)) } : {});
    editRows(updates, true);
  };
  const resultLines = rows.map((row, index) => ({ row, index }));
  if (bulk) resultLines.sort((a, b) => Number(awaitingResult(b.row, b.index)) - Number(awaitingResult(a.row, a.index))
    || Number(b.row.state === 'saved') - Number(a.row.state === 'saved'));
  const reviewActions = rows.some(row => row.state === 'draft' && !row.resolution) && <div className={styles.reviewActions}>
    <label className={styles.reviewSearch}>{copy('Delivery reference (optional)')}
      <Input value={deliveryReference} maxLength={120} disabled={locked} onChange={event => { setDeliveryReference(event.target.value); setDistinctDelivery(false); }} />
      <small>{copy('Use an invoice or delivery number to help detect stock already received.')}</small>
    </label>
    {checkDelivery && <label className={styles.physical}>
      <input type="checkbox" checked={distinctDelivery} disabled={locked || !deliveryReference.trim()} onChange={event => setDistinctDelivery(event.target.checked)} />
      <span><strong>{copy('This is a different delivery from the one already reviewed')}</strong>
        <small>{copy('Check the earlier receipt first. Only continue if these goods arrived in a separate delivery with its own reference.')}</small></span>
    </label>}
    <label className={styles.physical}><input type="checkbox" disabled={locked || correctionError} checked={physicalReceived} onChange={event => setPhysicalReceived(event.target.checked)} />
      <span><strong>{copy('I checked that these goods have arrived')}</strong><small>{copy('Only receive stock physically delivered to the selected warehouses.')}</small></span>
    </label>
    <div className={styles.reviewAction}>
      <div role="status"><strong>{selected.length} {copy(selected.length === 1 ? 'item selected' : 'items selected')}</strong><span>{money(selectionTotal)} {copy('receipt cost')}</span></div>
      <Button disabled={onlineActionsLocked || selected.length === 0 || !physicalReceived || (checkDelivery && !distinctDelivery)} onClick={prepare}>{copy('Review exact stock changes')}<ArrowRight aria-hidden="true" /></Button>
    </div>
  </div>;

  return <MotionConfig reducedMotion="user"><section className={styles.review} aria-label={copy('Review stock receiving')}>
    <header className={styles.heading}>
      <div><h1 ref={heading} tabIndex={-1}>{copy(title)}</h1><p>{copy(subtitle)}</p></div>
      {onBackToOverview && stage !== 'result' && <Button variant="ghost" className={styles.back} disabled={navigationLocked} onClick={navigateBack}>
        <ArrowLeft aria-hidden="true" /><span>{copy('Back to overview')}</span></Button>}
    </header>
    {!isOnline && <div role="status" className={styles.notice} data-tone="warning">
      <WifiOff aria-hidden="true" />
      <div><strong>{copy('You’re offline')}</strong><p>{copy('You can keep editing draft items on this device. Reconnect to review current changes, approve stock or check a receipt.')}</p></div>
    </div>}
    <ol aria-label={copy('Stock review progress')} className={styles.steps}>
      {['Add a source', 'Check items', 'Approve', 'Result'].map((label, index) => <li key={label}
        aria-current={stageIndex === index ? 'step' : undefined} data-complete={stageIndex > index}>
        <span className={styles.stepNumber} aria-hidden="true">{stageIndex > index ? <Check /> : index + 1}</span>
        <span>{copy(label)}</span>
      </li>)}
    </ol>
    {loading ? <p role="status" className={styles.state}>{copy('Opening your saved stock review...')}</p> : <>
      {error && <p role="alert" className={styles.notice} data-tone="error">{error}</p>}
      {correctionError && <div className={styles.controls}>
        <Button variant="outline" onClick={saveCorrections}>{copy('Retry saving corrections')}</Button>
        <Button variant="outline" onClick={() => {
          if (saving.current || working.current || !sameAccount()) return;
          corrections.current.clear(); flushRequested.current = false; setCorrectionError(false);
          setLoading(true); setError(''); setCatalogError(''); setReload(value => value + 1);
        }}>{copy('Discard unsaved corrections and reload')}</Button>
      </div>}
      {draft?.syncError && <p role="alert" className={styles.notice} data-tone="error">{draft.syncError}</p>}
      {catalogError && <p role="status" className={styles.notice}>{copy(catalogError)}</p>}
      {draft?.conflict && <div role="alert" className={styles.recovery}>
        <p>{copy('This account review changed on another device. Your unsaved device corrections are preserved below. They have not replaced the account review.')}</p>
        <Button variant="outline" disabled={navigationLocked || !isOnline} onClick={() => check(undefined, false, true)}>{copy('Reload account review and discard these device edits')}</Button>
      </div>}
      {(error || catalogError || draft?.syncError) && <Button variant="outline" disabled={busy || savingCorrections || correctionError} onClick={() => {
        setLoading(true); setError(''); setCatalogError(''); setReviewing(false); setSelectedIds([]); setPhysicalReceived(false); setReload(value => value + 1);
      }}>{copy('Reload saved review')}</Button>}
      {busy && <p role="status" className={styles.state}>{copy('Working on your stock review...')}</p>}

      {stage === 'review' && <>
        {rows.length === 0 ? <div className={styles.empty}><Receipt aria-hidden="true" /><h2>{copy('No product rows were found')}</h2>
          <p>{copy('Close this review and correct the source.')}</p></div> : <>
          <div className={styles.context}>
            <span className={styles.contextIcon}><Receipt aria-hidden="true" /></span>
            <div className={styles.contextSource}><strong>{sourceLabel}</strong><span>{rows.length} {copy(rows.length === 1 ? 'item in this review' : 'items in this review')}</span>
              <p role="status">{copy(correctionError ? 'Some corrections are only on this screen. Retry saving before leaving.'
                : savingCorrections ? 'Saving your corrections...'
                : draft?.dirty ? 'Corrections saved on this device; not yet saved to your account.'
                : draft?.serverRevision ? 'Review saved to your account. Selection is not approval.'
                : 'Review saved on this device; not yet saved to your account.')}</p>
            </div>
            {sourceTotal !== null && <div className={styles.contextTotal}><span>{copy('Extracted total')}</span><strong>{money(sourceTotal)}</strong></div>}
          </div>
          {draft?.firstLocation ? <div className={styles.recovery}>
            <div><strong>{copy('Confirm your stock location')}</strong>
              <p>{draft.firstLocation.name} · {copy(locationNotice || 'Location setup is awaiting confirmation. Your item edits are saved separately.')}</p></div>
            <Button variant="outline" disabled={actionsLocked || !isOnline} onClick={setupFirstLocation}>{copy('Check location')}</Button>
          </div> : <>
            {locationNotice && <p className={styles.notice} role="status">{copy(locationNotice)}</p>}
            {missingLocation && warehouseCatalogKnown && warehouses.length === 0 && <div className={styles.recovery}>
              <div><strong>{copy('Where should this stock go?')}</strong><p>{copy('Add your first stock location to receive these items. Your draft stays here.')}</p></div>
              {showLocationForm ? <form className={styles.locationForm} onSubmit={event => { event.preventDefault(); setupFirstLocation(); }}>
                <label>{copy('Stock location name')}<Input value={locationName} disabled={actionsLocked}
                  onChange={event => setLocationName(event.target.value)} required maxLength={255} /></label>
                <div className={styles.controls}>
                  <Button type="button" variant="outline" disabled={actionsLocked} onClick={() => setShowLocationForm(false)}>{copy('Cancel')}</Button>
                  <Button type="submit" disabled={actionsLocked || !locationName.trim()}>{copy('Save stock location')}</Button>
                </div>
              </form> : <Button disabled={actionsLocked} onClick={() => setShowLocationForm(true)}>{copy('Create first stock location')}</Button>}
            </div>}
            {missingLocation && warehouseCatalogKnown && warehouses.length > 0 && <div className={styles.recovery}>
              <label className={styles.locationForm}>{copy('Receiving location for items without one')}
                <NativeSelect value="" disabled={actionsLocked} onChange={event => fillLocations(event.target.value)}>
                  <option value="">{copy('Choose a receiving location')}</option>
                  {warehouses.map(warehouse => <option key={warehouse.id} value={warehouse.id}>{warehouse.name}</option>)}
                </NativeSelect>
              </label>
            </div>}
          </>}
          <div className={styles.columns}>
            <div className={styles.items}>
              {hasOutcome && <div className={styles.returnToResult}>
                <p>{completedCount} {copy('confirmed')} · {pendingCount} {copy('awaiting confirmation')}</p>
                <Button variant="outline" disabled={navigationLocked} onClick={() => setEditingRemaining(false)}>{copy('View receipt summary')}</Button>
              </div>}
              <StockStagingToolbar
                scope={scope}
                rows={rows}
                counts={{
                  all: rows.length,
                  attention: needsAttention.length,
                  missing_price: missingPriceRows.length,
                  duplicates: duplicateFilterRows.length,
                  ready: readyRows.length,
                }}
                currentFilter={currentFilter}
                onFilterChange={next => {
                  setFilter(next);
                  setPage(0);
                  setEditor(null);
                }}
                readyCount={readyRows.length}
                onSelectReady={() => {
                  if (working.current || !sameAccount()) return;
                  setSelectedIds(readyRows.map(row => row.receiptId));
                  setPhysicalReceived(false);
                }}
                selectReadyDisabled={locked || correctionError}
                selectReadyDescribedBy={bulk ? 'stock-ready-selection-scope' : undefined}
                bulk={bulk}
                searchQuery={query}
                onSearchQueryChange={next => {
                  setQuery(next);
                  setPage(0);
                  setEditor(null);
                }}
                isOnline={isOnline}
                locked={actionsLocked}
                defaultWarehouseId={rows.find(r => r.warehouseId)?.warehouseId || warehouses.find(w => w.is_main)?.id || warehouses[0]?.id}
                onApplyBulkMarkup={applyBulkMarkup}
                onMarketPricesLoaded={results => setMarketPricesByReceiptId(prev => ({ ...prev, ...results }))}
              />
              {bulk && <p id="stock-ready-selection-scope" className={styles.rowSummary}>{copy('Select ready includes ready items across all pages.')}</p>}
              {bulk && reviewActions}
              {chatUndoState && (
                <div
                  role="status"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--c-primary)] bg-[color-mix(in_oklch,var(--c-primary)_8%,var(--c-surface))] px-3.5 py-2.5 text-sm"
                >
                  <div className="min-w-0">
                    <strong>{copy('Updated from chat')}</strong>
                    <p className="text-xs text-muted-foreground">{chatUndoState.labels.join(' · ')}</p>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={actionsLocked}
                    onClick={() => void undoChatPatch()}
                    className="min-h-11"
                  >
                    {copy('Undo last edit')}
                  </Button>
                </div>
              )}
              {resolutionNotice && <p role="status" className={styles.notice}>{resolutionNotice}</p>}
              {needsAttention.length > 0 && <p className={styles.attentionHint}><TriangleAlert aria-hidden="true" />
                {needsAttention.length} {copy(needsAttention.length === 1 ? 'item needs a check.' : 'items need a check.')} {copy('You can receive other ready items first.')}
              </p>}
              {!visibleRows.length && <div role="status" className={styles.empty}><Check aria-hidden="true" /><h2>{copy('No items in this view')}</h2>
                <p>{copy(search ? 'Clear your search or choose another filter.' : 'Choose All items to see the full review.')}</p></div>}
              <ReviewPages label="Stock review pages" page={currentPage} length={visibleRows.length} onPage={next => { setPage(next); setEditor(null); }} />
              <div className={styles.itemStack}>
                {pageRows.map(({ row, index }) => {
                  const product = productById.get(row.productId);
                  const warehouse = warehouseById.get(row.warehouseId);
                  const name = row.mode === 'new' ? row.newName || row.source : product?.name || row.source;
                  const unit = row.mode === 'new' ? row.stockUnit : product?.stock_unit;
                  const sku = row.mode === 'new' ? row.newSku : product?.sku;
                  const matchNeeded = row.mode === 'new' || !product || !warehouse;
                  const fieldIssues = issuesByRow.get(row.receiptId) ?? [];
                  const attention = attentionSet.has(row);
                  const contributors = resolvedByTarget.get(index);
                  const editing = !row.resolution && !contributors?.length && (!bulk || editor === row.receiptId);
                  const total = lineTotalMinor(row.quantity, row.unitCost);
                  const printedUnit = sourceStockUnit(draft?.sourceRows[index]);
                  const unitNeedsCheck = printedUnit === 'unknown' || (!!printedUnit && printedUnit !== unit)
                    || (draft?.source?.kind === 'image' && !printedUnit);
                  const relatedIndex = row.state === 'draft' && !row.resolution ? keysByRow.get(row.receiptId)?.flatMap(key => [...(seen.get(key) ?? [])])
                    .map(id => sourceIndexById.get(id)).find(otherIndex => otherIndex !== undefined && otherIndex !== index && rows[otherIndex]?.state === 'draft' && !resolvedByTarget.has(otherIndex)) : undefined;
                  const related = relatedIndex === undefined ? undefined : rows[relatedIndex];
                  const comparable = related && relatedIndex !== undefined && draft && comparableDuplicate(row, related, draft.sourceRows, index, relatedIndex, unit);
                  const canCombine = comparable && related && Number(row.quantity) + Number(related.quantity) <= 2147483647;
                  const canExclude = comparable && related && !contributors?.some(contributor => rows[contributor].resolution?.kind === 'combined_duplicate')
                    && Number(row.quantity) === Number(related.quantity);
                  const canDefer = !comparable && related && row.mode === 'existing' && related.mode === 'existing'
                    && row.productId === related.productId && row.warehouseId === related.warehouseId && rowIssues(row, product, warehouse).length === 0;
                  const label = row.resolution ? resolutionLabels[row.resolution.kind]
                    : row.state === 'saved' ? 'Stock saved' : row.state !== 'draft' ? 'Receipt confirmation pending'
                    : !eligible(row) || row.error ? (matchNeeded ? 'Check product' : 'Check values') : 'Ready to review';
                  const isChatHighlighted = chatUndoState?.highlightedIndices.includes(index) ?? false;
                  const isNewlyArrived = newlyArrivedIds.has(row.receiptId);
                  const fuzzyMatch = fuzzyMatchById.get(row.receiptId);
                  const missingPhotoUnit = draft?.source?.kind === 'image' && !printedUnit;
                  const needsPhotoUnitConfirm = missingPhotoUnit && row.state === 'draft' && !row.resolution && (
                    (row.mode === 'new' && !STOCK_UNITS.some(u => u === row.stockUnit)) ||
                    (row.mode === 'existing' && Boolean(product) && !confirmedPhotoUnits.has(row.receiptId))
                  );
                  const inlineMarginPercent =
                    validCost(row.unitCost) && validCost(row.sellingPrice) && Number(row.sellingPrice) > 0
                      ? ((Number(row.sellingPrice) - Number(row.unitCost)) / Number(row.sellingPrice)) * 100
                      : null;
                  const marketSuggestion = marketPricesByReceiptId[row.receiptId];
                  const suggestedMarginPercent =
                    marketSuggestion?.suggestedPriceNgn && validCost(row.unitCost) && marketSuggestion.suggestedPriceNgn > 0
                      ? ((marketSuggestion.suggestedPriceNgn - Number(row.unitCost)) / marketSuggestion.suggestedPriceNgn) * 100
                      : null;
                  return <motion.article key={row.receiptId}
                    initial={isNewlyArrived ? { opacity: 0, y: 10 } : false}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.22 }}
                    className={`${styles.item}${isChatHighlighted ? ' ring-2 ring-[var(--c-primary)] bg-[color-mix(in_oklch,var(--c-primary)_5%,var(--c-surface))]' : ''}`}
                    data-attention={attention}
                    data-newly-arrived={isNewlyArrived ? 'true' : undefined}
                    data-chat-highlighted={isChatHighlighted ? 'true' : undefined}
                    onFocus={() => setFocusedRow(row.receiptId)} onBlur={event => {
                      if (!event.currentTarget.contains(event.relatedTarget)) setFocusedRow(null);
                    }}>
                    <div className={styles.itemTop}>
                      {row.state === 'draft' && !row.resolution ? <label className={styles.itemSelection}>
                        <input type="checkbox" checked={selectedIdSet.has(row.receiptId)}
                          disabled={locked || correctionError || !eligible(row)}
                          aria-label={`${copy('Include this row')}: ${name}`}
                          onChange={event => {
                            if (working.current || !sameAccount()) return;
                            setSelectedIds(ids => event.target.checked ? [...ids, row.receiptId] : ids.filter(id => id !== row.receiptId));
                            setReviewing(false); setPhysicalReceived(false);
                          }} />
                        <span className="sr-only">{copy('Include this row')}</span>
                      </label> : <span className={styles.itemSymbol}>{row.state === 'saved' ? <Check aria-hidden="true" /> : <Clock3 aria-hidden="true" />}</span>}
                      <div className={styles.itemName}><h2>{name}</h2><p>{row.state === 'draft' && row.mode === 'new'
                        ? copy('New product') : sku || copy('Product match needed')}</p></div>
                      {isNewlyArrived && <span className={styles.pill}>{copy('Live haul')}</span>}
                      {isChatHighlighted && <span className={styles.pill}>{copy('Edited in chat')}</span>}
                      <span className={styles.pill} data-tone={row.state === 'saved' ? 'success' : attention || row.state !== 'draft' ? 'warning' : undefined}>{copy(label)}</span>
                    </div>

                    {fuzzyMatch && row.state === 'draft' && !row.resolution && (
                      <div data-testid="fuzzy-match-banner" className={styles.fuzzyBanner}>
                        <div className="min-w-0 flex-1">
                          <strong className="block text-[var(--c-text)]">
                            {copy('Possible catalog match')} ({Math.round(fuzzyMatch.score * 100)}%)
                          </strong>
                          <span className="text-xs text-[var(--c-textMuted)]">
                            {fuzzyMatch.product.name} · {fuzzyMatch.product.sku} ({copy(fuzzyMatch.product.stock_unit)})
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            type="button"
                            size="sm"
                            disabled={locked}
                            onClick={() => {
                              const nextUnit = fuzzyMatch.product.stock_unit;
                              const shouldClearQuantities =
                                Boolean(printedUnit && nextUnit !== printedUnit) ||
                                Boolean(draft?.source?.kind === 'image' && unit && nextUnit !== unit);
                              edit(
                                row.receiptId,
                                {
                                  ...(shouldClearQuantities ? { quantity: '', unitCost: '', zeroConfirmed: false } : {}),
                                  mode: 'existing',
                                  productId: fuzzyMatch.product.id,
                                },
                                true,
                              );
                            }}
                            className="min-h-11"
                          >
                            Did you mean {fuzzyMatch.product.name}? — Match existing
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={locked}
                            onClick={() =>
                              setDismissedFuzzyIds(prev => new Set([...prev, row.receiptId]))
                            }
                            className="min-h-11"
                          >
                            {copy('Keep as new')}
                          </Button>
                        </div>
                      </div>
                    )}

                    {needsPhotoUnitConfirm && (
                      <div data-testid="confirm-unit-banner" className={styles.confirmUnitBanner}>
                        <span>
                          <strong>{copy('Confirm unit')}:</strong>{' '}
                          {row.mode === 'existing' && product
                            ? `${copy('Photo omitted the unit. Confirm these numbers are in')} ${copy(product.stock_unit)}.`
                            : copy('Photo omitted the unit. Choose the stock unit below (quantity and cost were preserved).')}
                        </span>
                        {row.mode === 'existing' && product && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={locked}
                            onClick={() =>
                              setConfirmedPhotoUnits(prev => new Set([...prev, row.receiptId]))
                            }
                            className="min-h-11"
                          >
                            Confirm unit ({copy(product.stock_unit)})
                          </Button>
                        )}
                      </div>
                    )}

                    {row.state === 'draft' && !editing && !row.resolution && <div className={styles.rowSummary}>
                      <span>{sourceReference(index)} · {row.quantity || '—'} {unit && copy(unit)} · {total === null ? '—' : money(total)}</span>
                      {fieldIssues.length > 0 && <span>{copy(fieldIssues[0])}</span>}
                    </div>}
                    {row.resolution && <div className={styles.rowSummary}>
                      <span>{copy('Related to')} {sourceReference(row.resolution.target_row_index)}.</span>
                      {rows[row.resolution.target_row_index]?.state === 'draft' && <Button variant="outline" disabled={actionsLocked} onClick={() => restoreDuplicate(row)}>{copy('Restore this row')}</Button>}
                    </div>}
                    {!!contributors?.length && <div className={styles.rowSummary}>
                      <span>{copy('Related source rows')}: {contributors.map(sourceReference).join(', ')}</span>
                      {row.state === 'draft' && <>
                        <small>{copy('Restore a related row before editing these matched details.')}</small>
                        <Button variant="ghost" onClick={() => {
                          setQuery(''); setFilter('all'); setEditor(null); setPage(Math.floor(contributors[0] / pageSize));
                        }}>{copy('Show related rows')}</Button>
                      </>}
                    </div>}
                    {row.state === 'draft' && editing && <>
                      <details className={styles.match} data-attention={matchNeeded} open={matchNeeded || undefined}>
                        <summary>{copy(row.mode === 'new' ? 'Check new product details' : matchNeeded ? 'Check product and receiving location' : 'Edit product or warehouse')}</summary>
                        <div className={styles.matchFields}>
                          <label>{copy('Stock destination')}<NativeSelect disabled={locked} value={row.mode === 'new' ? '__new__' : row.productId}
                            onChange={event => {
                              const choice = event.target.value;
                              const nextUnit = choice === '__new__' ? row.stockUnit : productById.get(choice)?.stock_unit;
                              const shouldClearQuantities = (printedUnit || (draft?.source?.kind === 'image' && unit)) && nextUnit !== unit;
                              const corrections = shouldClearQuantities
                                ? { quantity: '', unitCost: '', zeroConfirmed: false } : {};
                              edit(row.receiptId, choice === '__new__' ? { ...corrections, mode: 'new', productId: '', newSku: row.newSku.trim() || internalSku(row.receiptId) }
                                : { ...corrections, mode: 'existing', productId: choice }, true);
                            }}>
                            <option value="">{copy('Choose product')}</option><option value="__new__">{copy('Create a new product')}</option>
                            {selectableProducts.map(item => <option key={item.id} value={item.id}>{item.name} · {item.sku}</option>)}
                          </NativeSelect></label>
                          <label>{copy('Receiving warehouse')}<NativeSelect disabled={locked} value={row.warehouseId}
                            onChange={event => edit(row.receiptId, { warehouseId: event.target.value }, true)}>
                            <option value="">{copy('Choose warehouse')}</option>
                            {warehouses.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                          </NativeSelect></label>
                          {row.mode === 'new' && <>
                            <label>{copy('New product name')}<Input disabled={locked} maxLength={255} value={row.newName} onChange={event => edit(row.receiptId, { newName: event.target.value })} onBlur={flushCorrections} /></label>
                            <label>{copy('New product SKU')}<Input disabled={locked} maxLength={100} value={row.newSku} onChange={event => edit(row.receiptId, { newSku: event.target.value })} onBlur={flushCorrections} /></label>
                            <label>{copy('Stock unit')}<NativeSelect disabled={locked} value={row.stockUnit} onChange={event => edit(row.receiptId, {
                              stockUnit: event.target.value,
                              ...((printedUnit || draft?.source?.kind === 'image') && row.stockUnit && row.stockUnit !== event.target.value
                                ? { quantity: '', unitCost: '', zeroConfirmed: false } : {}),
                            }, true)}>
                              <option value="">{copy('Choose stock unit')}</option>
                              {STOCK_UNITS.map(option => <option key={option} value={option}>{copy(option)}</option>)}
                            </NativeSelect></label>
                            <label>{copy('Selling price per unit')}<Input disabled={locked} type="number" inputMode="decimal" min="0" step="0.01" value={row.sellingPrice} onChange={event => edit(row.receiptId, { sellingPrice: event.target.value })} onBlur={flushCorrections} /></label>
                          </>}
                        </div>
                      </details>
                      {unitNeedsCheck && !(draft?.source?.kind === 'image' && !printedUnit) && <p className={styles.rowError}>{copy('Check the pack size. Enter the quantity and buying cost in the selected stock unit.')}</p>}
                      <div className={styles.itemFields}>
                        <label>{copy('Quantity physically received')}
                          <span className={styles.inputUnit}><Input disabled={locked} type="number" inputMode="numeric" min="1" max="2147483647" step="1" value={row.quantity}
                            onChange={event => edit(row.receiptId, { quantity: event.target.value })} onBlur={flushCorrections} />
                            {unit && <span>{copy(unit)}</span>}</span>
                        </label>
                        <label>{copy('Buying cost per unit')}
                          <span className={styles.inputUnit}><span>₦</span><Input disabled={locked} type="number" inputMode="decimal" min="0" max="9999999999.99" step="0.01" value={row.unitCost}
                            onChange={event => edit(row.receiptId, { unitCost: event.target.value, zeroConfirmed: false })} onBlur={flushCorrections} /></span>
                        </label>
                        <div className={styles.lineTotal}>
                          <span>{copy('Line total')}</span>
                          <strong>{total === null ? '—' : money(total)}</strong>
                          {inlineMarginPercent !== null && (
                            <span
                              data-testid="row-margin-preview"
                              className={styles.marginBadge}
                              data-tone={inlineMarginPercent < 0 ? 'danger' : inlineMarginPercent < 10 ? 'warn' : 'good'}
                            >
                              {copy('Margin')} {inlineMarginPercent.toFixed(1)}%
                            </span>
                          )}
                        </div>
                      </div>
                      {marketSuggestion && row.mode === 'new' && (
                        <div data-testid="row-market-suggestion" className={styles.marketSuggestionBox}>
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5 font-semibold text-[var(--c-text)]">
                                <Sparkles className="size-3.5 text-[var(--c-primary)]" aria-hidden="true" />
                                {marketSuggestion.suggestedPriceNgn !== null ? (
                                  <span className="tt-tabular">
                                    {copy('Suggested selling price')}: ₦
                                    {marketSuggestion.suggestedPriceNgn.toLocaleString('en-NG', {
                                      minimumFractionDigits: 2,
                                      maximumFractionDigits: 2,
                                    })}
                                  </span>
                                ) : (
                                  <span>{copy('No online market offer found')}</span>
                                )}
                                {suggestedMarginPercent !== null && (
                                  <span
                                    className={styles.marginBadge}
                                    data-tone={suggestedMarginPercent < 0 ? 'danger' : suggestedMarginPercent < 10 ? 'warn' : 'good'}
                                  >
                                    {suggestedMarginPercent.toFixed(1)}% {copy('margin')}
                                  </span>
                                )}
                              </div>
                              {marketSuggestion.offers[0] && (
                                <p className="text-xs text-[var(--c-textMuted)]">
                                  {marketSuggestion.offers[0].seller} · {marketSuggestion.offers[0].observedDate}
                                  {marketSuggestion.rangeLowNgn !== null && marketSuggestion.rangeHighNgn !== null
                                    ? ` · Range ₦${marketSuggestion.rangeLowNgn.toLocaleString('en-NG')}–₦${marketSuggestion.rangeHighNgn.toLocaleString('en-NG')}`
                                    : ''}
                                </p>
                              )}
                              <p className="text-xs text-[var(--c-textMuted)]">{marketSuggestion.note}</p>
                              <p className="text-[11px] text-[var(--c-textMuted)]">{marketSuggestion.disclaimer}</p>
                            </div>
                            {marketSuggestion.suggestedPriceNgn !== null && (
                              <Button
                                type="button"
                                size="sm"
                                disabled={locked}
                                onClick={() =>
                                  edit(
                                    row.receiptId,
                                    { sellingPrice: marketSuggestion.suggestedPriceNgn!.toFixed(2) },
                                    true,
                                  )
                                }
                                className="min-h-11 shrink-0"
                              >
                                <Check className="size-3.5" aria-hidden="true" />
                                {copy('Accept')}
                              </Button>
                            )}
                          </div>
                        </div>
                      )}
                      {row.unitCost.trim() !== '' && Number(row.unitCost) === 0 && <label className={styles.check}><input type="checkbox" disabled={locked}
                        checked={row.zeroConfirmed} onChange={event => edit(row.receiptId, { zeroConfirmed: event.target.checked }, true)} />{copy('Confirm this stock really has zero buying cost')}</label>}
                      {fieldIssues.length > 0 && <ul className={styles.rowError}>{fieldIssues.map(issue => <li key={issue}>{copy(issue)}</li>)}</ul>}
                    </>}
                    {rowWarnings(row)}
                    <footer className={styles.itemFooter}>
                      <span>{warehouse ? <>{copy('Receive into')} <strong>{warehouse.name}</strong></> : <>{copy('Extracted source row')} {index + 1}</>}</span>
                      {bulk && row.state === 'draft' && !row.resolution && !contributors?.length && <Button variant="ghost" aria-expanded={editing} onClick={() => {
                        setFilter(currentFilter); setEditor(editing ? null : row.receiptId);
                      }}>{copy(editing ? 'Close editor' : 'Edit item')}</Button>}
                      {related && relatedIndex !== undefined && draft && visible && <Dialog>
                        <DialogTrigger asChild><Button variant="ghost">{copy('Compare repeated rows')}</Button></DialogTrigger>
                        <DialogContent className={styles.sourceDialog}>
                          <DialogTitle>{copy('Compare repeated rows')}</DialogTitle>
                          <DialogDescription>{copy('Check each original line and the goods that arrived.')}</DialogDescription>
                          <div className={styles.duplicateLines}>{[index, relatedIndex].map(sourceIndex => {
                            const original = draft.sourceRows[sourceIndex];
                            return <div key={sourceIndex}><strong>{sourceReference(sourceIndex)}</strong>
                              <p>{original?.name} · {original?.sku || '—'}{original?.barcode ? ` · ${original.barcode}` : ''}</p>
                              <p>{String(original?.opening_stock ?? '—')} {String(original?.source_unit ?? original?.stock_unit ?? '')} · ₦{String(original?.cost_price ?? '—')}</p>
                              <p>{copy('Reviewed')}: {rows[sourceIndex].quantity || '—'} · ₦{rows[sourceIndex].unitCost || '—'} · {warehouseById.get(rows[sourceIndex].warehouseId)?.name || '—'}</p>
                            </div>;
                          })}</div>
                          {!comparable && <p role="status">{copy(canDefer
                            ? 'These lines have different details. You can keep this line at its own quantity and cost and set the other line aside. Receive the other line separately if it also arrived.'
                            : 'These lines have conflicting details. Verify the product, unit, cost and receiving location. If the differences are correct, leave these lines for manual receiving.')}</p>}
                          {correctionError ? <p role="alert">{copy('Your last edit is still on this screen. Retry saving it before resolving these rows.')}</p>
                            : draft.conflict ? <p role="alert">{copy('The account draft changed. Check the latest saved review before resolving these rows. Your device edits are kept.')}</p>
                              : locked ? <p role="status">{copy('Wait while Track Kasuwa checks the saved review.')}</p>
                                : duplicateQueued ? <p role="status">{copy('Your choice will be applied after the earlier edits are saved.')}</p>
                                  : savingCorrections ? <p role="status">{copy('Saving earlier edits. You can choose how to resolve these rows now.')}</p> : null}
                          {resolutionNotice && <p role="status">{resolutionNotice}</p>}
                          <div className={styles.controls}>
                            {correctionError && <Button variant="outline" disabled={loading || busy || savingCorrections || !!draft.pendingApproval} onClick={saveCorrections}>{copy('Retry saving corrections')}</Button>}
                            {draft.conflict && !correctionError && <Button variant="outline" disabled={!isOnline || busy || savingCorrections} onClick={() => check()}>{copy('Check latest saved review')}</Button>}
                            {canExclude && <Button variant="outline" disabled={duplicateActionsLocked} onClick={() => resolveDuplicate(row, index, related, 'excluded_duplicate')}>{copy('Keep this row and set aside the other')}</Button>}
                            {canCombine && <Button disabled={duplicateActionsLocked} onClick={() => resolveDuplicate(row, index, related, 'combined_duplicate')}>{copy('Combine confirmed quantities')}</Button>}
                            {canDefer && <Button variant="outline" disabled={duplicateActionsLocked} onClick={() => resolveDuplicate(row, index, related, 'deferred_duplicate')}>
                              {copy('Keep')} {sourceReference(index)}, {copy('set aside')} {sourceReference(relatedIndex)}
                            </Button>}
                          </div>
                        </DialogContent>
                      </Dialog>}
                      {draft && visible && <Dialog>
                        <DialogTrigger asChild><Button variant="ghost"><FileText aria-hidden="true" />{copy('View source')}</Button></DialogTrigger>
                        <DialogContent className={styles.sourceDialog}>
                          <DialogTitle>{copy('Check against the source')}</DialogTitle>
                          <DialogDescription>{copy('Compare the original values with your review.')}</DialogDescription>
                          <SourceEvidence draft={draft} rowIndex={index} />
                        </DialogContent>
                      </Dialog>}
                    </footer>
                  </motion.article>;
                })}
              </div>
              {!bulk && reviewActions}
            </div>
            {draft && <aside className={styles.sourcePane}>
              <h2>{copy('Check against the source')}</h2>
              <SourceEvidence draft={draft} />
              <p>{copy('Use View source on an item to compare its extracted values.')}</p>
            </aside>}
          </div>
        </>}
        <Link href="/inventory" className={styles.manual}>{copy('Open inventory for the manual workflow')}</Link>
      </>}

      {selection && <section className={styles.approval} aria-label={copy('These exact changes will be applied')}>
        <header className={styles.approvalIntro}>
          <span className={styles.approvalIcon}><Check aria-hidden="true" /></span>
          <div><h2>{copy(busy ? 'Approving this receipt' : 'Ready for your approval')}</h2>
            <p>{copy(busy ? 'Wait for this request to finish before trying again.' : 'These are proposed changes. No stock has been received for this selection yet.')}</p></div>
          <span className={styles.pill} data-tone="warning">{copy(busy ? 'Approval in progress' : 'Awaiting approval')}</span>
        </header>
        <dl className={styles.destination}>
          <div><dt>{copy('Receive into')}</dt><dd>{Array.from(new Set(selection.groups.map(group => group.warehouse_name))).join(', ')}</dd></div>
          <div><dt>{copy('Source')}</dt><dd>{sourceLabel}</dd></div>
          {selection.delivery_reference && <div><dt>{copy('Delivery reference')}</dt><dd>{selection.delivery_reference}</dd></div>}
          {selection.distinct_delivery && <div><dt>{copy('Repeated source file')}</dt><dd>{copy('Confirmed as a different delivery')}</dd></div>}
        </dl>
        <ReviewPages label="Approval pages" page={approvalPage} length={selection.groups.length} onPage={setApprovalPage} />
        <div className={styles.effects}>
          {selection.groups.slice(approvalPage * pageSize, (approvalPage + 1) * pageSize).map(group => <article key={group.operation_id} className={styles.effect}>
            <div><h3>{group.product_name}</h3><p>{group.warehouse_name}</p></div>
            <div className={styles.effectStock}><span>{copy('Stock at this warehouse')}</span>
              <strong>{group.stock_before} → {group.stock_after} <small>{copy(group.stock_unit)}</small></strong></div>
            <div className={styles.effectCost}><span>{copy('Receive')} {group.quantity} × {money(group.unit_cost_minor)}</span>
              <strong>{money(BigInt(group.quantity) * BigInt(group.unit_cost_minor))}</strong></div>
            <details className={styles.effectDetails}><summary>{copy('How the average cost changes')}</summary>
              <p>{copy('Average buying cost across all warehouses')}: {money(group.cost_before_minor)} → {money(group.cost_after_minor)}.</p>
            </details>
            <p className={styles.effectNote}>{group.mode === 'new'
              ? `${copy('Create product and receive stock together')}. ${copy('Selling price per unit')}: ${money(group.selling_price_minor || '0')}.`
              : copy('Existing product; selling price unchanged.')}
              {group.cost_kind === 'free' && <> {copy('Buying cost explicitly confirmed as zero.')}</>}</p>
            {!!resolvedByTarget.get(group.row_index)?.length && <p className={styles.effectNote}>{copy('Source rows')}: {sourceReference(group.row_index)} · {resolvedByTarget.get(group.row_index)?.map(index => `${sourceReference(index)} (${copy(rows[index].resolution?.kind === 'combined_duplicate' ? 'combined' : rows[index].resolution?.kind === 'deferred_duplicate' ? 'manual receiving' : 'set aside')})`).join(', ')}</p>}
          </article>)}
        </div>
        <div className={styles.approvalTotal}><span>{copy('Total receipt cost')}</span>
          <strong>{money(selection.groups.reduce((sum, group) => sum + BigInt(group.quantity) * BigInt(group.unit_cost_minor), BigInt(0)))}</strong></div>
        <div className={styles.notice}><Check aria-hidden="true" /><div><strong>{copy(selection.groups.length > pageSize ? 'You are approving all selected items across these pages.' : 'You are approving only the items above.')}</strong>
          <p>{copy('Unselected items stay in the draft. Changed business records may require another review.')}</p></div></div>
        <div className={styles.approvalActions}>
          <Button variant="outline" disabled={actionsLocked} onClick={() => setReviewing(false)}>{copy('Back to check items')}</Button>
          <Button disabled={onlineActionsLocked} onClick={apply}><Check aria-hidden="true" />{copy(`Approve and apply ${selection.groups.length} stock receipt${selection.groups.length === 1 ? '' : 's'}`)}</Button>
        </div>
      </section>}

      {stage === 'result' && <section className={styles.result} aria-label={copy('Stock receipt outcome')}>
        <header className={styles.resultHeading}>
          <span className={styles.resultIcon} data-tone={busy || pendingCount || remainingCount ? 'warning' : 'success'}>
            {busy || pendingCount ? <Clock3 aria-hidden="true" /> : remainingCount ? <TriangleAlert aria-hidden="true" /> : <Check aria-hidden="true" />}
          </span>
          <h2>{copy(busy ? 'Recording your receipt' : pendingCount || draft?.pendingApproval ? 'The outcome is not confirmed yet'
            : remainingCount ? 'Some items still need a review' : 'Stock receipt completed')}</h2>
          <p>{copy(busy ? 'Keep this task open while Track Kasuwa checks the result.'
            : draft?.pendingApproval ? 'Approval confirmation pending. No additional stock will be submitted until its original approval is found.'
            : pendingCount ? 'Check the original operation before trying again.'
            : remainingCount ? 'Any confirmed items are preserved. Review the remaining items when you are ready.'
            : autoClosed
              ? 'All selected items were saved to your inventory and this review has been closed automatically. You can start a new stock intake right away.'
              : 'Track Kasuwa confirmed receipt of the selected items.')}</p>
        </header>
        <dl className={styles.resultCounts}>
          <div><dt>{copy('items saved')}</dt><dd>{completedCount}</dd></div>
          <div><dt>{copy('awaiting status')}</dt><dd>{pendingCount}</dd></div>
          <div><dt>{copy('remaining in draft')}</dt><dd>{remainingCount}</dd></div>
        </dl>
        {(pendingCount > 0 || draft?.pendingApproval) && <div className={styles.controls}>
          <Button disabled={busy || savingCorrections || correctionError || !isOnline} onClick={() => check()}>
            <Clock3 aria-hidden="true" />{copy(draft?.pendingApproval ? 'Check approval status' : 'Check original operation')}
          </Button>
        </div>}
        <ReviewPages label="Receipt result pages" page={resultPage} length={resultLines.length} onPage={setResultPage} />
        <ul className={styles.resultLines}>{resultLines.slice(resultPage * pageSize, (resultPage + 1) * pageSize).map(({ row, index }) => {
          const pending = awaitingResult(row, index);
          const name = row.mode === 'new' ? row.newName || row.source : products.find(item => item.id === row.productId)?.name || row.source;
          const stateLabel = row.resolution ? resolutionLabels[row.resolution.kind]
            : row.state === 'saved' ? 'Stock saved'
            : pendingApprovalRows.has(index) ? 'Approval confirmation pending'
            : row.state === 'confirmation_pending' ? 'Receipt confirmation pending'
            : row.state === 'queued' ? 'Queued for upload — not yet confirmed' : 'Not received';
          return <li key={row.receiptId}>
            <div className={styles.resultLineHeading}><strong>{name}</strong>
              <span className={styles.pill} data-tone={row.state === 'saved' ? 'success' : pending ? 'warning' : undefined}>{copy(stateLabel)}</span></div>
            {rowWarnings(row)}
            {row.state === 'saved' && <div className={styles.controls}>
              <Link className={styles.manual} href={`/products/${row.savedProductId || row.productId}/edit`}>{copy('View product')}</Link>
              {visible && (row.savedProductId || row.productId) &&
                <LocalPriceCheck scope={scope} productId={row.savedProductId || row.productId} warehouseId={row.warehouseId}
                  productName={name} job={job} rowIndex={index} lookupEnabled={!!localPrices} allowPriceWrite={!!priceWrites && row.mode === 'existing'} />}
            </div>}
            {row.state !== 'draft' && <details className={styles.sourceReference}>
              <summary>{copy('Receipt details')}</summary>
              <p>{copy('Receiving warehouse')}: {warehouses.find(item => item.id === row.warehouseId)?.name || row.warehouseId}</p>
              <p>{copy('Quantity physically received')}: {row.quantity} · {copy('Buying cost per unit')}: ₦{row.unitCost}</p>
              {row.mode === 'new' && <p>{copy('Create SKU')} {row.newSku} · {copy('Selling price per unit')}: ₦{row.sellingPrice}</p>}
              <p>{copy('Receipt reference')}: {row.attempt?.receipt_id || row.receiptId}</p>
              {row.attempt?.operation_id && <p>{copy('Operation reference')}: {row.attempt.operation_id}</p>}
            </details>}
            {pending && row.state !== 'draft' && <>
              <div className={styles.controls}><Button variant="outline" disabled={onlineActionsLocked} onClick={() => check(index)}>{copy('Check receipt status')}</Button>
                {row.state === 'confirmation_pending' && row.attempt?.approval_id && <Button variant="outline" disabled={onlineActionsLocked} onClick={() => check(index, true)}>{copy('Retry same receipt')}</Button>}</div>
              {!row.attempt?.approval_id && <p>{copy('This older receipt can only be checked here. Resolve its original result before preparing another receipt.')}</p>}
            </>}
          </li>;
        })}</ul>
        <div className={styles.resultActions}>
          {remainingCount > 0 && !draft?.pendingApproval && <Button variant={pendingCount ? 'outline' : 'default'} disabled={navigationLocked} onClick={() => { setFilter(null); setPage(0); setEditingRemaining(true); }}>
            {copy('Review remaining items')}<ArrowRight aria-hidden="true" />
          </Button>}
          {remainingCount === 0 && pendingCount === 0 && !draft?.pendingApproval && onStartNewStockIntake && (
            <Button variant="default" disabled={navigationLocked} onClick={onStartNewStockIntake}>
              {copy('Receive another stock list')}<ArrowRight aria-hidden="true" />
            </Button>
          )}
          {remainingCount === 0 && pendingCount === 0 && !draft?.pendingApproval && (
            <Link className={styles.manual} href="/inventory">{copy('View inventory')}</Link>
          )}
          {onBackToOverview && <Button variant={pendingCount || remainingCount || draft?.pendingApproval || onStartNewStockIntake ? 'outline' : 'default'} disabled={navigationLocked} onClick={navigateBack}>{copy('Back to overview')}</Button>}
        </div>
        {draft && <details className={styles.resultSource}>
          <summary>{copy('Check against the source')}</summary><SourceEvidence draft={draft} />
        </details>}
      </section>}
    </>}
  </section></MotionConfig>;
}
