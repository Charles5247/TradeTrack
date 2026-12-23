import { describe, expect, it, vi } from 'vitest';
import { isTransientNetworkError, retrySupabaseRpc, withTransientRetry } from '@/lib/ai/transient-retry';
import { prepareStockSpreadsheet } from '@/lib/ai/stock-spreadsheet';
import { isStockReviewFullyDone, type StockReviewDraft, type StockReviewRow } from '@/lib/ai/stock-review-draft';
import type { DuplicateResolution } from '@/lib/ai/stock-review-contract';
import { draftPatchOperationSchema } from '@/lib/ai/harness/types';
import { STOCK_UNITS } from '@/lib/industries';

function makeRow(state: StockReviewRow['state'], resolution?: DuplicateResolution): StockReviewRow {
  return {
    receiptId: 'job:0',
    source: 'Rice',
    mode: 'new',
    newName: 'Rice',
    newSku: 'RICE-1',
    stockUnit: 'bag',
    sellingPrice: '50000',
    productId: '',
    warehouseId: 'wh-1',
    quantity: '5',
    unitCost: '40000',
    zeroConfirmed: false,
    state,
    resolution,
  };
}

describe('Hardening sprint regression checks', () => {
  describe('transient network retry guard', () => {
    it('identifies TCP connect/timeout drops and rejects domain/Postgres errors', () => {
      expect(isTransientNetworkError(new TypeError('fetch failed'))).toBe(true);
      expect(isTransientNetworkError({ message: 'TypeError: fetch failed', cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } })).toBe(true);
      expect(isTransientNetworkError({ code: 'ECONNRESET', message: 'socket hang up' })).toBe(true);
      expect(isTransientNetworkError({ code: 'P0001', message: 'REVIEW_NOT_READY: Missing unit cost' })).toBe(false);
      expect(isTransientNetworkError({ code: '23514', message: 'violates check constraint "products_stock_unit_supported"' })).toBe(false);
    });

    it('retries transient RPC failure once and succeeds without retrying domain errors', async () => {
      let calls = 0;
      const rpcRes = await retrySupabaseRpc(
        async () => {
          calls += 1;
          if (calls === 1) return { data: null, error: { message: 'TypeError: fetch failed (UND_ERR_CONNECT_TIMEOUT)' } };
          return { data: { ok: true }, error: null };
        },
        { maxRetries: 1, delayMs: 1 },
      );
      expect(calls).toBe(2);
      expect(rpcRes.error).toBeNull();
      expect(rpcRes.data).toEqual({ ok: true });

      const domainCall = vi.fn(async () => ({
        data: null,
        error: { code: 'P0001', message: 'AI request limit reached' },
      }));
      const domainRes = await retrySupabaseRpc(domainCall, { maxRetries: 2, delayMs: 1 });
      expect(domainCall).toHaveBeenCalledTimes(1);
      expect(domainRes.error?.code).toBe('P0001');

      let throwCalls = 0;
      const value = await withTransientRetry(
        async () => {
          throwCalls += 1;
          if (throwCalls === 1) throw new Error('UND_ERR_CONNECT_TIMEOUT');
          return 'recovered';
        },
        { maxRetries: 1, delayMs: 1 },
      );
      expect(throwCalls).toBe(2);
      expect(value).toBe('recovered');
    });
  });

  describe('Nigerian retail stock units', () => {
    it('supports roll, crate, tin, keg in STOCK_UNITS and deterministic spreadsheet intake', () => {
      expect(STOCK_UNITS).toContain('roll');
      expect(STOCK_UNITS).toContain('crate');
      expect(STOCK_UNITS).toContain('tin');
      expect(STOCK_UNITS).toContain('keg');

      const csv = [
        'Product Name,SKU,Unit,Quantity,Cost Price,Selling Price',
        'Rose Toilet Roll 10-Pack,ROLL-1,roll,20,2500,3200',
        'Coca-Cola 35cl Crate,CRATE-1,crate,10,5400,6500',
        'Peak Evaporated Milk,TIN-1,can,48,600,750',
        'Devon Kings Oil 25L,KEG-1,jerrycan,6,32000,36000',
      ].join('\n');

      const prepared = prepareStockSpreadsheet('csv', csv);
      expect('rows' in prepared).toBe(true);
      if ('rows' in prepared) {
        expect(prepared.rows.map(r => r.stock_unit)).toEqual(['roll', 'crate', 'tin', 'keg']);
      }
    });
  });

  describe('stock review auto-close detection', () => {
    it('returns true only when at least one row is saved and every row is saved or resolved', () => {
      const excluded: DuplicateResolution = { kind: 'excluded_duplicate', target_row_index: 0, original_mode: 'new', original_product_id: null };
      const combined: DuplicateResolution = { kind: 'combined_duplicate', target_row_index: 0, original_mode: 'new', original_product_id: null };
      const base: StockReviewDraft = {
        version: 1,
        revision: 1,
        ownerId: 'u1',
        organizationId: 'o1',
        job: 'j1',
        sourceRows: [],
        rows: [makeRow('saved'), makeRow('draft', excluded), makeRow('draft', combined)],
      };
      expect(isStockReviewFullyDone(base)).toBe(true);
      expect(isStockReviewFullyDone({ ...base, rows: [makeRow('draft', excluded)] })).toBe(false);
      expect(isStockReviewFullyDone({ ...base, rows: [makeRow('saved'), makeRow('draft')] })).toBe(false);
      expect(isStockReviewFullyDone({ ...base, rows: [makeRow('saved'), makeRow('confirmation_pending')] })).toBe(false);
      expect(isStockReviewFullyDone({ ...base, rows: [] })).toBe(false);
    });
  });

  describe('spoken self-correction draft patch numeric coercion', () => {
    it('accepts numeric or string values for quantity, unitCost, and sellingPrice', () => {
      const parsed = draftPatchOperationSchema.parse({
        op: 'update_row',
        rowIndex: 0,
        patch: { quantity: 25, unitCost: 4200, sellingPrice: 5000 },
      });
      expect(parsed.op).toBe('update_row');
      if (parsed.op === 'update_row') {
        expect(parsed.patch.quantity).toBe('25');
        expect(parsed.patch.unitCost).toBe('4200');
        expect(parsed.patch.sellingPrice).toBe('5000');
      }
    });
  });
});
