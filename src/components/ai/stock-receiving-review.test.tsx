// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ImportRow } from '@/lib/imports/preview';
import type { StockReviewDraft, StockReviewRow, StockReviewScope, StockReviewAttempt } from '@/lib/ai/stock-review-draft';
import type { StockExecution, StockSelection, ReviewedStockOperation } from '@/lib/ai/stock-review-contract';
import { StockReviewRequestError } from '@/lib/ai/stock-review-contract';

type TestUser = { id: string; role: string; organization_id: string; status: string };
const mock = vi.hoisted(() => ({
  load: vi.fn(), initialize: vi.fn(), save: vi.fn(), serverSave: vi.fn(), preview: vi.fn(), approve: vi.fn(), execute: vi.fn(), record: vi.fn(),
  stageLocation: vi.fn(), resolveLocation: vi.fn(), saveWarehouse: vi.fn(), queuedLocation: false,
  WarehouseCreateRejected: class extends Error {},
  emptyProducts: false, extraProducts: [] as Array<{ id: string; organization_id: string; name: string; sku: string; barcode: string | null; stock_unit: string; cost_price: number }>, warehouses: [] as Array<{ id: string; organization_id: string; name: string; is_main: boolean }>,
  catalogFailed: false, user: { id: 'owner', role: 'business_owner', organization_id: 'org', status: 'active' } as TestUser,
  saved: null as StockReviewDraft | null,
}));
vi.mock('@/lib/ai/stock-review-draft', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/ai/stock-review-draft')>();
  return {
    toServerRow: actual.toServerRow,
    isStockReviewFullyDone: actual.isStockReviewFullyDone,
    clearStockReview: vi.fn(async () => { mock.saved = null; }),
    submitStockReviewBatch: vi.fn(async (scope: StockReviewScope, attempts: StockReviewAttempt[]) => {
      const results: StockExecution[] = [];
      for (const attempt of attempts) results.push(await mock.execute(scope, attempt));
      return results;
    }),
    recordStockExecutionBatch: vi.fn(async (scope: StockReviewScope, draft: StockReviewDraft, results: StockExecution[]) => {
      let current = draft;
      for (const result of results) current = await mock.record(scope, current, result);
      return current;
    }),
    loadStockReview: mock.load, initializeStockReviewRows: mock.initialize, saveStockReview: mock.save, saveServerStockReview: mock.serverSave,
    previewStockSelection: mock.preview, approveStockSelection: mock.approve, submitStockReviewReceipt: mock.execute, recordStockExecution: mock.record,
    stageFirstStockLocation: mock.stageLocation, resolveFirstStockLocation: mock.resolveLocation,
  };
});
vi.mock('@/store', () => ({ useAuthStore: Object.assign((pick: (state: { user: TestUser }) => unknown) => pick({ user: mock.user }), { getState: () => ({ user: mock.user }) }) }));
vi.mock('@/i18n/text', () => ({ useCopy: () => (value: string) => value, TranslatedText: ({ text }: { text: string }) => text }));
vi.mock('@/lib/offline/db', () => ({ getDB: async () => ({ getAll: async () => [], getAllFromIndex: async () => mock.queuedLocation ? [{ status: 'pending' }] : [] }) }));
vi.mock('@/lib/warehouses/save-warehouse', () => ({ saveWarehouse: mock.saveWarehouse, WarehouseCreateRejected: mock.WarehouseCreateRejected }));
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({ from: (table: string) => ({ select: () => ({ eq: () => ({ range: async () => ({
  error: mock.catalogFailed ? new Error('Catalog unavailable') : null,
  data: table === 'products' ? mock.emptyProducts ? [] : [{ id: 'product', organization_id: 'org', name: 'Rice', sku: 'RICE', barcode: null, stock_unit: 'bag', cost_price: 100 },
    { id: 'beans', organization_id: 'org', name: 'Beans', sku: 'BEANS', barcode: null, stock_unit: 'bag', cost_price: 80 }, ...mock.extraProducts]
    : mock.warehouses,
}) }) }) }) }) }));
import { StockReceivingReview } from './stock-receiving-review';
const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const sourceRows: ImportRow[] = [{ name: 'Rice', sku: 'RICE', opening_stock: '4', cost_price: '150' }];
const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
function baseRow(index = 0): StockReviewRow { return { receiptId: `job:${index}`, source: index === 0 ? 'Rice' : 'Beans',
  mode: 'existing', newName: index === 0 ? 'Rice' : 'Beans', newSku: index === 0 ? 'RICE' : 'BEANS', stockUnit: 'bag', sellingPrice: '',
  productId: index === 0 ? 'product' : 'beans', warehouseId: 'warehouse', quantity: '4', unitCost: '150', zeroConfirmed: false, state: 'draft' }; }
function makeDraft(): StockReviewDraft { return { version: 1, revision: 1, ownerId: 'owner', organizationId: 'org', job: 'job', sourceRows: clone(sourceRows), rows: [baseRow()],
  source: { kind: 'csv', text: 'Rice,4,150', hash: 'source-reference', byte_length: 10, evidence_available: true }, dirty: true }; }
