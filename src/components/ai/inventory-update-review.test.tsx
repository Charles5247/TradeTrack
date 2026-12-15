// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { InventoryOperationRecord } from '@/lib/ai/inventory-update-contract';

vi.mock('@/i18n/text', () => ({ useCopy: () => (v: string) => v }));

import { InventoryUpdateReview } from './inventory-update-review';

const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const scope = { ownerId: uid(1), organizationId: uid(2) };
const digest = 'a'.repeat(64);

function makeOperation(overrides: Partial<InventoryOperationRecord> = {}): InventoryOperationRecord {
  return {
    operationId: uid(10),
    organizationId: scope.organizationId,
    ownerId: scope.ownerId,
    conversationId: uid(20),
    status: 'previewed',
    reviewDigest: digest,
    requestedItems: [
      {
        kind: 'stock_adjustment',
        productId: uid(3),
        warehouseId: uid(4),
        quantityDelta: -2,
        reasonCode: 'damage',
        note: 'Two bags torn in transit',
      },
      {
        kind: 'selling_price_update',
        productId: uid(5),
        newSellingPriceMinor: 250000,
      },
    ],
    previewItems: [
      {
        kind: 'stock_adjustment',
        productId: uid(3),
        productName: 'Basmati Rice',
        sku: 'RICE-50',
        stockUnit: 'bag',
        warehouseId: uid(4),
        warehouseName: 'Main Store',
        inventoryId: uid(6),
        inventoryVersion: '101',
        oldQuantity: 10,
        quantityDelta: -2,
        newQuantity: 8,
        reasonCode: 'damage',
        note: 'Two bags torn in transit',
      },
      {
        kind: 'selling_price_update',
        productId: uid(5),
        productName: 'Cooking Oil',
        sku: 'OIL-5L',
        stockUnit: 'keg',
        productVersion: '202',
        oldSellingPriceMinor: 200000,
        newSellingPriceMinor: 250000,
      },
    ],
    result: null,
    expiresAt: '2099-01-01T12:00:00.000Z',
    approvedAt: null,
    executedAt: null,
    createdAt: '2099-01-01T11:50:00.000Z',
    ...overrides,
  };
}

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('renders before/after diff, validates reason note >=3 chars, and runs approve -> execute', async () => {
  const onOperationChange = vi.fn();
  const onRefreshPreview = vi.fn().mockResolvedValue(undefined);
  const fetchMock = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ operation: makeOperation({ status: 'approved', approvedAt: '2099-01-01T11:51:00.000Z' }) }))
    .mockResolvedValueOnce(
      Response.json({
        operation: makeOperation({
          status: 'executed',
          approvedAt: '2099-01-01T11:51:00.000Z',
          executedAt: '2099-01-01T11:51:02.000Z',
          result: { appliedCount: 2 },
        }),
      }),
    );
  vi.stubGlobal('fetch', fetchMock);

  let currentOp = makeOperation();
  onOperationChange.mockImplementation(next => {
    currentOp = next;
  });

  await act(async () => {
    root.render(
      <InventoryUpdateReview
        scope={scope}
        operation={currentOp}
        isOnline
        onOperationChange={onOperationChange}
        onRefreshPreview={onRefreshPreview}
      />,
    );
  });

  expect(host.textContent).toContain('Basmati Rice');
  expect(host.textContent).toContain('10 bag');
  expect(host.textContent).toContain('8 bag');
  expect(host.textContent).toContain('₦2,000.00');
  expect(host.textContent).toContain('₦2,500.00');

  const applyBtn = Array.from(host.querySelectorAll('button')).find(b =>
    b.textContent?.includes('Approve & Apply Changes'),
  )!;
  await act(async () => {
    applyBtn.click();
  });

  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({
    action: 'approve',
    operationId: currentOp.operationId,
    reviewDigest: digest,
  });
  expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toEqual({
    action: 'execute',
    operationId: currentOp.operationId,
    reviewDigest: digest,
    confirm: true,
  });

  await act(async () => {
    root.render(
      <InventoryUpdateReview
        scope={scope}
        operation={currentOp}
        isOnline
        onOperationChange={onOperationChange}
        onRefreshPreview={onRefreshPreview}
      />,
    );
  });
  expect(host.textContent).toContain('Inventory updates applied');
});

