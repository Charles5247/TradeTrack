'use client';
import { useCopy } from '@/i18n/text';
import { productVariantLabel } from '@/lib/industries';


import React, { useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Plus, Search, Edit, Trash2, Package, MoreHorizontal, Eye, AlertTriangle, SlidersHorizontal, Download } from 'lucide-react';
import { toast } from 'sonner';
import Image from 'next/image';
import { ErrorState } from '@/components/ui/error-state';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent } from '@/components/ui/card';
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from '@/components/ui/table';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  Dialog, DialogContent, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { AccessGuard } from '@/components/shared/access-guard';
import { EmptyState } from '@/components/ui/empty-state';
import { LoadingState } from '@/components/ui/loading-state';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { createClient } from '@/lib/supabase/client';
import { formatCurrency, formatDate, getAppCurrency } from '@/lib/utils/format';
import type { Product } from '@/types';
import { ProductForm } from '@/components/products/product-form';
import { DuplicateProductMerge } from '@/components/products/duplicate-product-merge';
import { OfflineProductImage } from '@/components/products/offline-product-image';
import { activeCategories, DuplicateCategoryMerge } from '@/components/products/duplicate-category-merge';
import { useI18n } from '@/i18n';
import { useAuthStore } from '@/store';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { adjustProductStock } from '@/lib/inventory/adjust-stock';
import { receiveStockAtCost } from '@/lib/inventory/receive-stock';
import { displayStockQuantity, displayStockUnit, toStoredStockQuantity } from '@/lib/inventory/yard-units';
import type { Warehouse } from '@/types';
import { compareListRows, useListPreference, type ListSort, type ProductGroup } from '@/lib/lists/preferences';
import { getAllFromOfflineDB, saveToOfflineDB } from '@/lib/offline/db';
import { isOffline } from '@/lib/utils/network';
import { visibleWarehouseIds } from '@/lib/warehouses/staff-visibility';
import { visibleYardProducts } from '@/lib/inventory/visible-yard-products';
import { attachProductInventory } from '@/lib/products/list';
import { getDB } from '@/lib/offline/db';
import { prepareOfflinePos } from '@/lib/offline/prepare-pos';