function selection(draft: StockReviewDraft, indices: number[]): StockSelection {
  return { selection_id: uid(10), revision: 1, review_digest: 'a'.repeat(64), expires_at: '2099-01-01T00:00:00Z', groups: indices.map(index => ({
    row_index: index, operation_id: uid(20 + index), receipt_id: uid(30 + index), mode: draft.rows![index].mode,
    product_id: draft.rows![index].mode === 'new' ? null : uid(40 + index), warehouse_id: uid(50), product_name: draft.rows![index].newName,
    warehouse_name: 'Server Main', stock_unit: 'bag', quantity: Number(draft.rows![index].quantity), cost_kind: 'paid', unit_cost_minor: '15000',
    selling_price_minor: draft.rows![index].mode === 'new' ? '20000' : null, stock_before: 7, stock_after: 11, cost_before_minor: '10000', cost_after_minor: '11818',
  })) };
}
function freeze(draft: StockReviewDraft): StockReviewDraft {
  return { ...draft, pendingApproval: undefined, selection: undefined, rows: draft.rows!.map((row, index): StockReviewRow => {
    const group = draft.selection!.groups.find(item => item.row_index === index); if (!group) return row;
    const operation: ReviewedStockOperation = { approval_id: uid(11), selection_id: uid(10), revision: 1,
      row_index: index, operation_id: group.operation_id, receipt_id: group.receipt_id, review_digest: 'a'.repeat(64), expires_at: '2099-01-01T00:00:00Z',
      row: { row_index: index, mode: row.mode, product_id: row.productId || null, warehouse_id: row.warehouseId, quantity: row.quantity,
        unit_cost: row.unitCost, zero_confirmed: row.zeroConfirmed, name: row.newName, sku: row.newSku, stock_unit: row.stockUnit, selling_price: row.sellingPrice || null }, status: 'approved', result: null };
    return { ...row, state: 'confirmation_pending', operation, attempt: { receipt_id: group.receipt_id, organization_id: 'org',
      job: 'job', row_index: index, mode: row.mode, product_id: row.productId, warehouse_id: row.warehouseId,
      quantity: Number(row.quantity), unit_cost: Number(row.unitCost), name: row.newName, sku: row.newSku,
      stock_unit: row.stockUnit, selling_price: Number(row.sellingPrice || 0), confirm: true, approval_id: uid(11), operation_id: group.operation_id } };
  }) };
}
const mounted = new Set<{ host: HTMLDivElement; root: Root }>();
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  mock.user = { id: 'owner', role: 'business_owner', organization_id: 'org', status: 'active' }; mock.catalogFailed = false; mock.saved = makeDraft();
  mock.emptyProducts = false;
  mock.extraProducts = [];
  mock.queuedLocation = false;
  mock.warehouses = [{ id: 'warehouse', organization_id: 'org', name: 'Main', is_main: true }];
  mock.stageLocation.mockReset().mockImplementation(async (_scope: StockReviewScope, draft: StockReviewDraft, firstLocation: StockReviewDraft['firstLocation']) =>
    mock.saved = clone({ ...draft, revision: draft.revision + 1, firstLocation }));
  mock.resolveLocation.mockReset().mockImplementation(async (_scope: StockReviewScope, draft: StockReviewDraft, warehouseId?: string) =>
    mock.saved = clone({ ...draft, revision: draft.revision + 1, firstLocation: undefined,
      rows: draft.rows?.map(row => row.state === 'draft' && !row.warehouseId && warehouseId ? { ...row, warehouseId } : row) ?? null }));
  mock.saveWarehouse.mockReset().mockImplementation(async ({ id, organizationId, data }) => {
    mock.warehouses.push({ id, organization_id: organizationId, name: data.name, is_main: data.is_main });
    return 'confirmed';
  });
  mock.load.mockReset().mockImplementation(async () => clone(mock.saved));
  mock.initialize.mockReset().mockImplementation(async (_scope: StockReviewScope, draft: StockReviewDraft, rows: StockReviewRow[]) => mock.saved = { ...draft, rows });
  mock.save.mockReset().mockImplementation(async (_scope: StockReviewScope, draft: StockReviewDraft, rows: StockReviewRow[]) => mock.saved = clone({ ...draft, rows, revision: draft.revision + 1, dirty: true, selection: undefined }));
  mock.serverSave.mockReset().mockImplementation(async (_scope: StockReviewScope, draft: StockReviewDraft) => mock.saved = clone({ ...draft, serverRevision: 1, dirty: false }));
  mock.preview.mockReset().mockImplementation(async (_scope: StockReviewScope, draft: StockReviewDraft, indices: number[]) => mock.saved = clone({ ...draft, serverRevision: 1, dirty: false, selection: selection(draft, indices) }));
  mock.approve.mockReset().mockImplementation(async (_scope: StockReviewScope, draft: StockReviewDraft) => mock.saved = clone(freeze(draft)));
  mock.execute.mockReset().mockImplementation(async (_scope: StockReviewScope, attempt: StockReviewAttempt): Promise<StockExecution> => {
    if (!attempt.operation_id || !attempt.receipt_id) throw new Error('This fixture requires a reviewed operation and receipt');
    return { status: 'completed', row_index: attempt.row_index, operation_id: attempt.operation_id,
      receipt_id: attempt.receipt_id, product_id: uid(40 + attempt.row_index), average_cost: '118.18' };
  });
  mock.record.mockReset().mockImplementation(async (_scope: StockReviewScope, draft: StockReviewDraft, result: StockExecution) => mock.saved = clone({ ...draft, rows: draft.rows!.map((row, index): StockReviewRow => index !== result.row_index ? row : result.status === 'completed'
    ? { ...row, state: 'saved', savedProductId: result.product_id, error: undefined } : { ...row, state: 'draft', attempt: undefined, operation: undefined, error: result.message, changes: result.changes }) }));
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
});
afterEach(async () => { for (const view of mounted) { await act(() => view.root.unmount()); view.host.remove(); } mounted.clear(); vi.restoreAllMocks(); });
async function mount() {
  const host = document.createElement('div'); document.body.append(host); const root = createRoot(host), view = { host, root }; mounted.add(view);
  await act(async () => { root.render(<StockReceivingReview job="job" rows={sourceRows} />); });
  return { ...view, unmount: async () => { await act(() => root.unmount()); host.remove(); mounted.delete(view); } };
}
function button(host: HTMLElement, label: string) { const found = Array.from(host.querySelectorAll('button')).find(item => item.textContent === label); if (!found) throw new Error(`Missing button: ${label}`); return found; }
function checkbox(host: HTMLElement, text: string) { const found = Array.from(host.querySelectorAll<HTMLInputElement>('input[type=checkbox]')).find(item => item.parentElement?.textContent?.includes(text)); if (!found) throw new Error(`Missing checkbox: ${text}`); return found; }
const includes = (host: HTMLElement) => Array.from(host.querySelectorAll<HTMLInputElement>('input[type=checkbox]')).filter(item => item.parentElement?.textContent?.includes('Include this row'));
async function review(host: HTMLElement) { for (const item of includes(host)) await act(() => item.click()); await act(() => checkbox(host, 'I checked').click()); await act(async () => { button(host, 'Review exact stock changes').click(); }); }
async function apply(host: HTMLElement, count = 1) { await act(async () => { button(host, `Approve and apply ${count} stock receipt${count === 1 ? '' : 's'}`).click(); }); }
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
async function changeInput(input: HTMLInputElement, value: string) { await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })); input.dispatchEvent(new Event('change', { bubbles: true })); }); }

function emptyShop() {
  mock.emptyProducts = true;
  mock.warehouses = [];
  mock.saved = { ...makeDraft(), rows: null, sourceRows: [
    { name: 'Rice', stock_unit: 'bag', opening_stock: '4', cost_price: '150' },
    { name: 'Beans', stock_unit: 'bag', opening_stock: '3', cost_price: '80' },
  ] };
}

async function submitFirstLocation(host: HTMLElement) {
  await act(() => button(host, 'Create first stock location').click());
  const form = host.querySelector('form')!;
  await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
}

