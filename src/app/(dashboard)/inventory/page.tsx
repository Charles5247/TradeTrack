'use client';

import React, { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Package, AlertTriangle, XCircle, TrendingUp, TrendingDown } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { EmptyState } from '@/components/ui/empty-state';
import { LoadingState } from '@/components/ui/loading-state';
import { StatCard } from '@/components/ui/stat-card';
import { createClient } from '@/lib/supabase/client';
import { formatDateTime } from '@/lib/utils/format';
import { isOffline } from '@/lib/utils/network';
import { useAuthStore } from '@/store';
import type { Warehouse } from '@/types';
import { AccessGuard } from '@/components/shared/access-guard';
import { useI18n } from '@/i18n';
import { useCopy } from '@/i18n/text';
import { generateId } from '@/lib/utils/id';
import { saveToOfflineDB, addToSyncQueue, getAllFromOfflineDB } from '@/lib/offline/db';
import { requireTransactionSubscription } from '@/lib/subscriptions/verification';
import type { InventoryRecord } from '@/lib/offline/db';
import { compareListRows, useListPreference, type ListSort, type ProductGroup } from '@/lib/lists/preferences';
import { receiveStockAtCost } from '@/lib/inventory/receive-stock';
import { visibleWarehouseIds } from '@/lib/warehouses/staff-visibility';
import { visibleYardProducts } from '@/lib/inventory/visible-yard-products';
import { displayStockQuantity } from '@/lib/inventory/yard-units';

type InventoryProduct = { id: string; name: string; sku: string; stock_unit?: string | null; status?: string | null; created_at?: string };

function visibleInventoryRows<T extends { product?: InventoryProduct | null }>(rows: T[]): T[] {
  const products = [...new Map(rows.map(row => row.product).filter((product): product is InventoryProduct => Boolean(product)).map(product => [product.id, product])).values()];
  const visibleIds = new Set(visibleYardProducts(products).map(product => product.id));
  return rows.filter(row => !row.product || visibleIds.has(row.product.id));
}

async function fetchInventory(user: { id: string; organization_id?: string | null; role: string } | null, warehouseId: string, filter: string, search: string, sort: ListSort) {
  const visibleIds = await visibleWarehouseIds(user);
  if (visibleIds?.size === 0) return [];
  const cached = async () => {
    const [rows, products, warehouses] = await Promise.all([
      getAllFromOfflineDB<InventoryRecord>('inventory'),
      getAllFromOfflineDB<InventoryProduct>('products'),
      getAllFromOfflineDB<Warehouse>('warehouses'),
    ]);
    return visibleInventoryRows(rows.filter(row => (!visibleIds || visibleIds.has(row.warehouse_id)) && (!warehouseId || warehouseId === 'all' || row.warehouse_id === warehouseId))
      .map(row => ({ ...row, product: products.find(product => product.id === row.product_id) || null,
        warehouse: { name: warehouses.find(warehouse => warehouse.id === row.warehouse_id)?.name || '' } })))
      .filter(row => (filter !== 'low' || (row.quantity > 0 && row.quantity < 10))
        && (filter !== 'out' || row.quantity === 0))
      .filter(row => !search || [row.product?.name, row.product?.sku].some(value => value?.toLowerCase().includes(search.toLowerCase())))
      .sort((a, b) => sort === 'newest' ? String(b.product?.created_at).localeCompare(String(a.product?.created_at)) : sort === 'oldest' ? String(a.product?.created_at).localeCompare(String(b.product?.created_at)) : (sort === 'za' ? -1 : 1) * String(a.product?.name).localeCompare(String(b.product?.name)));
  };
  if (isOffline()) return cached();
  const supabase = createClient();
  const items: Record<string, unknown>[] = [];
  const pageSize = 500;
  try {
  for (let start = 0; ; start += pageSize) {
    let query = supabase.from('inventory').select(`*,product:products!inventory_product_id_fkey(id,name,sku,stock_unit,barcode,selling_price,cost_price,image_url,status,created_at,category:categories(name),supplier:suppliers(name)),warehouse:warehouses!inventory_warehouse_id_fkey(name)`)
      .order(sort === 'newest' || sort === 'oldest' ? 'created_at' : 'name', { ascending: sort === 'az' || sort === 'oldest', referencedTable: 'product' })
      .range(start, start + pageSize - 1);
    if (warehouseId && warehouseId !== 'all') query = query.eq('warehouse_id', warehouseId);
    if (visibleIds) query = query.in('warehouse_id', [...visibleIds]);
    const { data, error } = await query;
    if (error) throw error;
    items.push(...((data || []) as Record<string, unknown>[]));
    await saveToOfflineDB('inventory', (data || []).map(row => {
      const { product: _product, warehouse: _warehouse, ...record } = row;
      return record;
    }));
    await saveToOfflineDB('products', (data || []).map(row => row.product).filter(Boolean));
    if (!data || data.length < pageSize) break;
  }
  const visibleItems = visibleInventoryRows(items as (Record<string, unknown> & { product?: InventoryProduct | null })[]);
  const filteredItems = visibleItems.filter(i => (filter !== 'low' || (Number(i.quantity) > 0 && Number(i.quantity) < 10))
    && (filter !== 'out' || Number(i.quantity) === 0));
  if (search) {
    return filteredItems.filter((i: Record<string, unknown>) => {
      const product = i.product as { name?: string; sku?: string } | null;
      return product?.name?.toLowerCase().includes(search.toLowerCase()) ||
             product?.sku?.toLowerCase().includes(search.toLowerCase());
    });
  }
  return filteredItems;
  } catch { return cached(); }
}