type ProductStockRow = { id: string; warehouse_id: string; quantity: number; min_stock_level: number | null; warehouse: { name?: string } | null };
type ProductWithStock = Product & { inventory?: ProductStockRow[]; category?: { name?: string } | null; supplier?: { name?: string } | null };
const formatUnitCost = (value: number) => new Intl.NumberFormat('en-NG', { style: 'currency', currency: getAppCurrency(), minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value);

async function fetchProducts(user: { id: string; organization_id?: string | null; role: string } | null, search?: string, categoryId?: string, sort: ListSort = 'az', warehouseId = 'all') {
  const visibleIds = await visibleWarehouseIds(user);
  if (visibleIds?.size === 0) return [];
  if (warehouseId !== 'all' && visibleIds && !visibleIds.has(warehouseId)) return [];
  const cached = async () => {
    const [products, inventory, warehouses] = await Promise.all([
      getAllFromOfflineDB<ProductWithStock>('products'),
      getAllFromOfflineDB<ProductStockRow & { product_id: string }>('inventory'),
      getAllFromOfflineDB<Warehouse>('warehouses'),
    ]);
    const term = search?.toLowerCase();
    return attachProductInventory(
      products.filter(p => (!term || [p.name, p.sku, p.barcode].some(value => value?.toLowerCase().includes(term))) && (!categoryId || categoryId === 'all' || p.category_id === categoryId)),
      inventory,
      visibleIds,
      warehouseId,
    )
      .map(p => ({ ...p, inventory: p.inventory.map(row => ({ ...row, warehouse: { name: warehouses.find(w => w.id === row.warehouse_id)?.name || '' } })) }))
      .sort((a, b) => sort === 'newest' ? String(b.created_at).localeCompare(String(a.created_at)) : sort === 'oldest' ? String(a.created_at).localeCompare(String(b.created_at)) : (sort === 'za' ? -1 : 1) * a.name.localeCompare(b.name));
  };
  if (isOffline()) return cached();
  const supabase = createClient();
  const products: Product[] = [];
  const pageSize = 500;
  try {
  for (let start = 0; ; start += pageSize) {
    let query = supabase
      .from('products')
      .select('*, category:categories(name), supplier:suppliers(name), inventory(id,warehouse_id,quantity,min_stock_level,warehouse:warehouses(name))')
      .is('merged_into', null)
      .order(sort === 'newest' || sort === 'oldest' ? 'created_at' : 'name', { ascending: sort === 'az' || sort === 'oldest' })
      .order('id', { ascending: sort !== 'newest' })
      .range(start, start + pageSize - 1);

    if (search) {
      query = query.or(`name.ilike.%${search}%,sku.ilike.%${search}%,barcode.ilike.%${search}%`);
    }
    if (categoryId && categoryId !== 'all') {
      query = query.eq('category_id', categoryId);
    }
    if (warehouseId !== 'all') query = query.eq('inventory.warehouse_id', warehouseId);
    else if (visibleIds) query = query.in('inventory.warehouse_id', [...visibleIds]);

    const { data, error } = await query;
    if (error) throw error;
    products.push(...((data || []) as unknown as ProductWithStock[]));
    const local = await getAllFromOfflineDB<ProductWithStock>('products');
    await saveToOfflineDB('products', (data || []).map(row => {
      const cached = local.find(item => item.id === row.id);
      return cached?.image_url?.startsWith('offline-image:') ? { ...row, image_url: cached.image_url } : row;
    }));
    if (!data || data.length < pageSize) break;
  }
  return products as ProductWithStock[];
  } catch { return cached(); }
}

async function fetchCategories() {
  const cached = () => getAllFromOfflineDB<{ id: string; name: string }>('categories');
  if (isOffline()) return cached();
  const supabase = createClient();
  try {
    const { data, error } = await supabase.from('categories').select('*').order('name');
    if (error) throw error;
    if (data?.length) await saveToOfflineDB('categories', data);
    return data || [];
  } catch { return cached(); }
}

async function deleteProduct({ id, organizationId }: { id: string; organizationId: string }) {
  const supabase = createClient();
  const { data, error } = await supabase.from('products').delete()
    .eq('id', id).eq('organization_id', organizationId).select('id');
  if (error?.code === '23503')
    throw new Error('This product has linked stock or transaction records. Mark it discontinued instead of deleting it.');
  if (error) throw new Error('Could not delete this product. Check your connection and permissions.');
  if (!data?.length) throw new Error('The product was not deleted. Refresh the list and check your access.');
}

export default function ProductsPage() {
  return (
    <AccessGuard allow={['business_owner', 'admin']}>
      <ProductsPageInner />
    </AccessGuard>
  );
}

function ProductsPageInner() {
  const copy = useCopy();
  const router = useRouter();
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const { user } = useAuthStore();
  const canManageStock = user?.role === 'business_owner' || user?.role === 'admin';
  const [search, setSearch] = useState('');
  const [convertingYards, setConvertingYards] = useState(false);
  const [yardFailures, setYardFailures] = useState<string[]>([]);
  const yardOperationIds = useRef(new Map<string, string>());
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [warehouseFilter, setWarehouseFilter] = useState('all');
  const preferenceKey = `trackasuwa:list:products:${user?.id || 'session'}`;
  const [sort, setSort] = useListPreference<ListSort>(`${preferenceKey}:sort`, 'az');
  const [groupBy, setGroupBy] = useListPreference<ProductGroup>(`${preferenceKey}:group`, 'none');
  const [isFormOpen, setIsFormOpen] = useState(false);
  const [editProduct, setEditProduct] = useState<Product | null>(null);
  const [viewProduct, setViewProduct] = useState<ProductWithStock | null>(null);
  const [adjustProduct, setAdjustProduct] = useState<ProductWithStock | null>(null);
  const [adjustWarehouse, setAdjustWarehouse] = useState('');
  const [adjustQuantity, setAdjustQuantity] = useState('');
  const [adjustBuyingCost, setAdjustBuyingCost] = useState('');
  const [adjustExpiryDate, setAdjustExpiryDate] = useState('');
  const [adjustBatchNumber, setAdjustBatchNumber] = useState('');
  const [adjustReason, setAdjustReason] = useState('');

  const { data: allProducts = [], isLoading, error: pageError, refetch: retryPage } = useQuery({
    queryKey: ['products', user?.id, search, categoryFilter, warehouseFilter, sort],
    networkMode: 'always',
    queryFn: () => fetchProducts(user, search || undefined, categoryFilter, sort, warehouseFilter),
  });
  const products = visibleYardProducts(allProducts);
  const enableHalfYards = async () => {
    if (!user || convertingYards) return;
    if (isOffline()) return toast.error('Connect to convert yard products.');
    const client = createClient();
    const wholeYardProducts: Array<Pick<Product, 'id' | 'name'>> = [];
    for (let start = 0; ; start += 500) {
      const { data, error } = await client.from('products').select('id,name').eq('organization_id', user.organization_id)
        .eq('stock_unit', 'yard').eq('status', 'active').order('id').range(start, start + 499);
      if (error) return toast.error('Could not load all yard products. Try again.');
      wholeYardProducts.push(...(data || []));
      if (!data || data.length < 500) break;
    }
    if (!wholeYardProducts.length) return toast.info('All yard products already accept half-yard sales.');
    const db = await getDB();
    const queued = await db.getAll('sync_queue');
    if (queued.some(item => item.status !== 'synced' && ((item.payload as Record<string, unknown>)?.organization_id === user.organization_id
      || wholeYardProducts.some(product => product.id === (item.payload as Record<string, unknown>)?.product_id
        || item.table_name === 'products' && item.record_id === product.id))))
      return toast.error('Finish pending uploads on this device before converting yards.');
    if (!window.confirm(`Enable half-yard sales for ${wholeYardProducts.length} yard products? Finish uploads on every shop device and pause yard sales first. Past sales remain unchanged.`)) return;
    setConvertingYards(true);
    setYardFailures([]);
    let converted = 0;
    const failed: string[] = [];
    const replacements: string[] = [];
    try {
      const { data: { session } } = await createClient().auth.getSession();
      if (!session) throw new Error('Sign in again before converting yards.');
      for (const product of wholeYardProducts) {
        const operationKey = `trackasuwa:yard-conversion:${user.organization_id}:${product.id}`;
        const operationId = yardOperationIds.current.get(product.id) || window.localStorage.getItem(operationKey) || crypto.randomUUID();
        yardOperationIds.current.set(product.id, operationId);
        window.localStorage.setItem(operationKey, operationId);
        try {
          // Retire this device's old catalog before the server write, including if the tab closes mid-flight.
          const cached = await db.get('products', product.id);
          if (cached) await db.put('products', { ...cached, status: 'inactive', barcode: null });
          for (const row of (await db.getAll('inventory')).filter(row => row.product_id === product.id))
            await db.put('inventory', { ...row, quantity: 0 });
          const response = await fetch('/api/products/convert-yards', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${session.access_token}` },
            body: JSON.stringify({ productId: product.id, operationId, devicesSynced: true }),
          });
          const result: { error?: string; replacementId?: string } = await response.json();
          if (!response.ok || !result.replacementId) throw new Error(result.error || 'Conversion failed');
          converted++;
          replacements.push(result.replacementId);
        } catch (error) {
          failed.push(`${product.name}: ${error instanceof Error ? error.message : 'Conversion failed'}`);
        }
      }
      try { await prepareOfflinePos(user); } catch { failed.push('This device could not refresh its offline catalog. Reconnect and refresh before selling.'); }
      if (converted) {
        for (const id of replacements) if (!await db.get('products', id)) {
          failed.push('A converted product is not ready on this device. Reconnect and refresh before selling.');
          break;
        }
        await queryClient.invalidateQueries({ queryKey: ['products'] });
        await queryClient.invalidateQueries({ queryKey: ['pos-products'] });
      }
      setYardFailures(failed);
      if (failed.length) toast.error(`${converted} converted; ${failed.length} need attention. See the list on Products.`);
      else toast.success(`${converted} yard products now accept 0.5-yard amounts.`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not convert yard products.');
    } finally { setConvertingYards(false); }
  };

  const { data: categories = [] } = useQuery({
    queryKey: ['categories'],
    queryFn: fetchCategories,
  });
  const visibleCategories = activeCategories(categories);
  const { data: warehouses = [] } = useQuery({
    queryKey: ['warehouses'],
    networkMode: 'always',
    queryFn: async () => {
      const visibleIds = await visibleWarehouseIds(user);
      if (visibleIds?.size === 0) return [];
      if (isOffline()) return (await getAllFromOfflineDB<Warehouse>('warehouses')).filter(row => !visibleIds || visibleIds.has(row.id));
      let query = createClient().from('warehouses').select('*').order('name');
      if (visibleIds) query = query.in('id', [...visibleIds]);
      const { data, error } = await query;
      if (error) throw error;
      await saveToOfflineDB('warehouses', data || []);
      return (data || []) as Warehouse[];
    },
  });
  const { data: costHistory = [], isLoading: historyLoading, error: historyError } = useQuery({
    queryKey: ['product-cost-history', viewProduct?.id],
    enabled: Boolean(viewProduct?.id) && !isOffline(),
    queryFn: async () => {
      const client = createClient();
      const { data: mergedSources, error: mergedSourcesError } = await client.from('products')
        .select('id').eq('merged_into', viewProduct!.id);
      if (mergedSourcesError) throw mergedSourcesError;
      const productIds = [viewProduct!.id, ...(mergedSources || []).map(product => product.id)];
      const { data, error } = await client.from('product_cost_history')
        .select('*')
        .in('product_id', productIds).order('created_at', { ascending: false });
      if (error) throw error;
      return data || [];
    },
  });

  const stockRows = (product: ProductWithStock) => product.inventory || [];
  const totalStock = (product: ProductWithStock) => stockRows(product).reduce((sum, row) => sum + Number(row.quantity), 0);
  const lowStock = (product: ProductWithStock) => stockRows(product).some(row => Number(row.quantity) > 0 && Number(row.quantity) <= Number(row.min_stock_level ?? 5));
  const groupName = (product: ProductWithStock) => groupBy === 'category'
    ? product.category?.name || copy('Uncategorised')
    : product.supplier?.name || copy('No supplier');
  const displayProducts = groupBy === 'none' ? products : [...products].sort((left, right) => {
    const groupDelta = groupName(left).localeCompare(groupName(right), undefined, { sensitivity: 'base' });
    return groupDelta || compareListRows(left, right, sort);
  });
  const groupCount = (name: string) => displayProducts.filter(product => groupName(product) === name).length;
  const openAdjustment = (product: ProductWithStock) => {
    setAdjustProduct(product);
    setAdjustWarehouse(stockRows(product)[0]?.warehouse_id || warehouses[0]?.id || '');
    setAdjustQuantity(String(displayStockQuantity(product.stock_unit, stockRows(product)[0]?.quantity ?? 0))); setAdjustReason('Quantity updated from product page');
    setAdjustBuyingCost('');
    setAdjustExpiryDate('');
    setAdjustBatchNumber('');
  };
  const adjustMutation = useMutation({
    networkMode: 'always',
    mutationFn: async (payload: Parameters<typeof adjustProductStock>[0] & { unit_cost?: number; expiry_date?: string; batch_number?: string }) =>
      payload.quantity_change > 0
        ? receiveStockAtCost({ organization_id: payload.organization_id, product_id: payload.product_id,
            warehouse_id: payload.warehouse_id, quantity: payload.quantity_change,
            unit_cost: payload.unit_cost!, notes: payload.reason,
            expiry_date: payload.expiry_date, batch_number: payload.batch_number })
        : adjustProductStock(payload),
    onSuccess: result => {
      void queryClient.invalidateQueries({ queryKey: ['products'] });
      void queryClient.invalidateQueries({ queryKey: ['inventory'] });
      void queryClient.invalidateQueries({ queryKey: ['pos-products'] });
      void queryClient.invalidateQueries({ queryKey: ['product-cost-history'] });
      setAdjustProduct(null);
      toast.success(result.offline ? copy('Stock adjustment saved offline and will sync automatically.') : copy('Stock adjusted successfully'));
    },
    onError: error => toast.error(error.message),
  });
  const submitAdjustment = () => {
    if (!adjustProduct || !user || !adjustWarehouse) return;
    const quantity = toStoredStockQuantity(adjustProduct.stock_unit, Number(adjustQuantity));
    if (quantity === null) return toast.error(adjustProduct.stock_unit === 'half-yard' ? 'Enter a whole or half yard, such as 0.5 or 1.5.' : copy('Enter a valid whole-number quantity.'));
    const row = stockRows(adjustProduct).find(item => item.warehouse_id === adjustWarehouse);
    const change = quantity - (row?.quantity ?? 0);
    if (change === 0) return setAdjustProduct(null);
    if (change > 0 && (!adjustBuyingCost.trim() || !Number.isFinite(Number(adjustBuyingCost)) || Number(adjustBuyingCost) < 0))
      return toast.error(copy('Enter the buying cost per unit for the added stock.'));
    if (change > 0 && adjustBatchNumber.trim() && !adjustExpiryDate)
      return toast.error(copy('Enter the expiry date for this batch.'));
    adjustMutation.mutate({
      organization_id: String(user.organization_id), user_id: user.id, product_id: adjustProduct.id,
      warehouse_id: adjustWarehouse, inventory_id: row?.id, current_quantity: row?.quantity ?? 0,
      min_stock_level: row?.min_stock_level ?? 5, quantity_change: change,
      reason: adjustReason.trim().length >= 3 ? adjustReason : 'Quantity updated from product page',
      unit_cost: change > 0 ? Number(adjustBuyingCost) : undefined,
      expiry_date: change > 0 ? adjustExpiryDate || undefined : undefined,
      batch_number: change > 0 ? adjustBatchNumber || undefined : undefined,
    });
  };

  const deleteMutation = useMutation({
    mutationFn: deleteProduct,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['products'] });
      toast.success(t.products.deleted_success);
    },
    onError: (error: Error) => toast.error(error.message || t.products.delete_failed),
  });

  const handleDelete = (product: Product) => {
    if (confirm(t.products.delete_confirm.replace('{name}', product.name))) {
      if (!user?.organization_id) return toast.error('Your business could not be verified. Sign in again.');
      deleteMutation.mutate({ id: product.id, organizationId: user.organization_id });
    }
  };

  const getStatusBadge = (status: string) => {
    const variants: Record<string, 'success' | 'warning' | 'destructive'> = {
      active: 'success',
      inactive: 'warning',
      discontinued: 'destructive',
    };
    return <Badge variant={variants[status] || 'outline'} className="capitalize">{status}</Badge>;
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      {pageError && <ErrorState title={copy("Could not load this page")} body={pageError.message} onRetry={() => retryPage()} />}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="tt-page-title">{t.products.title}</h1>
          <p className="tt-muted text-sm mt-1">{products.length} product types · {products.reduce((sum, product) => sum + displayStockQuantity(product.stock_unit, totalStock(product)), 0)} selling units in stock</p>
        </div>
        {canManageStock && <div className="flex flex-wrap gap-2">
          {user?.role === 'business_owner' && <Button variant="outline" disabled={convertingYards} onClick={() => void enableHalfYards()}>
            {convertingYards ? 'Converting yards…' : 'Enable half-yard sales for all yards'}
          </Button>}
          <Button asChild variant="outline"><a href="/api/products/export" onClick={event => { if (isOffline()) { event.preventDefault(); toast.error(copy('Connect to the internet to export the full product list.')); } }}><Download className="h-4 w-4" strokeWidth={1.75} />{copy('Export products CSV')}</a></Button>
          <Button onClick={() => { setEditProduct(null); setIsFormOpen(true); }}>
            <Plus className="h-4 w-4" strokeWidth={1.75} />
            {t.products.add_product}
          </Button>
        </div>}
      </div>

      {canManageStock && <DuplicateCategoryMerge categories={categories} onMerged={async () => {
        await Promise.all([queryClient.invalidateQueries({ queryKey: ['categories'] }), queryClient.invalidateQueries({ queryKey: ['products'] })]);
      }} />}
      {canManageStock && <DuplicateProductMerge products={allProducts} onMerged={async () => {
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: ['products'] }),
          queryClient.invalidateQueries({ queryKey: ['inventory'] }),
          queryClient.invalidateQueries({ queryKey: ['pos-products'] }),
          queryClient.invalidateQueries({ queryKey: ['product-cost-history'] }),
        ]);
        if (user) {
          try {
            await prepareOfflinePos(user);
          } catch {
            toast.error('Product merge completed. Reconnect and refresh the POS catalog on this device.');
          }
        }
      }} />}
      {yardFailures.length > 0 && <div role="alert" className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
        <p className="font-medium">Some yard products still need attention. Refresh this page before trying again.</p>
        <ul className="mt-2 list-disc pl-5">{yardFailures.map((failure, index) => <li key={`${failure}-${index}`}>{failure}</li>)}</ul>
      </div>}
      {/* Filters */}
      <Card>
        <CardContent className="p-4">
          <div className="flex flex-col sm:flex-row gap-3">
            <div className="flex-1">
              <Input
                placeholder={t.products.search_placeholder}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                leftIcon={<Search className="h-4 w-4" strokeWidth={1.75} />}
              />
            </div>
            <Select value={categoryFilter} onValueChange={setCategoryFilter}>
              <SelectTrigger className="w-full sm:w-48">
                <SelectValue placeholder={t.products.all_categories} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{t.products.all_categories}</SelectItem>
                {visibleCategories.map((cat: { id: string; name: string }) => (
                  <SelectItem key={cat.id} value={cat.id}>{cat.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={warehouseFilter} onValueChange={setWarehouseFilter}>
              <SelectTrigger aria-label="Filter by location" className="w-full sm:w-48"><SelectValue placeholder="All locations" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All locations</SelectItem>
                {warehouses.map(warehouse => <SelectItem key={warehouse.id} value={warehouse.id}>{warehouse.name}</SelectItem>)}
              </SelectContent>
            </Select>
            <Select value={sort} onValueChange={value => setSort(value as ListSort)}>
              <SelectTrigger aria-label={copy('Sort by')} className="w-full sm:w-44"><SelectValue /></SelectTrigger>
              <SelectContent><SelectItem value="az">{copy('A–Z')}</SelectItem><SelectItem value="za">{copy('Z–A')}</SelectItem><SelectItem value="newest">{copy('Newest first')}</SelectItem><SelectItem value="oldest">{copy('Oldest first')}</SelectItem></SelectContent>
            </Select>
            <Select value={groupBy} onValueChange={value => setGroupBy(value as ProductGroup)}>
              <SelectTrigger aria-label={copy('Group by')} className="w-full sm:w-48"><SelectValue /></SelectTrigger>
              <SelectContent><SelectItem value="none">{copy('No grouping')}</SelectItem><SelectItem value="category">{copy('Group by category')}</SelectItem><SelectItem value="supplier">{copy('Group by supplier')}</SelectItem></SelectContent>
            </Select>
          </div>
        </CardContent>
      </Card>

      {/* Products Table */}
      {isLoading ? (
        <LoadingState
          rows={6}
          columnLabels={[
            t.products.image,
            t.products.product_name,
            t.products.sku,
            t.products.category,
            t.products.cost_price,
            t.products.selling_price,
            copy('Stock'),
            t.products.product_status,
            t.common.actions,
          ]}
        />
      ) : products.length === 0 ? (
        <Card>
          <CardContent className="p-0">
            <EmptyState
              icon={Package}
              title={t.products.no_products}
              body={t.products.add_first_product}
              action={
                <Button onClick={() => setIsFormOpen(true)}>
                  <Plus className="mr-2 h-4 w-4" strokeWidth={1.75} />
                  {t.products.add_product}
                </Button>
              }
            />
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-16">{t.products.image}</TableHead>
                  <TableHead>{t.products.product_name}</TableHead>
                  <TableHead>{t.products.sku}</TableHead>
                  <TableHead>{t.products.category}</TableHead>
                  <TableHead>{t.products.cost_price}</TableHead>
                  <TableHead>{t.products.selling_price}</TableHead>
                  <TableHead>{copy('Stock')}</TableHead>
                  <TableHead>{t.products.product_status}</TableHead>
                  <TableHead className="text-right">{t.common.actions}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {displayProducts.map((product, index) => (
                  <React.Fragment key={product.id}>
                  {groupBy !== 'none' && (index === 0 || groupName(displayProducts[index - 1]) !== groupName(product)) && <TableRow><TableCell colSpan={9} className="bg-muted font-semibold">{groupName(product)} <span className="ml-2 text-xs font-normal text-muted-foreground">{copy('{count} products', { count: groupCount(groupName(product)) })}</span></TableCell></TableRow>}
                  <TableRow key={product.id}>
                    <TableCell>
                      <div
                        className="tt-placeholder w-10 h-10 rounded-md flex items-center justify-center overflow-hidden"
                        style={{ background: 'var(--c-surfaceAlt)' }}
                      >
                        {product.image_url?.startsWith('offline-image:') ? (
                          <OfflineProductImage id={product.image_url.slice('offline-image:'.length)} alt={product.name} className="object-cover w-full h-full" />
                        ) : product.image_url ? (
                          <Image
                            src={product.image_url}
                            alt={product.name}
                            width={40}
                            height={40}
                            className="object-cover w-full h-full"
                          />
                        ) : (
                          <Package className="h-4 w-4 tt-muted" strokeWidth={1.75} />
                        )}
                      </div>
                    </TableCell>
                    <TableCell>
                      <div>
                        <p className="font-medium">{productVariantLabel(product)}</p>
                        <p className="text-xs text-muted-foreground">{displayStockUnit(product.stock_unit)}</p>
                        {product.make && (
                          <p className="text-xs tt-muted">{product.make}</p>
                        )}
                      </div>
                    </TableCell>
                    <TableCell>
                      <code className="tt-mono text-xs bg-muted px-1.5 py-0.5 rounded">{product.sku}</code>
                    </TableCell>
                    <TableCell>
                      {(product.category as { name?: string } | null)?.name ? (
                        <Badge variant="outline" className="text-xs">
                          {(product.category as { name: string }).name}
                        </Badge>
                      ) : (
                        <span className="tt-muted text-xs">—</span>
                      )}
                    </TableCell>
                    <TableCell className="tt-tabular">{formatCurrency(product.cost_price * (product.stock_unit === 'half-yard' ? 2 : 1))}</TableCell>
                    <TableCell className="tt-tabular font-semibold">{formatCurrency(product.selling_price * (product.stock_unit === 'half-yard' ? 2 : 1))}</TableCell>
                    <TableCell>
                      <div className="flex items-center gap-2">
                        <span className="font-semibold tabular-nums">{displayStockQuantity(product.stock_unit, totalStock(product as ProductWithStock))}</span>
                        {totalStock(product as ProductWithStock) <= 0 && <Badge variant="destructive">{t.inventory.out_of_stock}</Badge>}
                        {lowStock(product as ProductWithStock) && <Badge variant="warning" className="gap-1"><AlertTriangle className="h-3 w-3" />{t.inventory.low_stock}</Badge>}
                      </div>
                    </TableCell>
                    <TableCell>{getStatusBadge(product.status)}</TableCell>
                    <TableCell className="text-right">
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button variant="ghost" size="icon-sm">
                            <MoreHorizontal className="h-4 w-4" strokeWidth={1.75} />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuItem onClick={() => setViewProduct(product)}>
                            <Eye className="h-4 w-4 mr-2" strokeWidth={1.75} /> {t.products.view_details}
                          </DropdownMenuItem>
                          {canManageStock && <DropdownMenuItem onClick={() => openAdjustment(product as ProductWithStock)}>
                            <SlidersHorizontal className="h-4 w-4 mr-2" strokeWidth={1.75} /> {t.inventory.adjust_stock}
                          </DropdownMenuItem>}
                          {canManageStock && <>
                          <DropdownMenuItem onClick={() => router.push(`/products/${product.id}/edit`)}>
                            <Edit className="h-4 w-4 mr-2" strokeWidth={1.75} /> {t.products.edit}
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            className="text-destructive focus:text-destructive"
                            onClick={() => handleDelete(product)}
                          >
                            <Trash2 className="h-4 w-4 mr-2" strokeWidth={1.75} /> {t.products.delete}
                          </DropdownMenuItem>
                          </>}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </TableCell>
                  </TableRow>
                  </React.Fragment>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}

      {/* Product Form Dialog */}
      <Dialog open={isFormOpen} onOpenChange={setIsFormOpen}>
        <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="tt-head">{editProduct ? t.products.edit_product : t.products.add_product}</DialogTitle>
          </DialogHeader>
          <ProductForm
            product={editProduct}
            categories={visibleCategories}
            onSuccess={() => {
              setIsFormOpen(false);
              setEditProduct(null);
              queryClient.invalidateQueries({ queryKey: ['products'] });
              queryClient.invalidateQueries({ queryKey: ['inventory'] });
              queryClient.invalidateQueries({ queryKey: ['pos-products'] });
              queryClient.invalidateQueries({ queryKey: ['product-cost-history'] });
            }}
            onCancel={() => {
              setIsFormOpen(false);
              setEditProduct(null);
            }}
          />
        </DialogContent>
      </Dialog>

      {/* View Product Dialog */}
      {viewProduct && (
        <Dialog open={!!viewProduct} onOpenChange={() => setViewProduct(null)}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle className="tt-head">{t.products.product_details}</DialogTitle>
            </DialogHeader>
            <div className="space-y-4">
              <div className="flex gap-4">
                <div
                  className="tt-placeholder w-20 h-20 rounded-lg flex items-center justify-center overflow-hidden"
                  style={{ background: 'var(--c-surfaceAlt)' }}
                >
                  {viewProduct.image_url?.startsWith('offline-image:') ? (
                    <OfflineProductImage id={viewProduct.image_url.slice('offline-image:'.length)} alt={viewProduct.name} className="object-cover w-full h-full" />
                  ) : viewProduct.image_url ? (
                    <Image src={viewProduct.image_url} alt={viewProduct.name} width={80} height={80} className="object-cover" />
                  ) : (
                    <Package className="h-8 w-8 tt-muted" strokeWidth={1.75} />
                  )}
                </div>
                <div>
                  <h3 className="tt-section-title text-lg">{productVariantLabel(viewProduct)}</h3>
                  {viewProduct.make && <p className="text-sm tt-muted">{viewProduct.make}</p>}
                  <div className="mt-1">{getStatusBadge(viewProduct.status)}</div>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3 text-sm">
                <div><span className="tt-muted">{t.products.sku}:</span> <span className="font-medium tt-mono">{viewProduct.sku}</span></div>
                <div><span className="tt-muted">{t.products.barcode}:</span> <span className="font-medium tt-mono">{viewProduct.barcode || '—'}</span></div>
                <div><span className="tt-muted">{copy('Average buying cost')}:</span> <span className="font-medium tt-tabular">{formatUnitCost(viewProduct.cost_price * (viewProduct.stock_unit === 'half-yard' ? 2 : 1))}</span></div>
                <div><span className="tt-muted">{t.products.selling_price}:</span> <span className="font-semibold tt-tabular" style={{ color: 'var(--c-success)' }}>{formatCurrency(viewProduct.selling_price * (viewProduct.stock_unit === 'half-yard' ? 2 : 1))}</span></div>
                <div><span className="tt-muted">{t.products.margin}:</span> <span className="font-medium tt-tabular">
                  {viewProduct.selling_price > 0 ? Math.round(((viewProduct.selling_price - viewProduct.cost_price) / viewProduct.selling_price) * 100) : 0}%
                </span></div>
                <div><span className="tt-muted">{t.products.added}:</span> <span className="font-medium">{formatDate(viewProduct.created_at)}</span></div>
              </div>
              <div className="space-y-2 rounded-lg border border-border p-3">
                <div className="flex items-center justify-between gap-3"><p className="font-medium">{copy('Stock by location')}</p><Badge variant={lowStock(viewProduct) ? 'warning' : 'success'}>{displayStockQuantity(viewProduct.stock_unit, totalStock(viewProduct))} {displayStockUnit(viewProduct.stock_unit)}</Badge></div>
                {stockRows(viewProduct).length ? stockRows(viewProduct).map(row => (
                  <div key={row.id} className="flex min-h-11 items-center justify-between border-t border-border pt-2 text-sm">
                    <span>{row.warehouse?.name || copy('Location')}</span>
                    <span className={Number(row.quantity) <= Number(row.min_stock_level ?? 5) ? 'font-semibold text-[var(--c-warn)]' : 'font-semibold'}>{displayStockQuantity(viewProduct.stock_unit, row.quantity)} {displayStockUnit(viewProduct.stock_unit)}</span>
                  </div>
                )) : <p className="text-sm text-muted-foreground">{copy('No stock recorded at any location.')}</p>}
                {canManageStock && <Button type="button" variant="outline" className="min-h-11 w-full" onClick={() => { setViewProduct(null); openAdjustment(viewProduct); }}><SlidersHorizontal className="h-4 w-4" />{t.inventory.adjust_stock}</Button>}
              </div>
              <div className="space-y-2 rounded-lg border border-border p-3">
                <p className="font-medium">{copy('Buying cost history')}</p>
                <p className="text-xs text-muted-foreground">{copy('Each receipt updates the average buying cost. Earlier sales keep the cost recorded when they happened.')}</p>
                {isOffline() ? <p className="text-sm text-muted-foreground">{copy('Reconnect to view purchase cost history.')}</p>
                  : historyLoading ? <p className="text-sm text-muted-foreground">{copy('Loading history...')}</p>
                  : historyError ? <p className="text-sm text-destructive">{copy('Could not load purchase cost history.')}</p>
                  : costHistory.length === 0 ? <p className="text-sm text-muted-foreground">{copy('No stock purchases recorded yet.')}</p>
                  : <div className="max-h-64 space-y-2 overflow-y-auto">{costHistory.map(entry => (
                    <div key={entry.id} className="border-t border-border pt-2 text-sm">
                      <div className="flex justify-between gap-2"><span>{formatDate(entry.created_at)} · {entry.source_type === 'purchase_order' ? copy('Purchase order') : copy('Stock purchase')}</span><span>{entry.received_quantity} {copy(viewProduct.stock_unit || 'piece')} × {formatUnitCost(entry.unit_cost)}</span></div>
                      <p className="text-xs text-muted-foreground">{copy('Average cost')}: {formatUnitCost(entry.previous_average_cost)} → {formatUnitCost(entry.new_average_cost)} · {copy('Previous stock')}: {entry.previous_stock}</p>
                      {entry.expiry_date && <p className="text-xs font-medium">{copy('Delivery expiry')}: {entry.expiry_date}{entry.batch_number ? ` · ${entry.batch_number}` : ''}{entry.expiry_date < new Date().toISOString().slice(0, 10) ? ` · ${copy('Expired date')}` : ''}</p>}
                    </div>
                  ))}</div>}
              </div>
              {viewProduct.description && (
                <div>
                  <p className="text-sm tt-muted">{t.products.description}</p>
                  <p className="text-sm mt-1">{viewProduct.description}</p>
                </div>
              )}
            </div>
          </DialogContent>
        </Dialog>
      )}

      <Dialog open={!!adjustProduct} onOpenChange={open => { if (!open) setAdjustProduct(null); }}>
        <DialogContent>
          <DialogHeader><DialogTitle>{t.inventory.adjust_stock}</DialogTitle></DialogHeader>
          {adjustProduct && <div className="space-y-4">
            <p className="font-medium">{productVariantLabel(adjustProduct)}</p>
            <div className="space-y-2"><Label>{copy('Location')}</Label><Select value={adjustWarehouse} onValueChange={value => { setAdjustWarehouse(value); setAdjustQuantity(String(displayStockQuantity(adjustProduct.stock_unit, stockRows(adjustProduct).find(row => row.warehouse_id === value)?.quantity ?? 0))); }}><SelectTrigger><SelectValue placeholder={copy('Choose a location')} /></SelectTrigger><SelectContent>{warehouses.map(warehouse => <SelectItem key={warehouse.id} value={warehouse.id}>{warehouse.name}</SelectItem>)}</SelectContent></Select></div>
            <div className="space-y-2"><Label>New quantity ({displayStockUnit(adjustProduct.stock_unit)})</Label><Input type="number" min="0" step={adjustProduct.stock_unit === 'half-yard' ? '0.5' : '1'} value={adjustQuantity} onChange={event => setAdjustQuantity(event.target.value)} /></div>
            {(toStoredStockQuantity(adjustProduct.stock_unit, Number(adjustQuantity)) ?? 0) > Number(stockRows(adjustProduct).find(row => row.warehouse_id === adjustWarehouse)?.quantity ?? 0) &&
              <div className="space-y-2"><Label>{copy('Buying cost per unit for added stock')}</Label><Input type="number" min="0" step="0.01" value={adjustBuyingCost} onChange={event => setAdjustBuyingCost(event.target.value)} placeholder="0.00" /><Label htmlFor="product-stock-expiry">{copy('Expiry date for this delivery (optional)')}</Label><Input id="product-stock-expiry" type="date" value={adjustExpiryDate} onChange={event => setAdjustExpiryDate(event.target.value)} /><Label htmlFor="product-stock-batch">{copy('Batch or lot number (optional)')}</Label><Input id="product-stock-batch" maxLength={100} value={adjustBatchNumber} onChange={event => setAdjustBatchNumber(event.target.value)} /><p className="text-xs text-muted-foreground">{copy('This records the delivery expiry. Ordinary POS does not yet track how many items remain in each batch.')}</p></div>}
            <div className="space-y-2"><Label>Reason (optional)</Label><Textarea value={adjustReason} onChange={event => setAdjustReason(event.target.value)} /></div>
            <p className="text-sm text-muted-foreground">Current stock at this location: {displayStockQuantity(adjustProduct.stock_unit, stockRows(adjustProduct).find(row => row.warehouse_id === adjustWarehouse)?.quantity ?? 0)} {displayStockUnit(adjustProduct.stock_unit)}</p>
            <Button className="min-h-11 w-full" disabled={!adjustWarehouse || adjustQuantity === '' || adjustMutation.isPending} onClick={submitAdjustment}>Save quantity</Button>
          </div>}
        </DialogContent>
      </Dialog>
    </div>
  );
}