it('sets up an empty shop and receives only the ready new product after approval', async () => {
  emptyShop();
  const { host } = await mount();
  expect(host.textContent).toContain('Where should this stock go?');
  expect(host.textContent).toContain('Enter your selling price per unit.');
  expect(mock.saved?.rows?.[0]).toMatchObject({ mode: 'new', newSku: 'AUTO-job-0', sellingPrice: '', unitCost: '150' });
  const salePrice = Array.from(host.querySelectorAll<HTMLInputElement>('input')).find(input => input.labels?.[0]?.textContent === 'Selling price per unit')!;
  await changeInput(salePrice, '225');
  await submitFirstLocation(host);
  const location = mock.warehouses[0].id;
  expect(mock.saved?.rows?.map(row => row.warehouseId)).toEqual([location, location]);
  expect(mock.saved?.rows?.[0].sellingPrice).toBe('225');
  expect(includes(host).map(input => input.disabled)).toEqual([false, true]);
  expect(mock.execute).not.toHaveBeenCalled();
  await review(host); await apply(host);
  expect(mock.execute).toHaveBeenCalledOnce();
  expect(mock.execute.mock.calls[0][1]).toMatchObject({ mode: 'new', row_index: 0, warehouse_id: location, sku: 'AUTO-job-0', selling_price: 225 });
  expect(mock.saved?.rows?.[1].state).toBe('draft');
});