/**
 * Adjust stock for a product/warehouse. Offline-aware following the exact
 * local persistence pattern established in
 * `src/lib/offline/sales.ts`'s `persistOfflineSale`: a stale
 * `navigator.onLine` read must never block an admin who is genuinely
 * offline from recording a stock movement. When offline, the quantity
 * change is applied optimistically to the `inventory` IndexedDB store
 * (read-modify-write against whatever local copy is cached, falling back
 * to the value supplied by the caller from its already-loaded query data
 * if nothing is cached yet) and queued via `addToSyncQueue('inventory',
 * 'UPDATE', ...)` so the generic, table-agnostic push handler in
 * `sync-engine.ts` replays it once connectivity returns. The
 * `inventory_movements` audit trail and `audit_logs` row are business
 * records with no offline-read UI depending on them yet, so — while
 * online — they're written the same way as before; while offline, the
 * inventory quantity change (the part that actually blocks the cashier's
 * or admin's next action, e.g. seeing correct stock) is guaranteed to
 * land locally, and the movement/audit intent is queued through the same
 * generic INSERT sync-queue path so it still reaches the server once back
 * online, rather than being silently dropped.
 */
async function adjustStock(payload: {
  organization_id: string;
  user_id: string;
  product_id: string;
  warehouse_id: string;
  inventory_id?: string;
  current_quantity?: number;
  min_stock_level?: number;
  quantity_change: number;
  movement_type: 'in' | 'out' | 'adjustment';
  notes?: string;
  reason?: string;
}) {
  const saveOffline = async () => {
    await requireTransactionSubscription(payload.organization_id);
    const nowIso = new Date().toISOString();

    // Look for a locally cached inventory row for this product+warehouse
    // first; fall back to whatever quantity/id the caller already had
    // loaded from its React Query cache (populated while last online).
    const cached = (await getAllFromOfflineDB<InventoryRecord>('inventory')).find(
      (row) => row.product_id === payload.product_id && row.warehouse_id === payload.warehouse_id,
    );

    const inventoryId = cached?.id ?? payload.inventory_id ?? generateId();
    const oldQty = cached?.quantity ?? payload.current_quantity ?? 0;
    const newQty = Math.max(0, oldQty + payload.quantity_change);

    const updatedRecord: InventoryRecord = {
      id: inventoryId,
      product_id: payload.product_id,
      warehouse_id: payload.warehouse_id,
      organization_id: payload.organization_id,
      quantity: newQty,
      min_stock_level: cached?.min_stock_level ?? payload.min_stock_level ?? 5,
      updated_at: nowIso,
    };

    await saveToOfflineDB('inventory', [updatedRecord]);

    const movementId = generateId();
    const auditId = generateId();

    await Promise.all([
      addToSyncQueue('inventory', cached || payload.inventory_id ? 'UPDATE' : 'INSERT', inventoryId, updatedRecord as unknown as Record<string, unknown>),
      addToSyncQueue('inventory_movements', 'INSERT', movementId, {
        id: movementId,
        organization_id: payload.organization_id,
        product_id: payload.product_id,
        warehouse_id: payload.warehouse_id,
        movement_type: payload.movement_type,
        quantity: payload.quantity_change,
        notes: payload.notes,
        created_by: payload.user_id,
        created_at: nowIso,
      }),
      addToSyncQueue('audit_logs', 'INSERT', auditId, {
        id: auditId,
        organization_id: payload.organization_id,
        user_id: payload.user_id,
        action: 'ADJUST_STOCK',
        resource_type: 'inventory',
        resource_id: payload.product_id,
        old_values: { quantity: oldQty },
        new_values: { quantity: newQty },
        reason: payload.reason,
        created_at: nowIso,
      }),
    ]);

    return { offline: true, quantity: newQty };
  };

  if (isOffline()) return saveOffline();

  const supabase = createClient();

  let inv: { id: string; quantity: number } | null;
  try {
    const { data, error } = await supabase
      .from('inventory')
      .select('id, quantity')
      .eq('product_id', payload.product_id)
      .eq('warehouse_id', payload.warehouse_id)
      .maybeSingle();
    if (error) throw error;
    inv = data;
  } catch {
    // navigator.onLine can be stale. No remote write has been attempted yet.
    return saveOffline();
  }

  const oldQty = inv?.quantity || 0;
  const newQty = Math.max(0, oldQty + payload.quantity_change);

  if (inv) {
    const { error } = await supabase
      .from('inventory')
      .update({ quantity: newQty })
      .eq('id', inv.id);
    if (error) throw error;
  } else {
    const { error } = await supabase.from('inventory').insert({
      organization_id: payload.organization_id,
      product_id: payload.product_id,
      warehouse_id: payload.warehouse_id,
      quantity: Math.max(0, payload.quantity_change),
      min_stock_level: 5,
    });
    if (error) throw error;
  }

  // Record movement
  const { error: movementError } = await supabase.from('inventory_movements').insert({
    organization_id: payload.organization_id,
    product_id: payload.product_id,
    warehouse_id: payload.warehouse_id,
    movement_type: payload.movement_type,
    quantity: payload.quantity_change,
    notes: payload.notes,
    created_by: payload.user_id,
  });
  if (movementError) throw movementError;

  // Audit log
  const { error: auditError } = await supabase.from('audit_logs').insert({
    organization_id: payload.organization_id,
    user_id: payload.user_id,
    action: 'ADJUST_STOCK',
    resource_type: 'inventory',
    resource_id: payload.product_id,
    old_values: { quantity: oldQty },
    new_values: { quantity: newQty },
    reason: payload.reason,
  });
  if (auditError) throw auditError;

  return { offline: false, quantity: newQty };
}