it('requires preview refresh when reason note is edited and blocks <3 chars', async () => {
  const onRefreshPreview = vi.fn().mockResolvedValue(undefined);
  await act(async () => {
    root.render(
      <InventoryUpdateReview
        scope={scope}
        operation={makeOperation()}
        isOnline
        onOperationChange={vi.fn()}
        onRefreshPreview={onRefreshPreview}
      />,
    );
  });

  const noteInput = host.querySelector<HTMLInputElement>('input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(noteInput, 'ab');
    noteInput.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(host.textContent).toContain('Enter at least 3 characters');
  const applyBtn = Array.from(host.querySelectorAll('button')).find(b =>
    b.textContent?.includes('Approve & Apply Changes'),
  )!;
  expect(applyBtn.disabled).toBe(true);

  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
      noteInput,
      'Water spill in aisle',
    );
    noteInput.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(host.textContent).toContain('Reason details changed');
  expect(applyBtn.disabled).toBe(true);

  const refreshBtn = Array.from(host.querySelectorAll('button')).find(b =>
    b.textContent?.includes('Refresh preview'),
  )!;
  await act(async () => {
    refreshBtn.click();
  });
  expect(onRefreshPreview).toHaveBeenCalledWith(
    expect.arrayContaining([
      expect.objectContaining({
        kind: 'stock_adjustment',
        note: 'Water spill in aisle',
      }),
    ]),
  );
});

it('shows 409 STALE_PREVIEW refresh banner and locks actions offline', async () => {
  const conflictOp = makeOperation({
    status: 'conflict',
    result: {
      conflicts: [
        {
          kind: 'stock_adjustment',
          productId: uid(3),
          productName: 'Basmati Rice',
          reason: 'Stock quantity changed from 10 to 9',
        },
      ],
    },
  });
  const onRefreshPreview = vi.fn().mockResolvedValue(undefined);

  await act(async () => {
    root.render(
      <InventoryUpdateReview
        scope={scope}
        operation={conflictOp}
        isOnline={false}
        onOperationChange={vi.fn()}
        onRefreshPreview={onRefreshPreview}
      />,
    );
  });

  expect(host.textContent).toContain('Stock or prices changed');
  expect(host.textContent).toContain('Basmati Rice: Stock quantity changed from 10 to 9');
  expect(host.textContent).toContain("You're offline");
  const refreshBtn = Array.from(host.querySelectorAll('button')).find(b =>
    b.textContent?.includes('Refresh preview'),
  )!;
  expect(refreshBtn.disabled).toBe(true);
});

it('recovers lost-response execution outcome via status lookup without blind retry', async () => {
  const onOperationChange = vi.fn();
  const approvedOp = makeOperation({ status: 'approved', approvedAt: '2099-01-01T11:51:00.000Z' });
  const executedOp = makeOperation({
    status: 'executed',
    approvedAt: '2099-01-01T11:51:00.000Z',
    executedAt: '2099-01-01T11:51:03.000Z',
    result: { appliedCount: 2 },
  });
  const fetchMock = vi
    .fn<typeof fetch>()
    .mockRejectedValueOnce(new Error('Network timeout'))
    .mockResolvedValueOnce(Response.json({ operation: executedOp }));
  vi.stubGlobal('fetch', fetchMock);

  await act(async () => {
    root.render(
      <InventoryUpdateReview
        scope={scope}
        operation={approvedOp}
        isOnline
        onOperationChange={onOperationChange}
        onRefreshPreview={vi.fn().mockResolvedValue(undefined)}
      />,
    );
  });

  const applyBtn = Array.from(host.querySelectorAll('button')).find(b =>
    b.textContent?.includes('Apply approved changes'),
  )!;
  await act(async () => {
    applyBtn.click();
  });

  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toEqual({
    action: 'status',
    operationId: approvedOp.operationId,
  });
  expect(onOperationChange).toHaveBeenCalledWith(executedOp);
});