it('remembers a pending offline location and verifies it before assigning draft items', async () => {
  emptyShop();
  const first = await mount();
  await act(() => button(first.host, 'Create first stock location').click());
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  await act(() => window.dispatchEvent(new Event('offline')));
  mock.saveWarehouse.mockResolvedValueOnce('pending');
  await act(async () => { first.host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  expect(first.host.textContent).toContain('Waiting to sync');
  const staged = mock.saved?.firstLocation;
  expect(staged?.name).toBe('Main Shop');
  expect(mock.saved?.rows?.every(row => !row.warehouseId)).toBe(true);
  await first.unmount();
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
  mock.queuedLocation = true;
  const { host } = await mount();
  await act(async () => { button(host, 'Check location').click(); });
  expect(mock.saveWarehouse).toHaveBeenCalledOnce();
  expect(host.textContent).toContain('Waiting to sync');
  mock.warehouses.push({ id: staged!.id, name: staged!.name, is_main: true, organization_id: 'org' });
  await act(async () => { button(host, 'Check location').click(); });
  expect(mock.saved?.rows?.map(row => row.warehouseId)).toEqual([staged!.id, staged!.id]);
  expect(mock.saved?.firstLocation).toBeUndefined();
  expect(mock.approve).not.toHaveBeenCalled();
});

it('distinguishes a warehouse lookup failure from a shop with zero locations', async () => {
  emptyShop();
  mock.catalogFailed = true;
  const { host } = await mount();
  expect(host.textContent).toContain('Reconnect and reload the review');
  expect(host.textContent).not.toContain('Create first stock location');
  expect(mock.saveWarehouse).not.toHaveBeenCalled();
});

it('reopens the editable location form after a definite first-insert rejection', async () => {
  emptyShop();
  mock.saveWarehouse.mockRejectedValueOnce(new mock.WarehouseCreateRejected('The location name was rejected.'));
  const { host } = await mount();
  await submitFirstLocation(host);
  expect(host.textContent).toContain('The location name was rejected.');
  expect(host.querySelector('form')).toBeTruthy();
  expect(mock.saved?.firstLocation).toBeUndefined();
  expect(mock.execute).not.toHaveBeenCalled();
});

it('keeps Gemini source evidence and requires re-entry for a different receiving unit', async () => {
  mock.saved = {
    ...makeDraft(), rows: null,
    source: { kind: 'image', text: null, hash: 'source-reference', byte_length: 100, evidence_available: false },
    sourceRows: [{ name: 'Rice', sku: 'RICE', opening_stock: '4', cost_price: '150',
      stock_unit: 'carton', source_unit: 'cartons', source_reference: 'Line 01' }],
  };
  const { host } = await mount();
  expect(mock.saved?.rows?.[0]).toMatchObject({ productId: 'product', quantity: '', unitCost: '' });
  expect(host.textContent).toContain('Unit as printed');
  expect(host.textContent).toContain('Line 01');
  expect(host.textContent).toContain('Check the pack size');
  expect(includes(host)[0].disabled).toBe(true);
  expect(mock.execute).not.toHaveBeenCalled();
});

it('requires physical delivery confirmation and renders authoritative effects before approval', async () => {
  const { host } = await mount(); await act(() => includes(host)[0].click());
  expect(button(host, 'Review exact stock changes').disabled).toBe(true); expect(mock.preview).not.toHaveBeenCalled();
  await act(() => checkbox(host, 'I checked').click()); await act(async () => { button(host, 'Review exact stock changes').click(); });
  expect(mock.preview).toHaveBeenCalledWith({ ownerId: 'owner', organizationId: 'org' }, expect.anything(), [0], '', false);
  expect(host.textContent).toContain('Stock at this warehouse'); expect(host.textContent).toContain('7 → 11');
  expect(host.textContent).toContain('₦100.00 → ₦118.18');
  expect(host.textContent).toContain('Server Main'); expect(mock.approve).not.toHaveBeenCalled(); expect(mock.execute).not.toHaveBeenCalled();
});
it('approves the exact selection, persists frozen attempts, then executes only its rows', async () => {
  mock.execute.mockImplementation(async (_scope: StockReviewScope, attempt: StockReviewAttempt) => {
    expect(mock.saved?.rows?.[0]).toMatchObject({ state: 'confirmation_pending', attempt });
    return { status: 'completed', row_index: 0, operation_id: uid(20), receipt_id: uid(30), product_id: uid(40), average_cost: '118.18' };
  });
  const { host } = await mount(); await review(host); await apply(host);
  expect(mock.approve).toHaveBeenCalledOnce(); expect(mock.execute).toHaveBeenCalledOnce(); expect(host.textContent).toContain('Stock saved');
});
it('sends no receipt if saving the frozen approval fails', async () => {
  const { host } = await mount(); await review(host); mock.approve.mockRejectedValueOnce(new Error('Device storage full')); await apply(host);
  expect(mock.execute).not.toHaveBeenCalled(); expect(host.textContent).toContain('Device storage full');
});
it('keeps deliberate offline Apply as review only, without creating an approval or attempt', async () => {
  const { host } = await mount(); await review(host); vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false); await apply(host);
  expect(mock.approve).not.toHaveBeenCalled(); expect(mock.execute).not.toHaveBeenCalled(); expect(mock.saved?.rows?.[0].attempt).toBeUndefined();
  expect(host.textContent).toContain('No new stock has been submitted');
});
it('retains an approved attempt when connectivity drops before execution', async () => {
  const { host } = await mount();
  await review(host);
  mock.approve.mockImplementationOnce(async (_scope: StockReviewScope, draft: StockReviewDraft) => {
    const approved = clone(freeze(draft));
    mock.saved = approved;
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    window.dispatchEvent(new Event('offline'));
    return approved;
  });
  await apply(host);
  expect(mock.execute).not.toHaveBeenCalled();
  expect(mock.saved?.rows?.[0]).toMatchObject({ state: 'confirmation_pending', attempt: { operation_id: uid(20) } });
  expect(button(host, 'Check receipt status').disabled).toBe(true);
});
it('opens the saved review offline and persists corrections locally without sending them', async () => {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  const { host } = await mount();
  const quantity = Array.from(host.querySelectorAll<HTMLInputElement>('input[type=number]'))
    .find(input => input.closest('label')?.textContent?.includes('Quantity physically received'))!;
  expect(quantity.disabled).toBe(false);
  await changeInput(quantity, '3');
  expect(mock.saved?.rows?.[0].quantity).toBe('3');
  expect(mock.serverSave).not.toHaveBeenCalled();
  expect(button(host, 'Review exact stock changes').disabled).toBe(true);
  expect(host.textContent).toContain('Corrections saved on this device');
});
it('locks other row controls while a receipt is outstanding and preserves the original selection', async () => {
  mock.saved!.sourceRows.push({ name: 'Beans' }); mock.saved!.rows!.push(baseRow(1));
  const first = deferred<StockExecution>(); mock.execute.mockImplementationOnce(() => first.promise);
  const { host } = await mount(); await review(host);
  await act(() => button(host, 'Approve and apply 2 stock receipts').click());
  expect(Array.from(host.querySelectorAll('input,select')).every(item => (item as HTMLInputElement).disabled)).toBe(true);
  expect(mock.execute).toHaveBeenCalledTimes(1);
  await act(async () => { first.resolve({ status: 'completed', row_index: 0, operation_id: uid(20), receipt_id: uid(30), product_id: uid(40), average_cost: 118.18 }); });
  expect(mock.execute).toHaveBeenCalledTimes(2); expect(mock.saved!.rows!.every(row => row.state === 'saved')).toBe(true);
});
it('reopens corrected rows and source evidence without restoring selection or automatically applying', async () => {
  mock.saved!.rows![0].quantity = '9'; mock.saved!.dirty = false; mock.saved!.serverRevision = 2;
  const { host } = await mount(); expect(host.textContent).toContain('Review saved to your account'); expect(host.textContent).toContain('Rice,4,150');
  expect(Array.from(host.querySelectorAll<HTMLInputElement>('input[type=number]')).some(item => item.value === '9')).toBe(true);
  expect(includes(host)[0].checked).toBe(false); expect(mock.approve).not.toHaveBeenCalled(); expect(mock.execute).not.toHaveBeenCalled();
});
it('preserves an unknown receipt on reload; explicit retry checks first and uses its original operation', async () => {
  mock.saved = freeze({ ...mock.saved!, selection: selection(mock.saved!, [0]) }); const original = clone(mock.saved.rows![0].attempt!);
  const view = await mount(); expect(mock.execute).not.toHaveBeenCalled(); expect(view.host.textContent).toContain('Receipt confirmation pending');
  const previousLoads = mock.load.mock.calls.length; await act(async () => { button(view.host, 'Retry same receipt').click(); });
  expect(mock.load.mock.calls.length).toBe(previousLoads + 1); expect(mock.execute).toHaveBeenCalledWith({ ownerId: 'owner', organizationId: 'org' }, original);
  expect(view.host.textContent).toContain('Stock saved');
});
it('checks status without dispatch and does not retry after a failed status lookup', async () => {
  mock.saved = freeze({ ...mock.saved!, selection: selection(mock.saved!, [0]) }); const { host } = await mount();
  mock.load.mockResolvedValueOnce({ ...mock.saved, syncError: 'Unable to confirm receipt status' });
  await act(async () => { button(host, 'Retry same receipt').click(); }); expect(mock.execute).not.toHaveBeenCalled();
  expect(host.textContent).toContain('Unable to confirm receipt status');
});
it('shows lost approval separately and checks operations without another approval or dispatch', async () => {
  const { host } = await mount(); await review(host);
  mock.approve.mockImplementationOnce(async (_scope: StockReviewScope, draft: StockReviewDraft) => { mock.saved = { ...draft, pendingApproval: draft.selection }; throw new Error('Approval response lost'); });
  await apply(host); expect(host.textContent).toContain('Approval confirmation pending'); expect(mock.execute).not.toHaveBeenCalled();
  await act(async () => { button(host, 'Check approval status').click(); }); expect(mock.approve).toHaveBeenCalledOnce(); expect(mock.execute).not.toHaveBeenCalled();
});
it('allows a known no-effect row to be corrected while preserving earlier confirmed success', async () => {
  mock.saved!.sourceRows.push({ name: 'Beans' }); mock.saved!.rows!.push(baseRow(1));
  mock.execute.mockImplementation(async (_scope: StockReviewScope, attempt: StockReviewAttempt) => attempt.row_index === 0
    ? { status: 'completed', row_index: 0, operation_id: uid(20), receipt_id: uid(30), product_id: uid(40), average_cost: '118.18' }
    : { status: 'no_effect', row_index: 1, operation_id: uid(21), receipt_id: uid(31), code: 'STALE_FACTS', message: 'Stock changed; review again.', changes: [{ field: 'stock', reviewed: 7, current: 8 }] });
  const { host } = await mount(); await review(host); await apply(host, 2);
  expect(mock.saved!.rows![0].state).toBe('saved'); expect(mock.saved!.rows![1].state).toBe('draft');
  expect(host.textContent).toContain('Reviewed 7 → Current 8'); expect(includes(host)).toHaveLength(0);
  await act(() => button(host, 'Review remaining items').click());
  expect(includes(host)).toHaveLength(1);
});

it('uses separate review, approval and receipt screens with a four-step indicator', async () => {
  const { host } = await mount();
  expect(host.querySelector('h1')?.textContent).toBe('Check the stock');
  expect(host.querySelectorAll('ol > li')).toHaveLength(4);
  expect(host.querySelector('[aria-current="step"]')?.textContent).toContain('Check items');
  await act(() => button(host, 'Select ready').click());
  expect(includes(host)[0].checked).toBe(true);
  expect(mock.approve).not.toHaveBeenCalled();
  await act(() => checkbox(host, 'I checked').click());
  await act(async () => { button(host, 'Review exact stock changes').click(); });
  expect(host.querySelector('h1')?.textContent).toBe('Approve changes');
  expect(host.querySelector('[aria-current="step"]')?.textContent).toContain('Approve');
  expect(includes(host)).toHaveLength(0);
  expect(host.textContent).toContain('₦600.00');
  await act(() => button(host, 'Back to check items').click());
  expect(includes(host)[0].checked).toBe(true);
  await act(async () => { button(host, 'Review exact stock changes').click(); });
  await apply(host);
  expect(host.querySelector('h1')?.textContent).toBe('Receipt summary');
  expect(host.querySelector('[aria-current="step"]')?.textContent).toContain('Result');
  expect(host.textContent).toContain('Stock receipt completed');
});

it('opens a 128-row intake on exceptions and preserves exact selection across bounded pages', async () => {
  mock.saved!.rows = Array.from({ length: 128 }, (_, index): StockReviewRow => ({ ...baseRow(index), source: `Item ${index}`,
    mode: 'new', productId: '', newName: `Item ${index}`, newSku: `BULK-${index}`, sellingPrice: '200', quantity: index === 127 ? '' : '4' }));
  mock.saved!.sourceRows = mock.saved!.rows.map(row => ({ name: row.newName }));
  const { host } = await mount();
  expect(host.querySelectorAll('article')).toHaveLength(1);
  expect(host.textContent).toContain('Item 127');
  await act(() => button(host, 'All items 128').click());
  expect(host.querySelectorAll('article')).toHaveLength(20);
  expect(host.querySelectorAll('article select')).toHaveLength(0);
  await act(() => button(host, 'Edit item').click());
  expect(host.querySelectorAll('article select')).toHaveLength(3);
  await act(() => includes(host)[0].click());
  await act(() => button(host, 'Next page').click());
  expect(host.querySelectorAll('article select')).toHaveLength(0);
  await act(() => includes(host)[0].click());
  await act(() => checkbox(host, 'I checked').click());
  await act(async () => { button(host, 'Review exact stock changes').click(); });
  expect(mock.preview.mock.calls[0][2]).toEqual([0, 20]);
  expect(mock.approve).not.toHaveBeenCalled();
});

it('journals a qualified duplicate as a source-linked merge without selecting its donor', async () => {
  mock.saved!.rows!.push({ ...baseRow(0), receiptId: 'job:1', quantity: '3' });
  mock.saved!.sourceRows.push({ ...sourceRows[0], opening_stock: '3', source_reference: 'CSV row 3' });
  const { host } = await mount();
  expect(includes(host).every(input => input.disabled)).toBe(true);
  await act(() => button(host, 'Compare repeated rows').click());
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog.textContent).toContain('CSV row 3');
  await act(async () => { button(dialog, 'Combine confirmed quantities').click(); });
  expect(mock.saved!.rows?.[0].quantity).toBe('7');
  expect(mock.saved!.rows?.[1]).toMatchObject({ quantity: '3', productId: '', resolution: { kind: 'combined_duplicate', target_row_index: 0 } });
  expect(includes(host)).toHaveLength(1);
  expect(includes(host)[0].disabled).toBe(false);
  expect(mock.execute).not.toHaveBeenCalled();
});

