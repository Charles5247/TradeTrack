'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { toast } from 'sonner';
import { isOffline } from '@/lib/utils/network';
import { getDB } from '@/lib/offline/db';
import { formatCurrency } from '@/lib/utils/format';
import type { Product } from '@/types';

type MergeCandidate = Product & { inventory?: Array<{ quantity: number }> };

function normalized(value: string | null | undefined): string {
  return (value || '').trim().replace(/\s+/gu, ' ').toLowerCase();
}

function totalStock(product: MergeCandidate): number {
  return (product.inventory || []).reduce((total, row) => total + Number(row.quantity || 0), 0);
}

function productIdentity(product: MergeCandidate): string {
  return JSON.stringify([
    normalized(product.name),
    normalized(product.make),
    normalized(product.model),
    normalized(product.variant_size),
    normalized(product.variant_colour),
    product.stock_unit || 'piece',
    product.units_per_pack ?? 1,
    Boolean(product.medical_stock_managed),
    Number(product.selling_price).toFixed(2),
    Number(product.cost_price).toFixed(2),
    totalStock(product),
  ]);
}

export function duplicateProductGroups(products: MergeCandidate[]): MergeCandidate[][] {
  const groups = new Map<string, MergeCandidate[]>();
  for (const product of products) {
    if (product.status !== 'active' || product.merged_into || product.medical_stock_managed) continue;
    const key = productIdentity(product);
    groups.set(key, [...(groups.get(key) || []), product]);
  }
  return [...groups.values()]
    .filter(group => group.length > 1)
    .map(group => [...group].sort((left, right) => left.sku.localeCompare(right.sku)));
}

function hasQueuedProductReference(value: unknown, productIds: Set<string>): boolean {
  if (Array.isArray(value)) return value.some(item => hasQueuedProductReference(item, productIds));
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(([key, item]) =>
    ((key === 'product_id' || key === 'productId') && typeof item === 'string' && productIds.has(item))
    || hasQueuedProductReference(item, productIds),
  );
}

export function DuplicateProductMerge({
  products,
  onMerged,
}: {
  products: MergeCandidate[];
  onMerged: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const groups = duplicateProductGroups(products);
  if (!groups.length) return null;

  return (
    <section
      aria-label="Duplicate products"
      className="w-full min-w-0 max-w-full overflow-hidden rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm"
    >
      <p className="font-medium">Possible duplicate products found</p>
      <p className="mt-1 text-muted-foreground">
        Only products with matching details, prices, and total stock are suggested. Choose which
        product to keep; stock is combined by location and past sales and stock movements stay in
        the history. Products with open
        orders, medical stock, yard conversions,
        or an unreversed import need to be resolved first. Finish uploads on every shop device and
        refresh each POS catalog after merging. Use the surviving SKU in future imports. Connect to merge.
      </p>
      <div className="mt-3 space-y-3">
        {groups.map(group => (
          <div key={productIdentity(group[0])} className="min-w-0 rounded-md border border-amber-500/30 p-2">
            <p className="break-words font-medium">{group[0].name}</p>
            <ul className="my-2 space-y-1 text-xs text-muted-foreground">
              {group.map(product => (
                <li key={product.id} className="break-words [overflow-wrap:anywhere]">
                  SKU {product.sku}
                  {` · sell ${formatCurrency(product.selling_price)} · cost ${formatCurrency(product.cost_price)}`}
                  {` · stock ${totalStock(product)}`}
                  {product.barcode ? ` · barcode ${product.barcode}` : ''}
                  {product.status !== 'active' ? ` · ${product.status}` : ''}
                </li>
              ))}
            </ul>
            <div className="grid min-w-0 gap-2">
              {group.map(target => {
                const sources = group.filter(product => product.id !== target.id);
                return (
                  <Button
                    key={target.id}
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy || isOffline()}
                    className="min-h-11 w-full min-w-0 max-w-full justify-start whitespace-normal text-left [overflow-wrap:anywhere]"
                    onClick={async () => {
                      const sourceSkus = sources.map(product => product.sku).join(', ');
                      if (!window.confirm(
                        `Keep ${target.name} (${target.sku}) and merge ${sourceSkus} into it? Current stock will be combined by location and past transaction history will remain unchanged. Confirm all shop devices have finished uploading first.`,
                      )) return;
                      setBusy(true);
                      try {
                        const sourceIds = new Set(sources.map(product => product.id));
                        const db = await getDB();
                        const queued = await db.getAll('sync_queue') as Array<{
                          table_name: string;
                          record_id: string;
                          status: string;
                          payload?: unknown;
                        }>;
                        if (queued.some(item => item.status !== 'synced'
                          && ((item.table_name === 'products' && sourceIds.has(item.record_id))
                            || hasQueuedProductReference(item.payload, sourceIds)))) {
                          throw new Error('Finish pending uploads for these products on this device before merging.');
                        }
                        const response = await fetch('/api/products/merge', {
                          method: 'POST',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({
                            sourceIds: sources.map(product => product.id),
                            targetId: target.id,
                          }),
                        });
                        const result = await response.json() as {
                          movedInventoryRows?: number;
                          error?: string;
                        };
                        if (!response.ok) throw new Error(result.error || 'Could not merge products');
                        toast.success(
                          `Merged ${sources.length} duplicate product${sources.length === 1 ? '' : 's'} into ${target.name}. Stock was combined in ${result.movedInventoryRows || 0} location${result.movedInventoryRows === 1 ? '' : 's'}.`,
                        );
                        try {
                          await onMerged();
                        } catch {
                          toast.error('Merge completed. Reconnect and refresh the POS catalog on this device.');
                        }
                      } catch (error) {
                        toast.error(error instanceof Error ? error.message : 'Could not merge products');
                      } finally {
                        setBusy(false);
                      }
                    }}
                  >
                    <span className="min-w-0">
                      <span className="block">Keep this product</span>
                      <span className="block break-all text-xs font-normal opacity-75">SKU {target.sku}</span>
                    </span>
                  </Button>
                );
              })}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