export default function InventoryPage() {
  return (
    <AccessGuard allow={['business_owner', 'admin']}>
      <InventoryPageInner />
    </AccessGuard>
  );
}

function InventoryPageInner() {
  const { t } = useI18n();
  const copy = useCopy();
  const queryClient = useQueryClient();
  const { user } = useAuthStore();
  const [warehouseFilter, setWarehouseFilter] = useState(() => typeof window === 'undefined' ? 'all' : new URLSearchParams(window.location.search).get('warehouse') || 'all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [search, setSearch] = useState('');
  const preferenceKey = `trackasuwa:list:inventory:${user?.id || 'session'}`;
  const [sort, setSort] = useListPreference<ListSort>(`${preferenceKey}:sort`, 'az');
  const [groupBy, setGroupBy] = useListPreference<ProductGroup>(`${preferenceKey}:group`, 'none');
  const [adjustDialog, setAdjustDialog] = useState<Record<string, unknown> | null>(null);
  const [adjustType, setAdjustType] = useState<'in' | 'out' | 'adjustment'>('in');
  const [adjustQty, setAdjustQty] = useState('');
  const [buyingCost, setBuyingCost] = useState('');
  const [stockExpiryDate, setStockExpiryDate] = useState('');
  const [stockBatchNumber, setStockBatchNumber] = useState('');
  const [adjustNotes, setAdjustNotes] = useState('');
  const [adjustReason, setAdjustReason] = useState('');

  const { data: warehouses = [] } = useQuery({
    queryKey: ['warehouses', user?.id],
    networkMode: 'always',
    queryFn: async () => {
      const visibleIds = await visibleWarehouseIds(user);
      if (visibleIds?.size === 0) return [];
      if (isOffline()) return (await getAllFromOfflineDB<Warehouse>('warehouses')).filter(row => !visibleIds || visibleIds.has(row.id));
      const supabase = createClient();
      let query = supabase.from('warehouses').select('*').order('name');
      if (visibleIds) query = query.in('id', [...visibleIds]);
      const { data } = await query;
      if (data) await saveToOfflineDB('warehouses', data);
      return data as Warehouse[] || [];
    },
  });

  const { data: inventory = [], isLoading } = useQuery({
    queryKey: ['inventory', user?.id, warehouseFilter, statusFilter, search, sort],
    networkMode: 'always',
    queryFn: () => fetchInventory(user, warehouseFilter, statusFilter, search, sort),
  });
  const { data: expiringDeliveries = [], error: expiryError } = useQuery({
    queryKey: ['stock-expiry-deliveries', user?.organization_id],
    enabled: Boolean(user?.organization_id) && ['business_owner', 'admin'].includes(user?.role || '') && !isOffline(),
    queryFn: async () => {
      const today = new Date().toISOString().slice(0, 10);
      const soon = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
      const db = createClient();
      const fields = 'id,product_id,warehouse_id,expiry_date,batch_number,received_quantity,product:products!product_cost_history_product_id_fkey(name)';
      const [expired, upcoming] = await Promise.all([
        db.from('product_cost_history').select(fields).lt('expiry_date', today).order('expiry_date', { ascending: false }).limit(10),
        db.from('product_cost_history').select(fields).gte('expiry_date', today).lte('expiry_date', soon).order('expiry_date').limit(10),
      ]);
      if (expired.error) throw expired.error;
      if (upcoming.error) throw upcoming.error;
      return [...(expired.data || []), ...(upcoming.data || [])];
    },
  });

  const inventoryGroup = (item: Record<string, unknown>) => {
    const product = item.product as { category?: { name?: string } | null; supplier?: { name?: string } | null } | null;
    return groupBy === 'category' ? product?.category?.name || copy('Uncategorised') : product?.supplier?.name || copy('No supplier');
  };
  const displayInventory = groupBy === 'none' ? inventory : [...inventory].sort((left, right) => {
    const groupDelta = inventoryGroup(left).localeCompare(inventoryGroup(right), undefined, { sensitivity: 'base' });
    const leftProduct = left.product as { name?: string; created_at?: string } | null;
    const rightProduct = right.product as { name?: string; created_at?: string } | null;
    return groupDelta || compareListRows(leftProduct || {}, rightProduct || {}, sort);
  });

  const adjustMutation = useMutation({
    networkMode: 'always',
    mutationFn: async (payload: Parameters<typeof adjustStock>[0] & { unit_cost?: number; expiry_date?: string; batch_number?: string }) =>
      payload.movement_type === 'in'
        ? receiveStockAtCost({ organization_id: payload.organization_id, product_id: payload.product_id,
            warehouse_id: payload.warehouse_id, quantity: payload.quantity_change,
            unit_cost: payload.unit_cost!, notes: payload.notes,
            expiry_date: payload.expiry_date, batch_number: payload.batch_number })
        : adjustStock(payload),
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: ['inventory'] });
      queryClient.invalidateQueries({ queryKey: ['products'] });
      queryClient.invalidateQueries({ queryKey: ['pos-products'] });
      queryClient.invalidateQueries({ queryKey: ['product-cost-history'] });
      queryClient.invalidateQueries({ queryKey: ['stock-expiry-deliveries'] });
      setAdjustDialog(null);
      setAdjustQty('');
      setBuyingCost('');
      setStockExpiryDate('');
      setStockBatchNumber('');
      setAdjustNotes('');
      if (result?.offline) {
        toast.success(t.inventory.adjusted_success, {
          description: 'Saved offline — will sync automatically once you\u2019re back online.',
        });
      } else {
        toast.success(t.inventory.adjusted_success);
      }
    },
    onError: () => toast.error(t.inventory.adjust_failed),
  });

  const handleAdjust = () => {
    if (!adjustDialog || !user) return;
    const qty = parseInt(adjustQty);
    if (isNaN(qty) || qty <= 0) {
      toast.error(t.inventory.invalid_quantity);
      return;
    }
    const change = adjustType === 'out' ? -qty : qty;
    if (adjustType === 'in' && (!buyingCost.trim() || !Number.isFinite(Number(buyingCost)) || Number(buyingCost) < 0)) {
      toast.error('Enter the actual buying cost per unit.');
      return;
    }
    if (adjustType === 'in' && stockBatchNumber.trim() && !stockExpiryDate)
      return toast.error('Enter the expiry date for this batch.');
    const product = adjustDialog.product as { id: string } | null;
    adjustMutation.mutate({
      organization_id: (user as unknown as { organization_id: string }).organization_id,
      user_id: user.id,
      product_id: String(product?.id),
      warehouse_id: String(adjustDialog.warehouse_id),
      inventory_id: adjustDialog.id ? String(adjustDialog.id) : undefined,
      current_quantity: Number(adjustDialog.quantity ?? 0),
      min_stock_level: Number(adjustDialog.min_stock_level ?? 5),
      quantity_change: change,
      movement_type: adjustType,
      notes: adjustNotes,
      reason: adjustReason,
      unit_cost: adjustType === 'in' ? Number(buyingCost) : undefined,
      expiry_date: adjustType === 'in' ? stockExpiryDate || undefined : undefined,
      batch_number: adjustType === 'in' ? stockBatchNumber || undefined : undefined,
    });
  };

  const getStockBadge = (qty: number, min: number) => {
    if (qty === 0) return <Badge variant="destructive">{t.inventory.out_of_stock}</Badge>;
    if (qty <= min) return <Badge variant="warning">{t.inventory.low_stock}</Badge>;
    return <Badge variant="success">{t.inventory.in_stock}</Badge>;
  };

  const stats = {
    total: inventory.length,
    inStock: inventory.filter(i => Number(i.quantity) > 0).length,
    low: inventory.filter(i => Number(i.quantity) > 0 && Number(i.quantity) <= Number(i.min_stock_level)).length,
    out: inventory.filter(i => Number(i.quantity) === 0).length,
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="tt-page-title">{t.inventory.title}</h1>
          <p className="tt-muted text-sm mt-1">{t.inventory.subtitle}</p>
        </div>
      </div>

      {/* Stats */}
      <div className="grid gap-4 sm:grid-cols-4">
        <StatCard
          label={t.inventory.total_items}
          value={stats.total}
          icon={Package}
          loading={isLoading}
        />
        <StatCard
          label={t.inventory.in_stock}
          value={stats.inStock}
          icon={TrendingUp}
          loading={isLoading}
        />
        <StatCard
          label={t.inventory.low_stock}
          value={stats.low}
          icon={AlertTriangle}
          loading={isLoading}
        />
        <StatCard
          label={t.inventory.out_of_stock}
          value={stats.out}
          icon={XCircle}
          loading={isLoading}
        />
      </div>

      {expiringDeliveries.length > 0 && <Card><CardContent className="space-y-2 pt-5">
        <h2 className="font-semibold">{copy('Deliveries with expired dates or dates within 30 days')}</h2>
        <p className="text-xs text-muted-foreground">{copy('Check the physical stock. These are receipt dates, not verified remaining batch quantities.')}</p>
        <ul className="space-y-1 text-sm">{expiringDeliveries.map(row => <li key={row.id} className="flex flex-wrap justify-between gap-2 border-t border-border pt-2">
          <span>{(row.product as { name?: string } | null)?.name || row.product_id}{row.batch_number ? ` · ${row.batch_number}` : ''} · {row.received_quantity} {copy('received')}</span>
          <span className={row.expiry_date! < new Date().toISOString().slice(0, 10) ? 'font-semibold text-destructive' : 'font-semibold text-amber-600'}>{row.expiry_date}</span>
        </li>)}</ul>
      </CardContent></Card>}
      {expiryError && <p className="text-xs text-muted-foreground">{copy('Delivery expiry notices will appear after the database update.')}</p>}

      {/* Filters */}
      <div className="flex flex-wrap gap-3">
        <Input
          placeholder={t.inventory.search_placeholder}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="w-60"
        />
        <Select value={warehouseFilter} onValueChange={setWarehouseFilter}>
          <SelectTrigger className="w-48">
            <SelectValue placeholder={t.inventory.all_warehouses} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{t.inventory.all_warehouses}</SelectItem>
            {warehouses.map((w: Warehouse) => (
              <SelectItem key={w.id} value={w.id}>{w.name}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={statusFilter} onValueChange={setStatusFilter}>
          <SelectTrigger className="w-40">
            <SelectValue placeholder={t.inventory.all_stock} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{t.inventory.all_stock}</SelectItem>
            <SelectItem value="low">{t.inventory.low_stock}</SelectItem>
            <SelectItem value="out">{t.inventory.out_of_stock}</SelectItem>
          </SelectContent>
        </Select>
        <Select value={sort} onValueChange={value => setSort(value as ListSort)}><SelectTrigger aria-label={copy('Sort by')} className="w-44"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="az">{copy('A–Z')}</SelectItem><SelectItem value="za">{copy('Z–A')}</SelectItem><SelectItem value="newest">{copy('Newest first')}</SelectItem><SelectItem value="oldest">{copy('Oldest first')}</SelectItem></SelectContent></Select>
        <Select value={groupBy} onValueChange={value => setGroupBy(value as ProductGroup)}><SelectTrigger aria-label={copy('Group by')} className="w-48"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="none">{copy('No grouping')}</SelectItem><SelectItem value="category">{copy('Group by category')}</SelectItem><SelectItem value="supplier">{copy('Group by supplier')}</SelectItem></SelectContent></Select>
      </div>

      {/* Table */}
      {isLoading ? (
        <LoadingState
          rows={6}
          columnLabels={[
            t.inventory.product,
            t.inventory.sku,
            t.inventory.warehouse,
            t.inventory.quantity,
            t.inventory.min_stock,
            t.common.status,
            t.inventory.last_updated,
            t.common.actions,
          ]}
        />
      ) : inventory.length === 0 ? (
        <Card>
          <CardContent className="p-0">
            <EmptyState icon={Package} title={t.inventory.no_inventory} />
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t.inventory.product}</TableHead>
                  <TableHead>{t.inventory.sku}</TableHead>
                  <TableHead>{t.inventory.warehouse}</TableHead>
                  <TableHead>{t.inventory.quantity}</TableHead>
                  <TableHead>{t.inventory.min_stock}</TableHead>
                  <TableHead>{t.common.status}</TableHead>
                  <TableHead>{t.inventory.last_updated}</TableHead>
                  <TableHead className="text-right">{t.common.actions}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {displayInventory.map((item: Record<string, unknown>, index) => {
                  const product = item.product as InventoryProduct | null;
                  const warehouse = item.warehouse as { name: string } | null;
                  const qty = Number(item.quantity);
                  const minStock = Number(item.min_stock_level);
                  const rowTone =
                    qty === 0
                      ? 'var(--c-danger)'
                      : qty <= minStock
                        ? 'var(--c-warn)'
                        : null;
                  return (<React.Fragment key={String(item.id)}>
                    {groupBy !== 'none' && (index === 0 || inventoryGroup(displayInventory[index - 1]) !== inventoryGroup(item)) && <TableRow><TableCell colSpan={8} className="bg-muted font-semibold">{inventoryGroup(item)} <span className="ml-2 text-xs font-normal text-muted-foreground">{displayInventory.filter(row => inventoryGroup(row) === inventoryGroup(item)).length}</span></TableCell></TableRow>}
                    <TableRow
                      key={String(item.id)}
                      style={
                        rowTone
                          ? { background: `color-mix(in oklch, ${rowTone}, transparent 94%)` }
                          : undefined
                      }
                    >
                      <TableCell className="font-medium">{product?.name}</TableCell>
                      <TableCell><code className="tt-mono text-xs bg-muted px-1.5 py-0.5 rounded">{product?.sku}</code></TableCell>
                      <TableCell>{warehouse?.name}</TableCell>
                      <TableCell>
                        <span
                          className="font-bold tt-tabular"
                          style={{ color: rowTone ?? 'var(--c-success)' }}
                        >
                          {displayStockQuantity(product?.stock_unit, qty)}
                        </span>
                      </TableCell>
                      <TableCell className="tt-tabular">{displayStockQuantity(product?.stock_unit, minStock)}</TableCell>
                      <TableCell>{getStockBadge(qty, minStock)}</TableCell>
                      <TableCell className="text-xs tt-muted">
                        {item.updated_at ? formatDateTime(String(item.updated_at)) : '\u2014'}
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="flex items-center justify-end gap-1">
                          <Button
                            variant="outline"
                            size="sm"
                            className="h-7 text-xs"
                            style={{ color: 'var(--c-success)', borderColor: 'color-mix(in oklch, var(--c-success), transparent 60%)' }}
                            onClick={() => { setAdjustDialog(item); setAdjustType('in'); }}
                          >
                            <TrendingUp className="h-3 w-3 mr-1" strokeWidth={1.75} /> {t.inventory.stock_in}
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            className="h-7 text-xs"
                            style={{ color: 'var(--c-danger)', borderColor: 'color-mix(in oklch, var(--c-danger), transparent 60%)' }}
                            onClick={() => { setAdjustDialog(item); setAdjustType('out'); }}
                          >
                            <TrendingDown className="h-3 w-3 mr-1" strokeWidth={1.75} /> {t.inventory.stock_out}
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  </React.Fragment>);
                })}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}

      {/* Adjust Dialog */}
      <Dialog open={!!adjustDialog} onOpenChange={() => setAdjustDialog(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {adjustType === 'in' ? t.inventory.stock_in : adjustType === 'out' ? t.inventory.stock_out : t.inventory.adjust_stock}
            </DialogTitle>
          </DialogHeader>
          {adjustDialog && (
            <div className="space-y-4">
              <p className="text-sm tt-muted">
                {t.inventory.product_label} <span className="font-medium text-foreground">
                  {(adjustDialog.product as { name: string } | null)?.name}
                </span>
              </p>
              <p className="text-sm tt-muted">
                {t.inventory.current_stock_label} <span className="font-medium text-foreground tt-tabular">{String(adjustDialog.quantity)}</span>
              </p>
              <div className="space-y-2">
                <Label>{t.inventory.movement_type}</Label>
                <Select value={adjustType} onValueChange={(v) => setAdjustType(v as typeof adjustType)}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="in">{t.inventory.stock_in_plus}</SelectItem>
                    <SelectItem value="out">{t.inventory.stock_out_minus}</SelectItem>
                    <SelectItem value="adjustment">{t.inventory.manual_adjustment}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label>{t.inventory.quantity_required}</Label>
                <Input
                  type="number"
                  min="1"
                  value={adjustQty}
                  onChange={(e) => setAdjustQty(e.target.value)}
                  placeholder={t.inventory.enter_quantity}
                />
              </div>
              {adjustType === 'in' && <div className="space-y-2">
                <Label htmlFor="stock-buying-cost">{copy('Buying cost per unit for this stock')}</Label>
                <Input id="stock-buying-cost" type="number" min="0" step="0.01" value={buyingCost} onChange={event => setBuyingCost(event.target.value)} placeholder="0.00" />
                <p className="text-xs text-muted-foreground">{copy('Trackasuwa will update the average buying cost and keep this receipt in product history.')}</p>
                <Label htmlFor="stock-expiry-date">{copy('Expiry date for this delivery (optional)')}</Label>
                <Input id="stock-expiry-date" type="date" value={stockExpiryDate} onChange={event => setStockExpiryDate(event.target.value)} />
                <Label htmlFor="stock-batch-number">{copy('Batch or lot number (optional)')}</Label>
                <Input id="stock-batch-number" maxLength={100} value={stockBatchNumber} onChange={event => setStockBatchNumber(event.target.value)} />
                <p className="text-xs text-muted-foreground">{copy('This records the delivery expiry. Ordinary POS does not yet track how many items remain in each batch.')}</p>
              </div>}
              <div className="space-y-2">
                <Label>{t.inventory.reason_required}</Label>
                <Input
                  value={adjustReason}
                  onChange={(e) => setAdjustReason(e.target.value)}
                  placeholder={t.inventory.reason_placeholder}
                />
              </div>
              <div className="space-y-2">
                <Label>{t.common.notes}</Label>
                <Textarea
                  value={adjustNotes}
                  onChange={(e) => setAdjustNotes(e.target.value)}
                  rows={2}
                  placeholder={t.inventory.notes_placeholder}
                />
              </div>
              <div className="flex gap-3">
                <Button variant="outline" className="flex-1" onClick={() => setAdjustDialog(null)}>
                  {t.common.cancel}
                </Button>
                <Button className="flex-1" onClick={handleAdjust} disabled={adjustMutation.isPending}>
                  {t.inventory.confirm_adjustment}
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