it('lets a duplicate choice queue behind an earlier account save without receiving stock', async () => {
  mock.saved!.rows = [baseRow(0), { ...baseRow(0), receiptId: 'job:1' }, { ...baseRow(1), receiptId: 'job:2' }];
  mock.saved!.sourceRows = [sourceRows[0], sourceRows[0], { name: 'Beans', sku: 'BEANS' }];
  const { host } = await mount();
  const earlierSave = deferred<StockReviewDraft>();
  mock.serverSave.mockImplementationOnce(() => earlierSave.promise);
  const quantity = Array.from(host.querySelectorAll<HTMLInputElement>('input[type=number]')).filter(input => input.closest('label')?.textContent?.includes('Quantity physically received')).at(-1)!;
  await act(() => quantity.focus());
  await changeInput(quantity, '6');
  await act(() => quantity.blur());
  expect(mock.serverSave).toHaveBeenCalledOnce();
  await act(() => button(host, 'Compare repeated rows').click());
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(button(dialog, 'Keep this row and set aside the other').disabled).toBe(false);
  expect(button(dialog, 'Combine confirmed quantities').disabled).toBe(false);
  await act(() => button(dialog, 'Keep this row and set aside the other').click());
  expect(button(dialog, 'Combine confirmed quantities').disabled).toBe(true);
  expect(mock.serverSave).toHaveBeenCalledOnce();
  await act(async () => { earlierSave.resolve({ ...mock.saved!, serverRevision: 1, dirty: false }); });
  expect(mock.saved!.rows?.[2].quantity).toBe('6');
  expect(mock.saved!.rows?.[0].quantity).toBe('4');
  expect(mock.saved!.rows?.[1].resolution?.kind).toBe('excluded_duplicate');
  expect(mock.serverSave).toHaveBeenCalledTimes(2);
  expect(mock.approve).not.toHaveBeenCalled();
  expect(mock.execute).not.toHaveBeenCalled();
});

it('leaves both repeated rows unchanged if either row changes before a queued choice runs', async () => {
  mock.saved!.rows = [baseRow(0), { ...baseRow(0), receiptId: 'job:1' }, { ...baseRow(1), receiptId: 'job:2' }];
  mock.saved!.sourceRows = [sourceRows[0], sourceRows[0], { name: 'Beans', sku: 'BEANS' }];
  const { host } = await mount();
  const earlierSave = deferred<StockReviewDraft>();
  mock.serverSave.mockImplementationOnce(() => earlierSave.promise);
  const quantity = Array.from(host.querySelectorAll<HTMLInputElement>('input[type=number]')).filter(input => input.closest('label')?.textContent?.includes('Quantity physically received')).at(-1)!;
  await act(() => quantity.focus());
  await changeInput(quantity, '6');
  await act(() => quantity.blur());
  await act(() => button(host, 'Compare repeated rows').click());
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  await act(() => button(dialog, 'Combine confirmed quantities').click());
  const latest = clone(mock.saved!);
  latest.rows![1].quantity = '2';
  await act(async () => { earlierSave.resolve({ ...latest, serverRevision: 2, dirty: false }); });
  expect(dialog.textContent).toContain('These rows changed while saving');
  expect(button(dialog, 'Combine confirmed quantities').disabled).toBe(false);
  expect(mock.save).toHaveBeenCalledOnce();
  expect(mock.serverSave).toHaveBeenCalledOnce();
  expect(mock.approve).not.toHaveBeenCalled();
  expect(mock.execute).not.toHaveBeenCalled();
});

