'use client';
import { TranslatedText, useCopy } from '@/i18n/text';


import { withTimeout, AUTH_CHECK_TIMEOUT_MS } from "@/lib/utils/timeout";
import React, { useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { toast } from 'sonner';
import { Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { ImageUpload } from './image-upload';
import { productSchema } from '@/lib/validations';
import { createClient } from '@/lib/supabase/client';
import { createAuditEntry } from '@/lib/utils/client-audit';
import { canAddProduct, productLimitMessage, resolveSubscriptionPlan } from '@/lib/subscriptions/plan-limits';
import type { Product } from '@/types';
import type { z } from 'zod';
import type { CodeMatch } from '@/lib/products/lookup-code';
import { useOrganization } from '@/components/shared/organization-provider';
import { industryProfile, type StockUnit } from '@/lib/industries';
import { generateId } from '@/lib/utils/id';
import { adjustProductStock } from '@/lib/inventory/adjust-stock';
import { receiveStockAtCost } from '@/lib/inventory/receive-stock';
import { displayStockQuantity, displayStockUnit, displayUnitPrice, productSaveErrorMessage, productUnitChangeError, toStoredStockQuantity, toStoredUnitPrice, visibleStockUnits } from '@/lib/inventory/yard-units';
import { addToSyncQueue, getAllFromOfflineDB, getDB, saveToOfflineDB } from '@/lib/offline/db';
import { isOffline } from '@/lib/utils/network';
import { useAuthStore } from '@/store';

type ProductFormData = z.infer<typeof productSchema>;

function automaticProductCode(id: string): string {
  const hex = id.replace(/-/gu, '');
  if (!/^[0-9a-f]{32}$/iu.test(hex)) return `AUTO-${id}`;
  const bytes = Array.from({ length: 16 }, (_, index) =>
    String.fromCharCode(Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16)),
  ).join('');
  return `AUTO-${btoa(bytes).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '')}`;
}

interface ProductFormProps {
  product?: Product | null;
  categories: Array<{ id: string; name: string }>;
  onSuccess: () => void;
  onCancel: () => void;
}

export function ProductForm({ product: initialProduct, categories, onSuccess, onCancel }: ProductFormProps) {
  const copy = useCopy();
  const { industry, organization } = useOrganization();
  const workflow = industryProfile(industry);
  const [scannedProduct, setScannedProduct] = useState<CodeMatch | null>(null);
  const [cachedMatch, setCachedMatch] = useState(false);
  const product = scannedProduct ?? initialProduct;
  const [isLoading, setIsLoading] = useState(false);
  const [pendingOpeningStock, setPendingOpeningStock] = useState<{
    productId: string;
    organizationId: string;
    warehouseId: string;
    quantity: number;
    error: string;
  } | null>(null);
  const [quantity, setQuantity] = useState('0');
  const [warehouseId, setWarehouseId] = useState('');
  const [warehouses, setWarehouses] = useState<Array<{ id: string; name: string }>>([]);
  const [stockRows, setStockRows] = useState<Array<{ id: string; warehouse_id: string; quantity: number }>>([]);
  const [showMore, setShowMore] = useState(false);
  React.useEffect(() => {
    let active = true;
    if (isOffline()) {
      void getAllFromOfflineDB<{ id: string; name: string }>('warehouses').then(async rows => {
        if (!active) return;
        setWarehouses(rows);
        setWarehouseId(current => current || rows[0]?.id || '');
        if (product?.id) {
          const balances = (await getAllFromOfflineDB<{ id: string; product_id: string; warehouse_id: string; quantity: number }>('inventory')).filter(row => row.product_id === product.id);
          if (!active) return;
          setStockRows(balances);
          setQuantity(String(displayStockQuantity(product.stock_unit, balances.find(row => row.warehouse_id === rows[0]?.id)?.quantity ?? 0)));
        }
      });
      return () => { active = false; };
    }
    void createClient().from('warehouses').select('id,name').order('name').then(async ({ data }) => {
      if (!active) return;
      const rows = data || [];
      setWarehouses(rows);
      setWarehouseId(current => current || rows[0]?.id || '');
      if (product?.id) {
        const { data: inventory } = await createClient().from('inventory').select('id,warehouse_id,quantity').eq('product_id', product.id);
        if (!active) return;
        const balances = inventory || [];
        setStockRows(balances);
        setQuantity(String(displayStockQuantity(product.stock_unit, balances.find(row => row.warehouse_id === rows[0]?.id)?.quantity ?? 0)));
      }
    });
    return () => { active = false; };
  }, [product?.id]);
  const [imageUrl, setImageUrl] = useState<string | null>(product?.image_url ?? null);
  const [createdCategories, setCreatedCategories] = useState<Array<{ id: string; name: string }>>([]);
  const [isAddingCategory, setIsAddingCategory] = useState(false);
  const [categoryName, setCategoryName] = useState('');
  const [isSavingCategory, setIsSavingCategory] = useState(false);
  const availableCategories = [...categories, ...createdCategories.filter(created => !categories.some(category => category.id === created.id))];

  const {
    register,
    handleSubmit,
    setValue,
    reset,
    watch,
    formState: { errors },
  } = useForm<ProductFormData>({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    resolver: zodResolver(productSchema) as any,
    defaultValues: {
      stock_unit: (product?.stock_unit as StockUnit) || 'piece',
      variant_size: product?.variant_size || '',
      variant_colour: product?.variant_colour || '',
      model: product?.model || '',
      name: product?.name || '',
      make: product?.make || '',
      description: product?.description || '',
      sku: product?.sku || '',
      units_per_pack: product?.units_per_pack || 1,
      barcode: product?.barcode || '',
      selling_price: displayUnitPrice(product?.stock_unit, product?.selling_price || 0),
      cost_price: displayUnitPrice(product?.stock_unit, product?.cost_price || 0),
      category_id: product?.category_id || null,
      status: (product?.status as ProductFormData['status']) || 'active',
    },
  });

  const addCategory = async () => {
    const name = categoryName.trim();
    const orgId = organization?.id || useAuthStore.getState().user?.organization_id;
    if (!name || !orgId) return;
    const normalizedName = name.replace(/\s+/gu, ' ').toLocaleLowerCase();
    const existing = [...categories, ...createdCategories].find(category =>
      category.name.trim().replace(/\s+/gu, ' ').toLocaleLowerCase() === normalizedName);
    if (existing) {
      setValue('category_id', existing.id, { shouldDirty: true });
      setIsAddingCategory(false);
      toast.info('This category already exists. It has been selected.');
      return;
    }
    setIsSavingCategory(true);
    try {
      let data!: { id: string; name: string };
      const queueCategory = async () => {
        data = { id: generateId(), name };
        const record = { ...data, organization_id: orgId, description: null, color: null, created_at: new Date().toISOString() };
        await saveToOfflineDB('categories', [record]);
        await addToSyncQueue('categories', 'INSERT', data.id, record);
      };
      if (isOffline()) {
        await queueCategory();
      } else {
        try {
          const result = await withTimeout(Promise.resolve(createClient().from('categories').insert({ organization_id: orgId, name }).select('id,name').single()), 15000);
          if (result.error) throw result.error;
          data = result.data;
        } catch (error) {
          if (!(error instanceof TypeError) && !(error instanceof Error && /timed out|failed to fetch|fetch failed/i.test(error.message))) throw error;
          await queueCategory();
        }
      }
      setCreatedCategories(current => [...current, data]);
      setValue('category_id', data.id, { shouldDirty: true });
      setCategoryName('');
      setIsAddingCategory(false);
      toast.success(copy('Category created'));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : copy('Could not create category'));
    } finally {
      setIsSavingCategory(false);
    }
  };

  const onSubmit = async (data: ProductFormData) => {
    if (pendingOpeningStock) return;
    if (cachedMatch) {
      toast.error('This is a cached product. Reconnect and look up the code again before saving.');
      return;
    }
    const unitChangeError = productUnitChangeError(product?.stock_unit, data.stock_unit, isOffline());
    if (unitChangeError) return toast.error(unitChangeError);
    setIsLoading(true);
    try {
      const unitCost = toStoredUnitPrice(data.stock_unit, data.cost_price);
      const unitSellingPrice = toStoredUnitPrice(data.stock_unit, data.selling_price);
      if (unitCost === null || unitSellingPrice === null)
        throw new Error(data.stock_unit === 'half-yard'
          ? 'The per-yard price must divide exactly into two half-yard prices in kobo.'
          : 'Enter a valid price in naira and kobo.');
      const openingQuantity = toStoredStockQuantity(data.stock_unit, Number(quantity));
      if (openingQuantity === null) throw new Error(data.stock_unit === 'half-yard' ? 'Enter a whole or half yard, such as 1, 1.5 or 3.5.' : 'Enter a valid whole-number quantity.');
      const stockRow = stockRows.find(row => row.warehouse_id === warehouseId);
      const stockChange = openingQuantity - (stockRow?.quantity ?? 0);
      const receivingExistingStock = Boolean(product?.id && stockChange > 0);
      let offline = isOffline() || Boolean(imageUrl?.startsWith('offline-image:'));
      const supabase = createClient();
      let user = useAuthStore.getState().user;
      if (!offline) {
        try { user = (await withTimeout(supabase.auth.getUser(), AUTH_CHECK_TIMEOUT_MS)).data.user as typeof user; }
        catch { offline = true; }
      }
      if (!user) throw new Error('Not authenticated');
      if ((openingQuantity > 0 || product?.id || user.role === 'admin') && !warehouseId) throw new Error('Choose a stock location first.');

      const { data: profile } = offline ? { data: null } : await withTimeout(Promise.resolve(supabase
        .from('users')
        .select('organization_id')
        .eq('id', user.id)
        .single()), 5000).catch(() => ({ data: null }));

      const orgId = profile?.organization_id ?? organization?.id ?? '';
      if (!orgId) throw new Error('No business is selected.');

      // Enforce the legacy no-cost plan's max_products ceiling (and any other
      // tier's cap) before creating a NEW product. Updates to existing
      // products are never blocked. Fails open if subscription data is
      // unavailable (offline-first: never block on a transient fetch).
      if (!offline && !product?.id && orgId) {
        try {
          const [{ data: subscription }, { data: allPlans }, { count: productCount }] =
            await Promise.all([
              supabase
                .from('subscriptions')
                .select('id, plan_id, status')
                .eq('organization_id', orgId)
                .order('created_at', { ascending: false })
                .limit(1)
                .maybeSingle(),
              supabase.from('subscription_plans').select('*'),
              supabase
                .from('products')
                .select('id', { count: 'exact', head: true })
                .eq('organization_id', orgId)
                .is('merged_into', null),
            ]);

          const plan = resolveSubscriptionPlan(
            subscription as { id: string; plan_id: string; status: string } | null,
            (allPlans as unknown as Array<{
              id: string;
              name: string;
              max_cashiers: number;
              max_products: number | null;
              max_warehouses: number | null;
              features: string[];
              is_active?: boolean;
            }>) || [],
          );

          if (plan && !canAddProduct(productCount ?? 0, plan)) {
            toast.error(productLimitMessage(plan.max_products as number));
            setIsLoading(false);
            return;
          }
        } catch {
          // Fail open: never block product creation on a limit-check error.
        }
      }

      const id = product?.id || generateId();
      const payload = {
        stock_unit: data.stock_unit,
        variant_size: data.variant_size || null,
        variant_colour: data.variant_colour || null,
        model: data.model || null,
        name: data.name,
        make: data.make || null,
        description: data.description || null,
        sku: data.sku?.trim() || product?.sku || automaticProductCode(id),
        units_per_pack: data.units_per_pack,
        barcode: data.barcode || null,
        selling_price: unitSellingPrice,
        cost_price: receivingExistingStock ? product!.cost_price : unitCost,
        category_id: data.category_id || null,
        supplier_id: product?.supplier_id || null,
        status: data.status,
        organization_id: orgId,
        created_by: product?.created_by || user.id,
        image_url: imageUrl || null,
      };

      const retireMissingPhoto = async () => {
        if (!product) return;
        const imageId = imageUrl?.startsWith('offline-image:') ? imageUrl.slice('offline-image:'.length) : null;
        const photoRemoved = !imageUrl && Boolean(product.image_url);
        const db = imageId || photoRemoved || imageUrl ? await getDB() : null;
        const replacementAvailable = imageId
          ? Boolean(await db?.get('pending_product_images', imageId))
          : Boolean(imageUrl);
        if (!replacementAvailable && !photoRemoved) return;
        if (!db) return;
        const failed = await db.getAllFromIndex('sync_queue', 'by-status', 'failed');
        for (const entry of failed) {
          if (entry.table_name !== 'product_images' || entry.payload.product_id !== id) continue;
          if (await db.get('pending_product_images', entry.record_id)) continue;
          await db.delete('sync_queue', entry.id);
        }
      };
      const saveOffline = async () => {
        const offlineUnitError = productUnitChangeError(product?.stock_unit, data.stock_unit, true);
        if (offlineUnitError) throw new Error(offlineUnitError);
        const now = new Date().toISOString();
        const imageId = imageUrl?.startsWith('offline-image:') ? imageUrl.slice('offline-image:'.length) : null;
        const serverPayload = { ...payload, id, image_url: imageId ? null : payload.image_url, updated_at: now, ...(!product ? { created_at: now } : {}) };
        await saveToOfflineDB('products', [{ ...serverPayload, image_url: imageUrl || null }]);
        await addToSyncQueue('products', product ? 'UPDATE' : 'INSERT', id, serverPayload);
        if (imageId) await addToSyncQueue('product_images', 'INSERT', imageId, { product_id: id });
        if (!product && warehouseId && openingQuantity === 0) {
          const inventoryId = generateId();
          const row = { id: inventoryId, organization_id: orgId, product_id: id, warehouse_id: warehouseId, quantity: 0, min_stock_level: 5, updated_at: now };
          await saveToOfflineDB('inventory', [row]);
          await addToSyncQueue('inventory', 'INSERT', inventoryId, row);
        }
        if (stockChange && warehouseId) {
          if (receivingExistingStock) await receiveStockAtCost({ organization_id: orgId, product_id: id,
            warehouse_id: warehouseId, quantity: stockChange, unit_cost: unitCost,
            notes: 'Stock received from product form' }, { forceOffline: true });
          else await adjustProductStock({ organization_id: orgId, user_id: user.id, product_id: id,
            warehouse_id: warehouseId, inventory_id: stockRow?.id, current_quantity: stockRow?.quantity ?? 0,
            quantity_change: stockChange, reason: product ? 'Quantity updated from product form' : 'Opening stock' });
        }
        await retireMissingPhoto();
        toast.success('Saved on this device. Product, photo and stock will upload when you reconnect.');
        onSuccess();
      };
      if (offline) return await saveOffline();

      if (product?.id) {
        let result;
        try { result = await withTimeout(Promise.resolve(supabase
          .from('products')
          .update({ ...payload, updated_at: new Date().toISOString() })
          .eq('id', product.id)), 5000); }
        catch (error) { if (error instanceof TypeError || (error instanceof Error && /timed out|fetch failed|failed to fetch/i.test(error.message))) return await saveOffline(); throw error; }
        const { error } = result;
        if (error && /fetch failed|failed to fetch/i.test(error.message)) return await saveOffline();
        if (error) throw error;

        if (stockChange > 0) await receiveStockAtCost({ organization_id: orgId, product_id: product.id,
          warehouse_id: warehouseId, quantity: stockChange, unit_cost: unitCost,
          notes: 'Stock received from product form' });
        else if (stockChange < 0) await adjustProductStock({ organization_id: orgId, user_id: user.id, product_id: product.id,
          warehouse_id: warehouseId, inventory_id: stockRow?.id, current_quantity: stockRow?.quantity ?? 0,
          quantity_change: stockChange, reason: 'Quantity updated from product form' });

        await createAuditEntry({
          organization_id: orgId,
          user_id: user.id,
          action: 'UPDATE_PRODUCT',
          resource_type: 'product',
          resource_id: product.id,
          old_values: {
            name: product.name,
            selling_price: product.selling_price,
            status: product.status,
            image_url: product.image_url,
          },
          new_values: {
            name: data.name,
            selling_price: unitSellingPrice,
            status: data.status,
            image_url: imageUrl,
          },
        });

        await retireMissingPhoto();

        toast.success('Product updated successfully');
      } else {
        let result;
        try { result = await withTimeout(Promise.resolve(supabase
          .from('products')
          .insert({ ...payload, id })), 5000); }
        catch (error) { if (error instanceof TypeError || (error instanceof Error && /timed out|fetch failed|failed to fetch/i.test(error.message))) return await saveOffline(); throw error; }
        const { error } = result;
        if (error && /fetch failed|failed to fetch/i.test(error.message)) return await saveOffline();
        if (error) throw error;
        await createAuditEntry({
          organization_id: orgId,
          user_id: user.id,
          action: 'CREATE_PRODUCT',
          resource_type: 'product',
          resource_id: id,
          new_values: { ...data, image_url: imageUrl },
        });
        if (warehouseId) {
          try {
            const { error: stockError } = await supabase.from('inventory').insert({
              organization_id: orgId, product_id: id, warehouse_id: warehouseId,
              quantity: openingQuantity, min_stock_level: 5,
            });
            if (stockError) throw stockError;
          } catch (stockError) {
            setPendingOpeningStock({
              productId: id,
              organizationId: orgId,
              warehouseId,
              quantity: openingQuantity,
              error: productSaveErrorMessage(stockError),
            });
            return;
          }
        }

        toast.success('Product created successfully');
      }

      onSuccess();
    } catch (err) {
      toast.error(productSaveErrorMessage(err));
    } finally {
      setIsLoading(false);
    }
  };

  const retryOpeningStock = async () => {
    if (!pendingOpeningStock || isLoading) return;
    setIsLoading(true);
    try {
      const { error } = await createClient().from('inventory').insert({
        organization_id: pendingOpeningStock.organizationId,
        product_id: pendingOpeningStock.productId,
        warehouse_id: pendingOpeningStock.warehouseId,
        quantity: pendingOpeningStock.quantity,
        min_stock_level: 5,
      });
      if (error) {
        // The first request may have committed even if its response was lost.
        // A matching row for this newly-created product makes retry idempotent.
        const { data: savedStock, error: lookupError } = await createClient()
          .from('inventory')
          .select('quantity')
          .eq('product_id', pendingOpeningStock.productId)
          .eq('warehouse_id', pendingOpeningStock.warehouseId)
          .maybeSingle();
        if (lookupError || savedStock?.quantity !== pendingOpeningStock.quantity) throw error;
      }
      toast.success('Product and opening stock saved successfully');
      setPendingOpeningStock(null);
      onSuccess();
    } catch (error) {
      setPendingOpeningStock(current => current ? {
        ...current,
        error: productSaveErrorMessage(error),
      } : current);
    } finally {
      setIsLoading(false);
    }
  };

  if (pendingOpeningStock) {
    return (
      <section className="space-y-4" aria-labelledby="opening-stock-save-title">
        <div role="alert" className="space-y-2 rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm">
          <h3 id="opening-stock-save-title" className="font-semibold">Product saved; opening stock still needs saving</h3>
          <p>The product is in your catalogue. Its starting quantity of {displayStockQuantity(watch('stock_unit'), pendingOpeningStock.quantity)} {displayStockUnit(watch('stock_unit'))} has not been confirmed at this location.</p>
          <p className="text-muted-foreground">{pendingOpeningStock.error}</p>
        </div>
        <div className="flex flex-col-reverse gap-3 sm:flex-row">
          <Button type="button" variant="outline" className="min-h-11 flex-1" onClick={onSuccess} disabled={isLoading}>
            Finish later
          </Button>
          <Button type="button" className="min-h-11 flex-1" onClick={() => void retryOpeningStock()} disabled={isLoading}>
            {isLoading && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            Try saving stock again
          </Button>
        </div>
      </section>
    );
  }

  return (
    <form onSubmit={handleSubmit(onSubmit as Parameters<typeof handleSubmit>[0])} className="space-y-4">
      {/* Image Upload */}
      <div className="space-y-2">
        <Label><TranslatedText text={"Product Image"} /></Label>
        <ImageUpload
          currentImageUrl={imageUrl}
          productId={product?.id}
          onImageUploaded={(url) => setImageUrl(url)}
          onImageRemoved={() => setImageUrl(null)}
          onProductMatched={(match, cached) => {
            setScannedProduct(match);
            setCachedMatch(cached);
            setImageUrl(match.image_url ?? null);
            reset({ stock_unit:(match.stock_unit as StockUnit)||'piece',variant_size:match.variant_size||'',variant_colour:match.variant_colour||'',model:match.model||'',name: match.name, make: match.make || '', description: match.description || '', sku: match.sku, units_per_pack:match.units_per_pack||1, barcode: match.barcode || '', selling_price: displayUnitPrice(match.stock_unit, match.selling_price), cost_price: displayUnitPrice(match.stock_unit, match.cost_price), category_id: match.category_id || null, status: match.status as ProductFormData['status'] });
          }}
          onCodeSelected={code => setValue('barcode', code, { shouldDirty: true })}
        />
        {scannedProduct && <p role="status" className="text-sm tt-muted"><TranslatedText text={"Editing existing product:"} />{" "}{scannedProduct.name}.{cachedMatch && ' Cached preview only — reconnect and look up the code again before saving.'}</p>}
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="space-y-2">
          <Label htmlFor="name">{copy(workflow.productLabel)} *</Label>
          <Input
            id="name"
            {...register('name')}
            error={errors.name?.message}
            placeholder={copy(workflow.example)}
          />
        </div>
        <div className={showMore ? 'space-y-2' : 'hidden'}>
          <Label htmlFor="make"><TranslatedText text={"Make / Brand"} /></Label>
          <Input id="make" {...register('make')} placeholder={copy("e.g., Samsung, Nike")} />
        </div>
      </div>

      <div className={showMore ? 'space-y-2' : 'hidden'}>
        <Label htmlFor="stock_unit">{copy('Selling unit')}</Label>
        <select id="stock_unit" {...register('stock_unit')} className="min-h-11 w-full rounded-lg border border-input bg-background px-3 py-2">
          {visibleStockUnits(workflow.units, product?.stock_unit || watch('stock_unit') || 'piece')
            .map(unit=><option key={unit} value={unit}>{unit === 'half-yard' || unit === 'yard' ? 'Yards' : copy(unit)}</option>)}
        </select>
        <p className="text-xs text-muted-foreground">{watch('stock_unit') === 'half-yard'
          ? 'Enter yards as 0.5, 1, 1.5, 2 and so on.'
          : copy('Stock quantities and prices use this unit. Use whole units; use g, mL or cm for smaller quantities.')}</p>
        {watch('stock_unit') === 'half-yard' && <p className="text-xs text-muted-foreground">Enter stock as 0.5, 1, 1.5 yards and so on. Enter buying and selling prices per full yard.</p>}
        <p className="text-xs text-muted-foreground">{copy('Create a separate SKU for every size, colour, model or pack size you stock.')}</p>
      </div>
      {showMore && (workflow.variant || product?.variant_size || product?.variant_colour) && <div className="grid grid-cols-2 gap-4">
        <div><Label htmlFor="variant_size">{copy('Size')}</Label><Input id="variant_size" {...register('variant_size')} maxLength={60}/></div>
        <div><Label htmlFor="variant_colour">{copy('Colour')}</Label><Input id="variant_colour" {...register('variant_colour')} maxLength={60}/></div>
      </div>}
      {showMore && (workflow.model || product?.model) && <div><Label htmlFor="model">{copy('Model / specification')}</Label><Input id="model" {...register('model')} maxLength={100}/></div>}
      <div className={showMore ? 'space-y-2' : 'hidden'}>
        <Label htmlFor="description"><TranslatedText text={"Description"} /></Label>
        <Textarea
          id="description"
          {...register('description')}
          rows={2}
          placeholder={copy("Optional product description")}
        />
      </div>

      <div className={showMore ? 'grid grid-cols-1 sm:grid-cols-2 gap-4' : 'hidden'}>
        <div className="space-y-2">
          <Label htmlFor="sku">Product code (optional)</Label>
          <Input id="sku" {...register('sku')} placeholder="Generated automatically" error={errors.sku?.message} />
        </div>
        <div className="space-y-2">
          <Label htmlFor="barcode"><TranslatedText text={"Barcode"} /></Label>
          <Input id="barcode" {...register('barcode')} placeholder="1234567890123" />
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="space-y-2">
          <Label htmlFor="cost_price">{copy(product?.id && (toStoredStockQuantity(watch('stock_unit'), Number(quantity)) ?? 0) > Number(stockRows.find(row => row.warehouse_id === warehouseId)?.quantity ?? 0)
            ? 'Buying cost per unit for the new stock *' : 'Cost price per unit *')}</Label>
          <Input
            id="cost_price"
            type="number"
            step="0.01"
            min="0"
            {...register('cost_price')}
            error={errors.cost_price?.message}
          />
          {product?.id && (toStoredStockQuantity(watch('stock_unit'), Number(quantity)) ?? 0) > Number(stockRows.find(row => row.warehouse_id === warehouseId)?.quantity ?? 0) &&
            <p className="text-xs text-muted-foreground">{copy('Enter what you paid for the added units. Trackasuwa will calculate the new average and record it in this product’s history.')}</p>}
        </div>
        <div className="space-y-2">
          <Label htmlFor="selling_price"><TranslatedText text={"Selling Price (₦) *"} /></Label>
          <Input
            id="selling_price"
            type="number"
            step="0.01"
            min="0"
            {...register('selling_price')}
            error={errors.selling_price?.message}
          />
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="space-y-2">
          <Label><TranslatedText text={"Category"} /></Label>
          <select aria-label={copy('Category')} className="min-h-11 w-full rounded-lg border border-input bg-background px-3" value={watch('category_id') ?? ''} onChange={event => setValue('category_id', event.target.value || null, { shouldDirty: true })}>
            <option value="">No category</option>
            {availableCategories.map(cat => <option key={cat.id} value={cat.id}>{cat.name}</option>)}
          </select>
          {!isAddingCategory && <Button type="button" variant="outline" size="sm" className="min-h-11" onClick={() => setIsAddingCategory(true)}>{copy('Add category')}</Button>}
          {isAddingCategory && (
            <div className="flex flex-col gap-2 rounded-lg border border-border bg-muted/30 p-3 sm:flex-row">
              <Input aria-label={copy('Category name')} value={categoryName} onChange={event => setCategoryName(event.target.value)} maxLength={100} autoFocus />
              <Button type="button" className="min-h-11 shrink-0" disabled={!categoryName.trim() || isSavingCategory || !(organization?.id || useAuthStore.getState().user?.organization_id)} onClick={() => void addCategory()}>
                {isSavingCategory && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}{copy('Save category')}
              </Button>
            </div>
          )}
        </div>
        <div className={showMore ? 'space-y-2' : 'hidden'}>
          <Label><TranslatedText text={"Status"} /></Label>
          <Select
            value={watch('status')}
            onValueChange={(val) => setValue('status', val as ProductFormData['status'])}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="active"><TranslatedText text={"Active"} /></SelectItem>
              <SelectItem value="inactive"><TranslatedText text={"Inactive"} /></SelectItem>
              <SelectItem value="discontinued"><TranslatedText text={"Discontinued"} /></SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>

      <section aria-labelledby="product-stock-title" className="space-y-3 rounded-lg border border-border p-4">
        <div>
          <h3 id="product-stock-title" className="font-semibold">Stock and packs</h3>
          <p className="text-sm text-muted-foreground">Set the quantity for this location. Include items inside packs.</p>
        </div>
        <div><Label htmlFor="units_per_pack">Number of {watch('stock_unit') === 'half-yard' ? 'half-yard' : watch('stock_unit') || 'piece'} units in one full pack</Label><Input id="units_per_pack" type="number" min="1" step="1" {...register('units_per_pack')} error={errors.units_per_pack?.message} /><p className="text-xs text-muted-foreground">If you do not sell packs, enter 1.</p></div>
        <div><Label htmlFor="opening-quantity">{product ? 'Current stock at this location' : 'Opening stock at this location'} ({watch('stock_unit') === 'half-yard' ? 'yards' : watch('stock_unit') || 'piece'})</Label><Input id="opening-quantity" type="number" min="0" step={watch('stock_unit') === 'half-yard' ? '0.5' : '1'} value={quantity} onChange={event => setQuantity(event.target.value)} /><p className="text-xs text-muted-foreground">{watch('stock_unit') === 'half-yard' ? 'Use 0.5 for half a yard.' : 'Enter a whole number.'}</p></div>
        {warehouses.length > 1 && <div><Label htmlFor="opening-location">Stock location</Label><select id="opening-location" className="min-h-11 w-full rounded-lg border border-input bg-background px-3" value={warehouseId} onChange={event => { setWarehouseId(event.target.value); setQuantity(String(displayStockQuantity(watch('stock_unit'), stockRows.find(row => row.warehouse_id === event.target.value)?.quantity ?? 0))); }}>{warehouses.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select></div>}
      </section>
      <button type="button" className="text-sm font-medium text-primary underline" onClick={() => setShowMore(value => !value)}>{showMore ? 'Hide optional details' : 'More details (category, barcode, image)'}</button>
      <div className="flex gap-3 pt-2">
        <Button type="button" variant="outline" onClick={onCancel} className="flex-1"><TranslatedText text={"Cancel"} /></Button>
        <Button type="submit" className="flex-1" disabled={isLoading || cachedMatch}>
          {isLoading && <Loader2 className="h-4 w-4 animate-spin mr-2" />}
          <TranslatedText text={product ? 'Update Product' : warehouseId ? 'Create Product and Stock' : 'Create Product'} />
        </Button>
      </div>
    </form>
  );
}