it('shows a safe recovery action inside a locked duplicate comparison', async () => {
  mock.saved!.rows!.push({ ...baseRow(0), receiptId: 'job:1' });
  mock.saved!.sourceRows.push(sourceRows[0]);
  mock.saved!.conflict = true;
  const { host } = await mount();
  await act(() => button(host, 'Compare repeated rows').click());
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(button(dialog, 'Combine confirmed quantities').disabled).toBe(true);
  expect(dialog.textContent).toContain('Your device edits are kept');
  await act(async () => { button(dialog, 'Check latest saved review').click(); });
  expect(mock.load).toHaveBeenLastCalledWith({ ownerId: 'owner', organizationId: 'org' }, { discardLocalEdits: false });
  expect(mock.execute).not.toHaveBeenCalled();
});

it('keeps one differently priced line without losing or receiving the deferred source line', async () => {
  mock.saved!.rows = [{ ...baseRow(0), quantity: '2', unitCost: '120.00' }, { ...baseRow(0), receiptId: 'job:1', quantity: '3', unitCost: '150.00' }];
  mock.saved!.sourceRows = [{ ...sourceRows[0], source_reference: 'CSV line 8' }, { ...sourceRows[0], source_reference: 'CSV line 9' }];
  const { host } = await mount();
  expect(includes(host).every(input => input.disabled)).toBe(true);
  await act(() => button(host, 'Compare repeated rows').click());
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog.textContent).not.toContain('Combine confirmed quantities');
  await act(async () => { button(dialog, 'Keep CSV line 8, set aside CSV line 9').click(); });
  expect(mock.saved!.rows?.[0]).toMatchObject({ quantity: '2', unitCost: '120.00', productId: 'product' });
  expect(mock.saved!.rows?.[1]).toMatchObject({ quantity: '3', unitCost: '150.00', productId: '', resolution: { kind: 'deferred_duplicate', target_row_index: 0 } });
  expect(host.textContent).toContain('Set aside for manual receiving');
  expect(includes(host)).toHaveLength(1);
  expect(includes(host)[0].disabled).toBe(false);
  await review(host);
  expect(mock.preview.mock.calls.at(-1)?.[2]).toEqual([0]);
  expect(mock.approve).not.toHaveBeenCalled();
  expect(mock.execute).not.toHaveBeenCalled();
});
it('keeps conflicting device edits visible and requires explicit discard before account reload', async () => {
  mock.saved!.conflict = true; mock.saved!.rows![0].quantity = '9'; const { host } = await mount();
  expect(host.textContent).toContain('Your unsaved device corrections are preserved'); expect(includes(host)[0].disabled).toBe(true);
  mock.load.mockResolvedValueOnce({ ...mock.saved!, conflict: false, dirty: false, rows: [{ ...baseRow(), quantity: '6' }] });
  await act(async () => { button(host, 'Reload account review and discard these device edits').click(); });
  expect(mock.load).toHaveBeenLastCalledWith({ ownerId: 'owner', organizationId: 'org' }, { discardLocalEdits: true });
  expect(includes(host)[0].disabled).toBe(false);
});
it('requires catalog resolution for new approvals but retains pending receipt recovery without catalog', async () => {
  mock.catalogFailed = true; const first = await mount(); expect(includes(first.host)[0].disabled).toBe(true); await first.unmount();
  mock.saved = freeze({ ...mock.saved!, selection: selection(mock.saved!, [0]) });
  const second = await mount(); expect(button(second.host, 'Check receipt status').disabled).toBe(false); expect(second.host.textContent).toContain(uid(30));
});
it('preserves new-product creation and selling price in the reviewed group and frozen operation', async () => {
  mock.saved!.rows![0] = { ...baseRow(), mode: 'new', productId: '', newName: 'New Rice', newSku: 'NEW', sellingPrice: '200.00' };
  const { host } = await mount(); await review(host); expect(host.textContent).toContain('Create product and receive stock together');
  expect(host.textContent).toContain('Selling price per unit: ₦200.00'); await apply(host);
  expect(mock.execute.mock.calls[0][1]).toMatchObject({ mode: 'new', name: 'New Rice', sku: 'NEW', selling_price: 200 });
});
it('treats 0.00 as explicit zero requiring confirmation and leaves unknown cost blank', async () => {
  mock.saved!.rows![0].unitCost = '0.00'; const first = await mount(); expect(includes(first.host)[0].disabled).toBe(true);
  await act(async () => { checkbox(first.host, 'really has zero').click(); }); expect(includes(first.host)[0].disabled).toBe(false); await first.unmount();
  mock.saved!.rows![0].unitCost = ''; mock.saved!.rows![0].zeroConfirmed = false; const second = await mount(); expect(includes(second.host)[0].disabled).toBe(true);
});
it('stops later receipts after Owner or organisation changes during execution', async () => {
  mock.saved!.sourceRows.push({ name: 'Beans' }); mock.saved!.rows!.push(baseRow(1)); const first = deferred<StockExecution>(); mock.execute.mockImplementationOnce(() => first.promise);
  const { host } = await mount(); await review(host); await act(() => button(host, 'Approve and apply 2 stock receipts').click());
  mock.user = { ...mock.user, id: 'other', organization_id: 'other-org' };
  await act(async () => { first.resolve({ status: 'completed', row_index: 0, operation_id: uid(20), receipt_id: uid(30), product_id: uid(40), average_cost: 118.18 }); });
  expect(mock.execute).toHaveBeenCalledTimes(1); expect(mock.record).not.toHaveBeenCalled();
});
it('shows device-only edits when the online correction cannot be saved to the account', async () => {
  mock.serverSave.mockRejectedValueOnce(new Error('Account save unavailable')); const { host } = await mount();
  const quantity = Array.from(host.querySelectorAll<HTMLInputElement>('input[type=number]')).find(item => item.closest('label')?.textContent?.includes('Quantity physically received'))!;
  await act(() => quantity.focus()); await changeInput(quantity, '8'); await act(async () => { quantity.blur(); });
  expect(mock.saved?.rows?.[0].quantity).toBe('8'); expect(host.textContent).toContain('Corrections saved on this device');
  expect(mock.execute).not.toHaveBeenCalled();
});

it.each([false, true])('checks the server once after a rejected save and preserves the edited draft when conflict is %s', async conflict => {
  const { host } = await mount();
  const quantity = Array.from(host.querySelectorAll<HTMLInputElement>('input[type=number]')).find(item => item.closest('label')?.textContent?.includes('Quantity physically received'))!;
  mock.serverSave.mockRejectedValueOnce(new StockReviewRequestError('Reload the saved review', 'REVISION_CONFLICT'));
  mock.load.mockImplementationOnce(async () => clone({ ...mock.saved!, dirty: conflict, conflict, serverRevision: conflict ? 1 : 2 }));
  await act(() => quantity.focus());
  await changeInput(quantity, '8');
  await act(async () => { quantity.blur(); });
  expect(quantity.value).toBe('8');
  expect(mock.load).toHaveBeenCalledTimes(2);
  expect(mock.serverSave).toHaveBeenCalledOnce();
  expect(includes(host)[0].disabled).toBe(conflict);
  expect(host.textContent).toContain(conflict ? 'Your unsaved device corrections are preserved' : 'Review saved to your account');
  expect(mock.approve).not.toHaveBeenCalled();
});
it('saves each typed correction on the device without a server round-trip until field blur', async () => {
  const { host } = await mount();
  const quantity = Array.from(host.querySelectorAll<HTMLInputElement>('input[type=number]')).find(item => item.closest('label')?.textContent?.includes('Quantity physically received'))!;
  await act(() => quantity.focus()); await changeInput(quantity, '8'); await changeInput(quantity, '82');
  expect(mock.saved?.rows?.[0].quantity).toBe('82'); expect(mock.serverSave).not.toHaveBeenCalled(); expect(quantity.disabled).toBe(false);
  await act(async () => { quantity.blur(); });
  expect(mock.serverSave).toHaveBeenCalledOnce(); expect(mock.serverSave.mock.calls[0][1].rows[0].quantity).toBe('82');
  expect(host.textContent).toContain('Review saved to your account');
});
it('preserves burst typing and another field while the first device save is pending, then flushes the latest values', async () => {
  const firstSave = deferred<StockReviewDraft>();
  const firstCall: { draft?: StockReviewDraft; rows?: StockReviewRow[] } = {};
  mock.save.mockImplementationOnce(async (_scope: StockReviewScope, draft: StockReviewDraft, rows: StockReviewRow[]) => {
    firstCall.draft = draft; firstCall.rows = rows;
    const saved = await firstSave.promise;
    mock.saved = clone(saved); return saved;
  });
  const { host } = await mount();
  const inputs = Array.from(host.querySelectorAll<HTMLInputElement>('input[type=number]'));
  const quantity = inputs.find(item => item.closest('label')?.textContent?.includes('Quantity physically received'))!;
  const cost = inputs.find(item => item.closest('label')?.textContent?.includes('Buying cost per unit'))!;
  await act(() => quantity.focus());
  await changeInput(quantity, '8'); await changeInput(quantity, '82'); await changeInput(cost, '160.50');
  expect(quantity.value).toBe('82'); expect(cost.value).toBe('160.50');
  expect(quantity.disabled).toBe(false); expect(cost.disabled).toBe(false);
  expect(host.textContent).toContain('Saving your corrections');
  expect(mock.saved?.rows?.[0].quantity).toBe('4');
  await act(() => includes(host)[0].click()); await act(() => checkbox(host, 'I checked').click());
  expect(button(host, 'Review exact stock changes').disabled).toBe(true);
  expect(mock.save).toHaveBeenCalledOnce();
  await act(() => quantity.blur());
  expect(mock.serverSave).not.toHaveBeenCalled(); expect(mock.preview).not.toHaveBeenCalled();
  const original = firstCall.draft, rows = firstCall.rows;
  if (!original || !rows) throw new Error('The first device save did not start');
  await act(async () => { firstSave.resolve(clone({ ...original, rows, revision: original.revision + 1, dirty: true })); });
  expect(mock.save).toHaveBeenCalledTimes(2);
  expect(mock.save.mock.calls[1][1].revision).toBe(original.revision + 1);
  expect(mock.saved?.rows?.[0]).toMatchObject({ quantity: '82', unitCost: '160.50' });
  expect(mock.serverSave).toHaveBeenCalledOnce();
  expect(mock.serverSave.mock.calls[0][1].rows[0]).toMatchObject({ quantity: '82', unitCost: '160.50' });
  expect(includes(host)[0].disabled).toBe(false);
  expect(button(host, 'Review exact stock changes').disabled).toBe(false);
  expect(mock.approve).not.toHaveBeenCalled(); expect(mock.execute).not.toHaveBeenCalled();
});
it('keeps failed device corrections visible and retries them explicitly before allowing review', async () => {
  mock.save.mockRejectedValueOnce(new Error('Device storage is full'));
  const { host } = await mount();
  const quantity = Array.from(host.querySelectorAll<HTMLInputElement>('input[type=number]')).find(item => item.closest('label')?.textContent?.includes('Quantity physically received'))!;
  await changeInput(quantity, '82');
  expect(quantity.value).toBe('82'); expect(mock.saved?.rows?.[0].quantity).toBe('4');
  expect(host.textContent).toContain('Some corrections are only on this screen');
  expect(includes(host)[0].disabled).toBe(true); expect(button(host, 'Reload saved review').disabled).toBe(true);
  await act(async () => { button(host, 'Retry saving corrections').click(); });
  expect(mock.saved?.rows?.[0].quantity).toBe('82'); expect(includes(host)[0].disabled).toBe(false);
  expect(host.textContent).toContain('Corrections saved on this device');
  expect(mock.preview).not.toHaveBeenCalled(); expect(mock.approve).not.toHaveBeenCalled(); expect(mock.execute).not.toHaveBeenCalled();
});
it('does not offer a raw legacy retry and is honest when the original source file is unavailable', async () => {
  mock.saved!.source = { kind: 'image', text: null, hash: 'photo-hash', byte_length: 200, evidence_available: false };
  mock.saved = freeze({ ...mock.saved!, selection: selection(mock.saved!, [0]) });
  delete mock.saved.rows![0].attempt!.approval_id; delete mock.saved.rows![0].attempt!.operation_id; delete mock.saved.rows![0].operation;
  const { host } = await mount(); expect(host.textContent).toContain('original file or text is unavailable');
  expect(host.textContent).toContain('older receipt can only be checked'); expect(Array.from(host.querySelectorAll('button')).some(item => item.textContent === 'Retry same receipt')).toBe(false);
});
it('uses ArrowLeft instead of X on the Back to overview button', async () => {
  const host = document.createElement('div'); document.body.append(host); const root = createRoot(host);
  mounted.add({ host, root });
  const onBack = vi.fn();
  await act(async () => { root.render(<StockReceivingReview job="job" rows={sourceRows} onBackToOverview={onBack} />); });
  const backButton = button(host, 'Back to overview');
  const svg = backButton.querySelector('svg')!;
  expect(svg.getAttribute('class')).toContain('lucide-arrow-left');
  expect(svg.getAttribute('class')).not.toContain('lucide-x');
  await act(async () => { backButton.click(); });
  expect(onBack).toHaveBeenCalledOnce();
});

it('keeps fuzzy catalog matches safe in new mode and lets the Owner 1-tap match existing', async () => {
  mock.extraProducts = [
    { id: 'stallion', organization_id: 'org', name: 'Royal Stallion Rice 50kg', sku: 'STALLION-50', barcode: null, stock_unit: 'bag', cost_price: 40000 },
  ];
  mock.saved = {
    ...makeDraft(),
    rows: null,
    sourceRows: [{ name: 'Stallion rice 50kg', stock_unit: 'bag', opening_stock: '3', cost_price: '42000', selling_price: '48000' }],
  };
  const { host } = await mount();
  expect(mock.saved?.rows?.[0].mode).toBe('new');
  expect(includes(host)[0].disabled).toBe(true);
  const matchBtn = Array.from(host.querySelectorAll('button')).find(b =>
    b.textContent?.includes('Did you mean Royal Stallion Rice 50kg? — Match existing'),
  );
  expect(matchBtn).toBeDefined();
  await act(async () => { matchBtn!.click(); });
  expect(mock.saved?.rows?.[0]).toMatchObject({ mode: 'existing', productId: 'stallion' });
  expect(includes(host)[0].disabled).toBe(false);
});

it('preserves extracted photo quantity and cost when unit is missing and flags Confirm unit until confirmed', async () => {
  mock.saved = {
    ...makeDraft(),
    rows: null,
    source: { kind: 'image', text: null, hash: 'photo-missing-unit', byte_length: 120, evidence_available: false },
    sourceRows: [{ name: 'Rice', sku: 'RICE', opening_stock: '4', cost_price: '150' }],
  };
  const { host } = await mount();
  expect(mock.saved?.rows?.[0]).toMatchObject({ productId: 'product', quantity: '4', unitCost: '150' });
  expect(host.querySelector('[data-testid="confirm-unit-banner"]')?.textContent).toContain('Confirm unit');
  expect(includes(host)[0].disabled).toBe(true);
  const confirmUnitBtn = button(host, 'Confirm unit (bag)');
  await act(async () => { confirmUnitBtn.click(); });
  expect(includes(host)[0].disabled).toBe(false);
  expect(mock.saved?.rows?.[0]).toMatchObject({ quantity: '4', unitCost: '150' });
});

it('applies local bulk markup, shows inline margin %, and sends zero buying cost to market price suggestions', async () => {
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    Response.json({
      area: { state: 'Lagos' },
      results: [
        {
          clientKey: 'job:0',
          queryUsed: 'Golden Penny Spaghetti piece Lagos NGN',
          status: 'suggested',
          tierUsed: 'web_search',
          suggestedPriceNgn: 1200,
          rangeLowNgn: 1150,
          rangeHighNgn: 1300,
          offers: [
            {
              seller: 'Market Mart',
              url: 'https://example.test/spaghetti',
              observedPriceNgn: 1200,
              packLabel: '1 piece',
              location: 'Lagos',
              observedDate: '2026-12-17',
              matchQuality: 'exact',
              sourceTier: 'web_search',
            },
          ],
          storeAverageMarginPercent: 20,
          note: '2 matching offers observed online.',
          disclaimer: 'Online asking prices only — verify pack size and local market conditions before setting your price.',
        },
      ],
    }),
  );
  mock.saved = {
    ...makeDraft(),
    rows: [
      { ...baseRow(0), mode: 'new', productId: '', newName: 'Golden Penny Spaghetti', newSku: 'SPAG-1', stockUnit: 'piece', unitCost: '900', sellingPrice: '' },
      { ...baseRow(1), mode: 'new', productId: '', newName: 'Indomie Carton', newSku: 'IND-1', stockUnit: 'carton', unitCost: '8000', sellingPrice: '' },
    ],
    sourceRows: [{ name: 'Golden Penny Spaghetti', opening_stock: '5', cost_price: '900' }, { name: 'Indomie Carton', opening_stock: '2', cost_price: '8000' }],
  };
  const { host } = await mount();
  expect(host.textContent).toContain('Missing selling price 2');

  const suggestBtn = button(host, 'Suggest missing selling prices');
  await act(async () => { suggestBtn.click(); });
  const marketCall = fetchSpy.mock.calls.find(([url]) => String(url) === '/api/ai/market-prices');
  expect(marketCall).toBeDefined();
  const sentBody = JSON.parse(String(marketCall![1]?.body));
  expect(JSON.stringify(sentBody)).not.toContain('900');
  expect(JSON.stringify(sentBody)).not.toContain('8000');
  expect(sentBody.items[0]).not.toHaveProperty('unitCost');
  expect(sentBody.items[0]).not.toHaveProperty('cost_price');

  expect(host.querySelector('[data-testid="row-market-suggestion"]')?.textContent).toContain('1,200.00');
  await act(async () => { button(host, 'Accept').click(); });
  expect(mock.saved?.rows?.[0].sellingPrice).toBe('1200.00');
  expect(host.querySelector('[data-testid="row-margin-preview"]')?.textContent).toContain('25.0%');

  await act(async () => { button(host, '+20%').click(); });
  expect(mock.saved?.rows?.[1].sellingPrice).toBe('9600.00');
});

it('auto-closes the saved review on 100% completion and exposes Receive another stock list', async () => {
  const onAutoClosed = vi.fn();
  const onStartNew = vi.fn();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  mounted.add({ host, root });
  await act(async () => {
    root.render(
      <StockReceivingReview
        job="job"
        rows={sourceRows}
        onReviewAutoClosed={onAutoClosed}
        onStartNewStockIntake={onStartNew}
      />,
    );
  });
  await review(host);
  await apply(host, 1);

  expect(onAutoClosed).toHaveBeenCalledTimes(1);
  expect(mock.saved).toBeNull();
  expect(host.textContent).toContain('this review has been closed automatically');
  const nextBtn = button(host, 'Receive another stock list');
  await act(async () => { nextBtn.click(); });
  expect(onStartNew).toHaveBeenCalledTimes(1);
});
