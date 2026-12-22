"use client";
import { TranslatedText } from '@/i18n/text';
import { productVariantLabel } from '@/lib/industries';


import React, { useState, useRef, useCallback, useEffect, useLayoutEffect } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import {
  Search,
  ShoppingCart,
  Trash2,
  Plus,
  Minus,
  X,
  CreditCard,
  Printer,
  Package,
  Check,
  Download,
  Usb,
  Bluetooth,
  Loader2,
  Upload,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Kbd } from "@/components/ui/kbd";
import { EmptyState } from "@/components/ui/empty-state";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { createClient } from "@/lib/supabase/client";
import { formatCurrency } from "@/lib/utils/format";
import { displayStockQuantity, displayStockUnit } from '@/lib/inventory/yard-units';
import { useCartStore, useAuthStore, useOrgStore } from "@/store";
import { useI18n } from "@/i18n";
import { useCopy } from "@/i18n/text";
import type { Product, Warehouse, CartItem } from "@/types";
import Image from "next/image";
import { usePrinter } from "@/hooks/use-printer";
import {
  buildReceiptData,
  type ReceiptData,
} from "@/lib/receipt/build-receipt";
import { AccessGuard } from "@/components/shared/access-guard";
import { downloadReceiptPDF } from "@/lib/pdf/receipt-pdf";
import { Receipt } from "@/components/pos/receipt";
import { getAllFromOfflineDB, saveToOfflineDB } from "@/lib/offline/db";
import { persistOfflineSale } from "@/lib/offline/sales";
import { generateId } from "@/lib/utils/id";
import { requireOnline } from "@/lib/utils/network";
import { visibleWarehouseIds } from '@/lib/warehouses/staff-visibility';
import { listParkedCarts, parkCart, removeParkedCart, type ParkedCart } from '@/lib/pos/parked-carts';

async function cartFingerprint(items: CartItem[], subtotal: number) {
  const canonical = JSON.stringify({ subtotal: Number(subtotal.toFixed(2)), items: items.map(item => ({ product_id: item.product.id, warehouse_id: item.warehouse_id, quantity: item.quantity, unit_price: item.unit_price, discount: item.discount })).sort((a, b) => `${a.product_id}:${a.warehouse_id}`.localeCompare(`${b.product_id}:${b.warehouse_id}`)) });
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function searchProducts(query: string, warehouseId: string, categoryId: string, user: { id: string; organization_id?: string | null; role: string } | null) {
  const visibleIds = await visibleWarehouseIds(user);
  if (!warehouseId || (visibleIds && !visibleIds.has(warehouseId))) return [];
  const supabase = createClient();

  if (typeof window !== "undefined" && !navigator.onLine) {
    const [offlineProducts, offlineInventory] = await Promise.all([
      getAllFromOfflineDB<any>("products"),
      getAllFromOfflineDB<any>("inventory"),
    ]);

    const queryText = query.trim().toLowerCase();
    const inventoryByWarehouse = new Map(
      offlineInventory
        .filter((entry: any) => entry.warehouse_id === warehouseId && Number(entry.quantity) > 0)
        .map((entry: any) => [entry.product_id, entry.quantity]),
    );

    return offlineProducts
      .filter((product: any) => product?.status === "active" && Number(inventoryByWarehouse.get(product.id)) > 0 && (categoryId === 'all' || product.category_id === categoryId))
      .filter((product: any) => {
        if (!queryText) return true;
        return [product?.name, product?.sku, product?.barcode]
          .filter(Boolean)
          .some((value: string) =>
            String(value).toLowerCase().includes(queryText),
          );
      })
      .map((product: any) => ({
        ...product,
        available_quantity: inventoryByWarehouse.get(product.id) ?? 0,
      }))
      .slice(0, 20);
  }

  try {
    let q = supabase
      .from("products")
      .select(
        `
        *,
        category:categories(name),
        inventory!inventory_product_id_fkey!inner(quantity, warehouse_id)
      `,
      )
      .eq("status", "active")
      .eq("inventory.warehouse_id", warehouseId)
      .gt("inventory.quantity", 0);
    if (categoryId !== 'all') q = q.eq('category_id', categoryId);

    if (query) {
      q = q.or(
        `name.ilike.%${query}%,sku.ilike.%${query}%,barcode.eq.${query}`,
      );
    }

    const { data, error } = await q.limit(20);
    if (error) throw error;
    return (data || []).map((p: any) => ({
      ...p,
      available_quantity: p.inventory?.[0]?.quantity || 0,
    }));
  } catch {
    const [offlineProducts, offlineInventory] = await Promise.all([
      getAllFromOfflineDB<any>("products"),
      getAllFromOfflineDB<any>("inventory"),
    ]);

    const queryText = query.trim().toLowerCase();
    const inventoryByWarehouse = new Map(
      offlineInventory
        .filter((entry: any) => entry.warehouse_id === warehouseId && Number(entry.quantity) > 0)
        .map((entry: any) => [entry.product_id, entry.quantity]),
    );

    return offlineProducts
      .filter((product: any) => product?.status === "active" && Number(inventoryByWarehouse.get(product.id)) > 0 && (categoryId === 'all' || product.category_id === categoryId))
      .filter((product: any) => {
        if (!queryText) return true;
        return [product?.name, product?.sku, product?.barcode]
          .filter(Boolean)
          .some((value: string) =>
            String(value).toLowerCase().includes(queryText),
          );
      })
      .map((product: any) => ({
        ...product,
        available_quantity: inventoryByWarehouse.get(product.id) ?? 0,
      }))
      .slice(0, 20);
  }
}

async function fetchWarehouses(user: { id: string; organization_id?: string | null; role: string } | null) {
  const visibleIds = await visibleWarehouseIds(user);
  if (visibleIds?.size === 0) return [];
  const supabase = createClient();

  if (typeof window !== "undefined" && !navigator.onLine) {
    return (await getAllFromOfflineDB<Warehouse>("warehouses")).filter(row => !visibleIds || visibleIds.has(row.id));
  }

  try {
    let query = supabase
      .from("warehouses")
      .select("*")
      .order("name");
    if (visibleIds) query = query.in('id', [...visibleIds]);
    const { data } = await query;
    return (data as Warehouse[]) || [];
  } catch {
    return (await getAllFromOfflineDB<Warehouse>("warehouses")).filter(row => !visibleIds || visibleIds.has(row.id));
  }
}

async function completeSale(payload: {
  checkout_id: string;
  cashier_id: string;
  organization_id: string;
  warehouse_id: string;
  customer_name?: string;
  customer_phone?: string;
  sale_type: 'retail' | 'b2b' | 'b2c';
  credit_authorized_by?: string;
  items: Array<{
    product_id: string;
    warehouse_id: string;
    quantity: number;
    unit_price: number;
    cost_price: number;
    discount: number;
    total: number;
  }>;
  subtotal: number;
  discount: number;
  tax: number;
  total: number;
  amount_paid: number;
  change_amount: number;
  payment_method: string;
  payment_breakdown?: { cash: number; transfer: number; pos_terminal: number };
  notes?: string;
  receipt_url?: string;
  discount_authorized_by?: string;
  discount_request_id?: string;
  discount_reason?: string;
  discount_cart_hash?: string;
  discount_permission_snapshot?: Record<string, unknown>;
}) {
  const invoiceNumber = `INV-${payload.checkout_id.toUpperCase()}`;
  // Always commit locally first. A stale `navigator.onLine` state must never
  // block checkout or prevent a receipt from being available.
  const saleRecord = await persistOfflineSale({
    ...payload,
    invoice_number: invoiceNumber,
  });

  return {
    id: saleRecord.id,
    invoice_number: saleRecord.invoice_number,
    subtotal: saleRecord.subtotal,
    discount: saleRecord.discount,
    tax: saleRecord.tax,
    total: saleRecord.total,
    amount_paid: saleRecord.amount_paid,
    change_amount: saleRecord.change_amount,
    payment_method: saleRecord.payment_method,
    customer_name: payload.customer_name,
    customer_phone: payload.customer_phone,
    sale_type: payload.sale_type,
    credit_authorized_by: payload.credit_authorized_by,
    notes: payload.notes,
    receipt_url: payload.receipt_url,
    created_at: saleRecord.created_at,
  };
}

export default function POSPage() {
  return (
    <AccessGuard allow={["business_owner", "admin", "cashier"]}>
      <POSPageInner />
    </AccessGuard>
  );
}

function POSPageInner() {
  const { user } = useAuthStore();
  const { organizationName, organizationAddress, organizationPhone, currency } =
    useOrgStore();
  const { t } = useI18n();
  const copy = useCopy();
  const cart = useCartStore();
  const [mobileCartOpen, setMobileCartOpen] = useState(false);
  const cartRef = useRef<HTMLDivElement>(null);
  const cartOpenButtonRef = useRef<HTMLButtonElement>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [categoryId, setCategoryId] = useState('all');
  const [amountPaid, setAmountPaid] = useState("");
  const [splitAmounts, setSplitAmounts] = useState({ cash: '', transfer: '', pos_terminal: '' });
  const [customerName, setCustomerName] = useState("");
  const [customerPhone, setCustomerPhone] = useState("");
  const [saleType, setSaleType] = useState<'retail' | 'b2b' | 'b2c'>('retail');
  const [creditAuthorizedBy, setCreditAuthorizedBy] = useState('');
  const [notes, setNotes] = useState("");
  const [paymentReceiptUrl, setPaymentReceiptUrl] = useState("");
  const [discountInput, setDiscountInput] = useState('');
  const [discountReason, setDiscountReason] = useState('');
  const [discountRequestId, setDiscountRequestId] = useState('');
  const [discountCartHash, setDiscountCartHash] = useState('');
  const [discountStatus, setDiscountStatus] = useState<'none' | 'pending' | 'approved' | 'rejected' | 'expired'>('none');
  const [discountBusy, setDiscountBusy] = useState(false);
  const [isUploadingReceipt, setIsUploadingReceipt] = useState(false);
  const [showReceipt, setShowReceipt] = useState(false);
  const checkoutLockRef = useRef(false);
  const [checkoutLocked, setCheckoutLocked] = useState(false);
  const [lastSale, setLastSale] = useState<Record<string, unknown> | null>(
    null,
  );
  const [lastSaleItems, setLastSaleItems] = useState<CartItem[]>([]);
  const [isHydrated, setIsHydrated] = useState(false);
  const [parkedCarts, setParkedCarts] = useState<ParkedCart[]>([]);
  const cartScope = user?.organization_id && user.id ? `${user.organization_id}:${user.id}` : '';
  const searchRef = useRef<HTMLInputElement>(null);
  const printer = usePrinter();
  const [showPrinterMenu, setShowPrinterMenu] = useState(false);

  const { data: warehouses = [] } = useQuery({
    queryKey: ["warehouses-pos", user?.id],
    queryFn: () => fetchWarehouses(user),
  });
  const { data: categories = [] } = useQuery({
    queryKey: ['pos-categories', user?.organization_id],
    queryFn: async () => {
      const cached = async () => (await getAllFromOfflineDB<{ id: string; name: string; merged_into?: string | null }>('categories')).filter(row => !row.merged_into);
      if (!navigator.onLine) return cached();
      const { data, error } = await createClient().from('categories').select('id,name,merged_into').order('name');
      if (error) return cached();
      if (data?.length) await saveToOfflineDB('categories', data);
      return (data || []).filter(row => !row.merged_into);
    },
    enabled: Boolean(user?.organization_id),
  });

  const { data: creditApprovers = [] } = useQuery({
    queryKey: ["credit-approvers-pos", user?.organization_id],
    queryFn: async () => {
      const supabase = createClient();
      const { data, error } = await supabase
        .from("users")
        .select("id, full_name, role")
        .eq("organization_id", user!.organization_id)
        .in("role", ["business_owner", "admin"])
        .eq("status", "active")
        .order("full_name");
      if (error) throw error;
      return data ?? [];
    },
    enabled: !!user?.organization_id,
  });

  // Set default warehouse
  React.useEffect(() => {
    if (warehouses.length > 0 && !warehouses.some((warehouse: Warehouse) => warehouse.id === cart.warehouse_id)) {
      const main =
        warehouses.find((w: Warehouse) => w.is_main) || warehouses[0];
      cart.setWarehouse(main.id);
    }
  }, [warehouses, cart]);

  const { data: products = [], isLoading: productsLoading } = useQuery({
    queryKey: ["pos-products", user?.id, searchQuery, cart.warehouse_id, categoryId],
    queryFn: () => searchProducts(searchQuery, cart.warehouse_id, categoryId, user),
    enabled: !!cart.warehouse_id,
  });

  useLayoutEffect(() => {
    let active = true;
    if (!cartScope) {
      queueMicrotask(() => { if (active) { setIsHydrated(false); setParkedCarts([]); } });
      return () => { active = false; };
    }
    const bind = () => {
      useCartStore.getState().bindOwner(cartScope);
      queueMicrotask(() => {
        if (!active) return;
        setParkedCarts(listParkedCarts(cartScope));
        setIsHydrated(true);
      });
    };
    if (useCartStore.persist.hasHydrated()) bind();
    else {
      const unsubscribe = useCartStore.persist.onFinishHydration(bind);
      return () => { active = false; unsubscribe(); };
    }
    return () => { active = false; };
  }, [cartScope]);

  const resetDraftInputs = () => {
    setAmountPaid(''); setSplitAmounts({ cash: '', transfer: '', pos_terminal: '' });
    setCustomerName(''); setCustomerPhone(''); setSaleType('retail');
    setCreditAuthorizedBy(''); setNotes(''); setPaymentReceiptUrl('');
    setDiscountInput(''); setDiscountReason(''); setDiscountRequestId('');
    setDiscountCartHash(''); setDiscountStatus('none');
  };

  const handleParkCart = () => {
    if (!cartScope || !isHydrated || !cart.items.length || checkoutLockRef.current || checkoutLocked || showReceipt || saleMutation.isPending) return;
    try {
      const label = (customerName.trim() || cart.customer_name?.trim() || `Customer ${parkedCarts.length + 1}`).slice(0, 80);
      const saved = parkCart(cartScope, {
        label,
        cart: { items: cart.items, checkout_id: cart.ensureCheckoutId(), discount: cart.discount,
          tax_rate: cart.tax_rate, warehouse_id: cart.warehouse_id, payment_method: cart.payment_method,
          customer_name: cart.customer_name, customer_phone: cart.customer_phone, notes: cart.notes },
        input: { amountPaid, splitAmounts, customerName, customerPhone, saleType,
          creditAuthorizedBy, notes, paymentReceiptUrl, discountInput, discountReason },
      });
      setParkedCarts(current => [saved, ...current]);
      cart.clearCart(); resetDraftInputs(); setMobileCartOpen(false);
      toast.success(copy('Shopping list saved on this device'));
    } catch { toast.error(copy('Could not save this shopping list on this device')); }
  };

  const handleResumeCart = (draft: ParkedCart) => {
    if (!cartScope || !isHydrated || cart.items.length || checkoutLockRef.current || checkoutLocked || showReceipt || saleMutation.isPending) return;
    if (draft.cart.items.some(item => !item?.product?.id || item.product.organization_id !== user?.organization_id || item.warehouse_id !== draft.cart.warehouse_id)) {
      toast.error(copy('Saved list needs review before it can be opened')); return;
    }
    try {
      // Remove first so a failed device write cannot put one checkout in two carts.
      removeParkedCart(cartScope, draft.id);
      cart.restoreCart(draft.cart);
      setAmountPaid(draft.input.amountPaid || ''); setSplitAmounts(draft.input.splitAmounts || { cash: '', transfer: '', pos_terminal: '' });
      setCustomerName(draft.input.customerName || ''); setCustomerPhone(draft.input.customerPhone || '');
      setSaleType(draft.input.saleType || 'retail'); setCreditAuthorizedBy(draft.input.creditAuthorizedBy || '');
      setNotes(draft.input.notes || ''); setPaymentReceiptUrl(draft.input.paymentReceiptUrl || '');
      setDiscountInput(draft.input.discountInput || ''); setDiscountReason(draft.input.discountReason || '');
      // Approval is tied to the exact cart and may have expired while parked.
      setDiscountRequestId(''); setDiscountCartHash(''); setDiscountStatus('none');
      setParkedCarts(listParkedCarts(cartScope)); setMobileCartOpen(true);
      toast.success(copy('Shopping list reopened. Check stock and discounts before payment.'));
    } catch { toast.error(copy('Could not reopen this shopping list')); }
  };

  useEffect(() => {
    if (!mobileCartOpen) return;
    const dialog = cartRef.current;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMobileCartOpen(false);
        return;
      }
      if (event.key !== "Tab" || !dialog) return;
      const focusable = dialog.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      );
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!first || !last) {
        event.preventDefault();
      } else if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    requestAnimationFrame(() => {
      dialog?.querySelector<HTMLButtonElement>("[data-mobile-cart-close]")?.focus();
    });
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      cartOpenButtonRef.current?.focus();
    };
  }, [mobileCartOpen]);

  const saleMutation = useMutation({
    mutationFn: completeSale,
    // completeSale only writes to IndexedDB — it must run immediately even
    // while offline. React Query's default networkMode: 'online' pauses
    // mutations until the browser's 'online' event fires, which is exactly
    // what was causing checkout to hang until connectivity returned.
    networkMode: "always",
    onSuccess: (sale) => {
      setLastSale(sale);
      setShowReceipt(true);
      setMobileCartOpen(false);
      cart.clearCart();
      setAmountPaid("");
      setSplitAmounts({ cash: '', transfer: '', pos_terminal: '' });
      setCustomerName("");
      setCustomerPhone("");
      setSaleType('retail');
      setCreditAuthorizedBy('');
      setNotes("");
      setPaymentReceiptUrl("");
      setDiscountInput('');
      setDiscountReason('');
      setDiscountRequestId('');
      setDiscountCartHash('');
      setDiscountStatus('none');
      toast.success(`${t.pos.sale_completed_toast.replace("{invoice}", sale.invoice_number)} · Saved on this device; upload pending`);
    },
    onError: (err) => {
      toast.error(
        err instanceof Error ? err.message : t.pos.complete_sale_failed,
      );
    },
  });

  const handleAddToCart = useCallback(
    (product: Product & { available_quantity: number }, amount = 1) => {
      const existingItem = cart.items.find(
        (i: CartItem) => i.product.id === product.id,
      );
      const currentQty = existingItem?.quantity || 0;

      if (currentQty + amount > product.available_quantity) {
        toast.error(
          t.pos.only_units_available.replace(
            "{count}",
            String(product.available_quantity),
          ),
        );
        return;
      }

      cart.addItem({
        product,
        quantity: amount,
        unit_price: product.selling_price,
        warehouse_id: cart.warehouse_id,
      });
    },
    [cart],
  );

  const handleCheckout = async () => {
    // Lock before the first async check: a second tap must not create a new sale.
    if (checkoutLockRef.current) return;
    checkoutLockRef.current = true;
    setCheckoutLocked(true);
    let completed = false;
    try {
    if (!user) return toast.error(t.pos.not_authenticated);
    if (cart.items.length === 0) return toast.error(t.pos.cart_is_empty_toast);
    const allowedWarehouses = await visibleWarehouseIds(user);
    if (allowedWarehouses && (!allowedWarehouses.has(cart.warehouse_id) || cart.items.some(item => !allowedWarehouses.has(item.warehouse_id))))
      return toast.error(copy('This cart contains stock outside your assigned warehouse. Clear the cart and select your assigned location.'));
    if (!(await (await import("@/lib/subscriptions/verification")).allowCheckout(user.organization_id || "", toast.error))) return;

    let discountAuthorization: { discount_authorized_by?: string; discount_request_id?: string; discount_reason?: string; discount_cart_hash?: string; discount_permission_snapshot?: Record<string, unknown> } = {};
    if (cart.discount > 0) {
      if (discountReason.trim().length < 3) return toast.error(copy('Enter a reason for the discount'));
      const currentHash = await cartFingerprint(cart.items, cart.getSubtotal());
      const staffLimit = Number(user.max_discount_percent ?? 0);
      if (user.role === 'business_owner' || (Boolean(user.can_give_discounts) && cart.discount <= staffLimit)) {
        discountAuthorization = { discount_authorized_by: user.id, discount_reason: discountReason.trim(), discount_cart_hash: currentHash, discount_permission_snapshot: { role: user.role, can_give_discounts: Boolean(user.can_give_discounts), max_discount_percent: staffLimit } };
      } else {
        if (!navigator.onLine) return toast.error(copy('Discount approval requires an internet connection'));
        if (!discountRequestId || discountCartHash !== currentHash) return toast.error(copy('Request owner approval for this exact cart before checkout'));
        const { data, error } = await createClient().from('discount_requests').select('status,expires_at,cart_hash').eq('id', discountRequestId).single();
        if (error || data?.status !== 'approved' || data.cart_hash !== currentHash || new Date(data.expires_at).getTime() <= Date.now()) return toast.error(copy('This discount approval is not valid for the current cart'));
        discountAuthorization = { discount_request_id: discountRequestId, discount_reason: discountReason.trim(), discount_cart_hash: currentHash };
      }
    }

    const total = cart.getTotal();
    const splitValues = Object.values(splitAmounts);
    if (cart.payment_method === 'split' && splitValues.some(value => value !== '' && !/^\d+(\.\d{1,2})?$/.test(value))) {
      toast.error('Enter valid amounts with no more than two decimal places for each payment method'); return;
    }
    const breakdown = cart.payment_method === 'split' ? {
      cash: Number(splitAmounts.cash || 0), transfer: Number(splitAmounts.transfer || 0), pos_terminal: Number(splitAmounts.pos_terminal || 0),
    } : undefined;
    const paid = breakdown ? Math.round((breakdown.cash + breakdown.transfer + breakdown.pos_terminal) * 100) / 100 : parseFloat(amountPaid) || 0;
    if (breakdown && Math.round(paid * 100) !== Math.round(total * 100)) {
      toast.error('Split payment amounts must add up to the sale total'); return;
    }

    if (cart.payment_method !== "partial" && paid < total) {
      toast.error(t.pos.amount_less_than_total);
      return;
    }

    const isCreditSale = cart.payment_method === 'partial' && paid < total;
    if (isCreditSale && saleType === 'retail') {
      toast.error('Select B2B or B2C customer sale for a credit sale');
      return;
    }
    if (isCreditSale && !creditAuthorizedBy) {
      toast.error('Select the staff member who authorized this credit sale');
      return;
    }


    // Get org_id from user store
    const orgId = (user as unknown as { organization_id: string })
      ?.organization_id;

    // Snapshot the cart items now — cart.clearCart() runs in onSuccess right
    // after the mutation resolves, and the receipt (on-screen, PDF, and
    // thermal print) all need product names/prices that the sale payload
    // itself doesn't carry (it only has product_id).
    setLastSaleItems([...cart.items]);

    const checkoutId = cart.ensureCheckoutId();
    if (discountAuthorization.discount_request_id) {
      // Bind the live owner decision to this immutable checkout ID before the
      // device can queue it. Upload may happen after the approval expires.
      const { error } = await createClient().rpc('claim_discount_checkout', {
        p_request_id: discountAuthorization.discount_request_id,
        p_checkout_id: checkoutId,
        p_cart_hash: discountAuthorization.discount_cart_hash!,
        p_cart_subtotal: cart.getSubtotal(),
        p_discount_amount: cart.getDiscountAmount(),
      });
      if (error) {
        toast.error(error.message);
        return;
      }
    }

    await saleMutation.mutateAsync({
      checkout_id: checkoutId,
      cashier_id: user.id,
      organization_id: orgId,
      warehouse_id: cart.warehouse_id,
      customer_name: customerName || undefined,
      customer_phone: customerPhone || undefined,
      sale_type: isCreditSale ? saleType : 'retail',
      credit_authorized_by: isCreditSale ? creditAuthorizedBy : undefined,
      items: cart.items.map((item: CartItem) => ({
        product_id: item.product.id,
        warehouse_id: item.warehouse_id,
        quantity: item.quantity,
        unit_price: item.unit_price,
        cost_price: item.product.cost_price,
        discount: item.discount,
        total: item.unit_price * item.quantity * (1 - item.discount / 100),
      })),
      subtotal: cart.getSubtotal(),
      discount: cart.getDiscountAmount(),
      tax: cart.getTaxAmount(),
      total,
      amount_paid: paid,
      change_amount: Math.max(0, paid - total),
      payment_method: cart.payment_method,
      payment_breakdown: breakdown,
      notes: notes || undefined,
      receipt_url: paymentReceiptUrl || undefined,
      ...discountAuthorization,
    });
    completed = true;
    } catch {
      // The mutation's onError callback shows the actionable error.
    } finally {
      // Keep the cart locked while its receipt is open. A new sale requires
      // the explicit New Sale action; failed validation or persistence unlocks.
      if (!completed) {
        checkoutLockRef.current = false;
        setCheckoutLocked(false);
      }
    }
  };

  const applyOrRequestDiscount = async () => {
    const percent = Number(discountInput);
    if (!user || !Number.isFinite(percent) || percent <= 0 || percent > 100) return toast.error(copy('Enter a discount from 0.01% to 100%'));
    if (!cart.items.length) return toast.error(t.pos.cart_is_empty_toast);
    if (discountReason.trim().length < 3) return toast.error(copy('Enter a reason for the discount'));
    const hash = await cartFingerprint(cart.items, cart.getSubtotal());
    if (user.role === 'business_owner' || (Boolean(user.can_give_discounts) && percent <= Number(user.max_discount_percent ?? 0))) {
      cart.setCartDiscount(percent); setDiscountCartHash(hash); setDiscountRequestId(''); setDiscountStatus('approved');
      return toast.success(copy('Discount applied'));
    }
    if (!navigator.onLine) return toast.error(copy('Discount approval requires an internet connection'));
    setDiscountBusy(true);
    try {
      const { data, error } = await createClient().rpc('request_discount_approval', { p_cart_snapshot: { items: cart.items.map(i => ({ product_id: i.product.id, quantity: i.quantity, unit_price: i.unit_price, discount: i.discount })) }, p_cart_hash: hash, p_cart_subtotal: cart.getSubtotal(), p_discount_amount: cart.getSubtotal() * percent / 100, p_reason: discountReason.trim() });
      if (error) throw error;
      cart.setCartDiscount(percent); setDiscountRequestId(String(data)); setDiscountCartHash(hash); setDiscountStatus('pending');
      toast.success(copy('Discount approval requested'));
    } catch (error) { toast.error(error instanceof Error ? error.message : copy('Could not request discount approval')); }
    finally { setDiscountBusy(false); }
  };

  const subtotal = isHydrated ? cart.getSubtotal() : 0;
  const discountAmount = isHydrated ? cart.getDiscountAmount() : 0;
  const taxAmount = isHydrated ? cart.getTaxAmount() : 0;
  const total = isHydrated ? cart.getTotal() : 0;
  const paid = isHydrated ? (cart.payment_method === 'split'
    ? Object.values(splitAmounts).reduce((sum, value) => sum + (Number(value) || 0), 0)
    : parseFloat(amountPaid) || 0) : 0;
  const change = isHydrated ? Math.max(0, paid - total) : 0;

  const receiptData: ReceiptData | null =
    lastSale && lastSaleItems.length > 0
      ? buildReceiptData({
          sale: {
            invoice_number: String(lastSale.invoice_number ?? ""),
            subtotal: Number(lastSale.subtotal ?? 0),
            discount: Number(lastSale.discount ?? 0),
            tax: Number(lastSale.tax ?? 0),
            total: Number(lastSale.total ?? 0),
            amount_paid: Number(lastSale.amount_paid ?? 0),
            change_amount: Number(lastSale.change_amount ?? 0),
            payment_method: String(lastSale.payment_method ?? ""),
            customer_name: lastSale.customer_name as string | undefined,
            customer_phone: lastSale.customer_phone as string | undefined,
            notes: lastSale.notes as string | undefined,
            created_at: lastSale.created_at as string | undefined,
          },
          items: lastSaleItems,
          orgName: organizationName,
          orgAddress: organizationAddress || undefined,
          orgPhone: organizationPhone || undefined,
          cashierName: user?.full_name,
          currency,
        })
      : null;

  const handleBrowserPrint = () => {
    // Uses the .print-only <Receipt> rendered below — the print stylesheet
    // (globals.css) hides everything else, so this produces a clean
    // receipt instead of a screenshot of the whole dashboard.
    window.print();
  };

  const handleDownloadPDF = async () => {
    if (!receiptData) return;
    void downloadReceiptPDF(receiptData);
  };

  const handleHardwarePrint = async () => {
    if (!receiptData) return;
    const printed = await printer.printReceipt(receiptData);
    if (printed) {
      toast.success("Receipt sent to printer");
    } else {
      toast.error("Print failed — falling back to browser print");
      handleBrowserPrint();
    }
  };

  return (
    <div
      className="flex min-h-full min-w-0 flex-col gap-3 p-3 pb-28 lg:flex-row lg:gap-5 lg:p-5"
    >
      {/* Left: Products */}
      <div className="flex min-w-0 flex-1 flex-col gap-4">
        {/* Search & Warehouse — big-touch, README §9.2 */}
        <div className="flex min-w-0 flex-col gap-3 rounded-xl border border-border bg-card p-3 sm:flex-row sm:items-center sm:p-4">
          <div className="relative flex-1">
            <Search
              className="absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 tt-muted"
              strokeWidth={1.75}
            />
            <Input
              ref={searchRef}
              placeholder={t.pos.search_product}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="h-[52px] pl-10 pr-14 text-base"
            />
            <Kbd className="absolute right-3.5 top-1/2 -translate-y-1/2">
              ⌘F2
            </Kbd>
          </div>
          <Select
            value={isHydrated ? cart.warehouse_id : ""}
            onValueChange={cart.setWarehouse}
            disabled={user?.role !== 'business_owner'}
          >
            <SelectTrigger className="h-[52px] w-full sm:w-56 text-sm">
              <SelectValue placeholder={t.pos.select_warehouse} />
            </SelectTrigger>
            <SelectContent>
              {warehouses.map((w: Warehouse) => (
                <SelectItem key={w.id} value={w.id}>
                  {w.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={categoryId} onValueChange={setCategoryId}>
            <SelectTrigger aria-label="Filter products by category" className="h-[52px] w-full sm:w-48 text-sm"><SelectValue placeholder="All categories" /></SelectTrigger>
            <SelectContent><SelectItem value="all">All categories</SelectItem>{categories.map(category => <SelectItem key={category.id} value={category.id}>{category.name}</SelectItem>)}</SelectContent>
          </Select>
        </div>

        {/* Product Grid */}
        <div className="min-h-0 min-w-0 flex-1 lg:overflow-y-auto">
          {productsLoading ? (
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 sm:gap-3 lg:grid-cols-4">
              {[...Array(8)].map((_, i) => (
                <Skeleton key={i} className="h-40 rounded-[var(--radius-lg)]" />
              ))}
            </div>
          ) : products.length === 0 ? (
            <EmptyState
              icon={Package}
              title={
                searchQuery
                  ? t.pos.no_products_found
                  : t.pos.select_warehouse_prompt
              }
              body={
                searchQuery
                  ? "Try a different search term or scan a barcode."
                  : warehouses.length === 0 && user?.role !== 'business_owner'
                    ? 'No warehouse is assigned to your account. Ask a business owner to assign one.'
                    : "Pick a warehouse above to load its available stock."
              }
            />
          ) : (
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 sm:gap-3 lg:grid-cols-4">
              {products.map(
                (product: Product & { available_quantity: number }) => (
                  <div key={product.id} className="flex min-w-0 flex-col rounded-xl border border-border bg-card p-2.5 sm:p-3">
                  <button
                    type="button"
                    onClick={() => handleAddToCart(product)}
                    disabled={product.available_quantity <= 0}
                    className="flex min-w-0 flex-1 flex-col text-left transition-shadow hover:text-primary disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    <div
                      className="tt-placeholder mb-2 flex aspect-[4/3] w-full items-center justify-center overflow-hidden rounded-[var(--radius)] sm:mb-2.5 sm:aspect-square"
                      style={{ background: "var(--c-surfaceAlt)" }}
                    >
                      {product.image_url ? (
                        <Image
                          src={product.image_url}
                          alt={product.name}
                          width={80}
                          height={80}
                          className="h-full w-full object-cover"
                        />
                      ) : (
                        <Package
                          className="h-6 w-6 tt-faint"
                          strokeWidth={1.75}
                        />
                      )}
                    </div>
                    <p
                      className="break-words text-[13px] font-semibold leading-snug"
                      style={{
                        display: "-webkit-box",
                        WebkitLineClamp: 2,
                        WebkitBoxOrient: "vertical",
                        overflow: "hidden",
                        minHeight: 34,
                      }}
                    >
                      {productVariantLabel(product)}
                    </p>
                    <div className="mt-1.5 flex min-w-0 flex-col items-start gap-1">
                      <span className="tt-mono tt-tabular max-w-full break-words text-[13px] sm:text-[15px] font-bold text-primary">
                        {formatCurrency(product.selling_price * (product.stock_unit === 'half-yard' ? 2 : 1))} / {product.stock_unit === 'half-yard' ? 'yard' : <TranslatedText text={product.stock_unit || 'piece'} />}
                      </span>
                      {product.available_quantity <= 5 ? (
                        <Badge variant="warning" className="max-w-full whitespace-normal text-[11px] py-0">
                          {product.available_quantity ? `${displayStockQuantity(product.stock_unit, product.available_quantity)} ${displayStockUnit(product.stock_unit)} left` : 'Out of stock — update quantity on Products'}
                        </Badge>
                      ) : (
                        <span className="text-[11px] tt-muted">
                          {displayStockQuantity(product.stock_unit, product.available_quantity)} {displayStockUnit(product.stock_unit)} left
                        </span>
                      )}
                    </div>
                  </button>
                  {product.stock_unit === 'half-yard' && <div className="mt-2 flex gap-1"><Button type="button" variant="outline" size="sm" disabled={product.available_quantity < 1} onClick={() => handleAddToCart(product, 1)}>+0.5 yd</Button><Button type="button" variant="outline" size="sm" disabled={product.available_quantity < 2} onClick={() => handleAddToCart(product, 2)}>+1 yd</Button><Button type="button" variant="outline" size="sm" disabled={product.available_quantity < 3} onClick={() => handleAddToCart(product, 3)}>+1.5 yd</Button></div>}
                  {product.stock_unit !== 'pack' && (product.units_per_pack ?? 1) > 1 && <Button type="button" variant="outline" size="sm" className="mt-2 w-full" disabled={product.available_quantity < (product.units_per_pack ?? 1)} onClick={() => handleAddToCart(product, product.units_per_pack)}>Add 1 pack ({displayStockQuantity(product.stock_unit, product.units_per_pack ?? 1)} {displayStockUnit(product.stock_unit)})</Button>}
                  {product.stock_unit !== 'pack' && (product.units_per_pack ?? 1) >= 2 && (product.units_per_pack ?? 1) % 2 === 0 && <Button type="button" variant="outline" size="sm" className="mt-2 w-full" disabled={product.available_quantity < (product.units_per_pack ?? 1) / 2} onClick={() => handleAddToCart(product, (product.units_per_pack ?? 1) / 2)}>Add half pack ({(product.units_per_pack ?? 1) / 2})</Button>}
                  </div>
                ),
              )}
            </div>
          )}
        </div>
      </div>

      {/* Right: Cart — sticky, README §9.2 "sticky cart panel" */}
      {mobileCartOpen && (
        <button
          type="button"
          className="fixed inset-0 z-30 touch-none bg-black/40 lg:hidden"
          aria-label={copy("Close cart")}
          onClick={() => setMobileCartOpen(false)}
        />
      )}
      <div
        ref={cartRef}
        id="pos-cart"
        role={mobileCartOpen ? "dialog" : undefined}
        aria-modal={mobileCartOpen ? true : undefined}
        aria-labelledby="pos-cart-heading"
        className={`min-w-0 w-full shrink-0 flex-col overscroll-none rounded-xl border border-border bg-card p-0 lg:w-80 xl:w-96 ${
          mobileCartOpen
            ? "fixed inset-x-0 bottom-0 z-40 flex max-h-[85dvh] overflow-y-auto rounded-t-2xl border-t bg-background pb-[max(1rem,env(safe-area-inset-bottom))] shadow-2xl lg:static lg:z-auto lg:max-h-[calc(100dvh-var(--header-h)-40px)] lg:rounded-none lg:shadow-none"
            : "hidden lg:sticky lg:top-0 lg:flex lg:max-h-[calc(100dvh-var(--header-h)-40px)] lg:overflow-y-auto"
        }`}
      >
        <Button data-mobile-cart-close variant="outline" className="m-3 min-h-11 lg:hidden" onClick={() => setMobileCartOpen(false)}><TranslatedText text="Back to products" /></Button>
        {/* Cart Header */}
        <div className="flex items-center justify-between border-b border-border p-4">
          <div className="flex items-center gap-2">
            <ShoppingCart className="h-4 w-4" strokeWidth={1.75} />
            <span id="pos-cart-heading" className="tt-section-title text-base">{t.pos.cart}</span>
            {isHydrated && cart.items.length > 0 && (
              <Badge variant="secondary">{cart.items.length}</Badge>
            )}
          </div>
          {cart.items.length > 0 && (
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={cart.clearCart}
              className="text-destructive hover:text-destructive"
            >
              <Trash2 className="h-4 w-4" strokeWidth={1.75} />
            </Button>
          )}
        </div>

        <div className="border-b border-border p-3 space-y-2" aria-label={copy('Saved shopping lists')}>
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium">{copy('Saved shopping lists')} ({parkedCarts.length})</span>
            <Button type="button" variant="outline" className="min-h-11" onClick={handleParkCart}
              disabled={!isHydrated || !cart.items.length || checkoutLocked || saleMutation.isPending || showReceipt}>
              {copy('Save for later')}
            </Button>
          </div>
          {parkedCarts.length > 0 && <ul className="max-h-36 space-y-1 overflow-y-auto">
            {parkedCarts.map(draft => <li key={draft.id} className="flex items-center justify-between gap-2 text-xs">
              <span className="min-w-0 truncate">{draft.label} · {draft.cart.items.length} {copy('items')} · {new Date(draft.saved_at).toLocaleString()}</span>
              <Button type="button" variant="ghost" className="min-h-11 shrink-0" onClick={() => handleResumeCart(draft)}
                disabled={!isHydrated || cart.items.length > 0 || checkoutLocked || saleMutation.isPending || showReceipt}>
                {copy('Resume')}
              </Button>
            </li>)}
          </ul>}
        </div>

        {/* Cart Items */}
        <div className="shrink-0 p-3 space-y-2 lg:max-h-[40dvh] lg:overflow-y-auto">
          {!isHydrated ? (
            <div className="flex h-32 flex-col items-center justify-center tt-muted">
              <Loader2 className="mb-2 h-8 w-8 animate-spin opacity-30" />
              <p className="text-sm"><TranslatedText text={"Loading cart…"} /></p>
            </div>
          ) : cart.items.length === 0 ? (
            <div className="flex h-32 flex-col items-center justify-center tt-muted">
              <ShoppingCart
                className="mb-2 h-8 w-8 opacity-30"
                strokeWidth={1.75}
              />
              <p className="text-sm">{t.pos.empty_cart}</p>
              <p className="text-xs">{t.pos.click_products_to_add}</p>
            </div>
          ) : (
            cart.items.map((item: CartItem) => (
              <div
                key={item.product.id}
                className="flex flex-wrap items-center gap-2 rounded-[var(--radius)] p-3"
                style={{ background: "var(--c-surfaceAlt)" }}
              >
                <div className="min-w-[120px] flex-1">
                  <p className="text-xs font-medium truncate">
                    {productVariantLabel(item.product)}
                  </p>
                  <p className="tt-mono text-xs tt-muted">
                    {formatCurrency(item.unit_price * (item.product.stock_unit === 'half-yard' ? 2 : 1))} / {item.product.stock_unit === 'half-yard' ? 'yard' : <TranslatedText text={item.product.stock_unit || 'piece'} />}
                  </p>
                  {item.product.stock_unit === 'half-yard' ? <p className="text-xs text-muted-foreground">{displayStockQuantity(item.product.stock_unit, item.quantity)} yards</p> : item.product.stock_unit !== 'pack' && (item.product.units_per_pack ?? 1) > 1 && <p className="text-xs text-muted-foreground">{item.quantity} individual units · {item.product.units_per_pack} per pack</p>}
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <Button
                    variant="outline"
                    size="icon-sm"
                    onClick={() =>
                      cart.updateQuantity(item.product.id, item.quantity - 1)
                    }
                  >
                    <Minus className="h-3 w-3" strokeWidth={1.75} />
                  </Button>
                  <span className="tt-mono tt-tabular w-7 text-center text-sm font-medium">
                    {displayStockQuantity(item.product.stock_unit, item.quantity)}
                  </span>
                  <Button
                    variant="outline"
                    size="icon-sm"
                    onClick={() => handleAddToCart(item.product as Product & { available_quantity: number })}
                  >
                    <Plus className="h-3 w-3" strokeWidth={1.75} />
                  </Button>
                  {item.product.stock_unit !== 'pack' && (item.product.units_per_pack ?? 1) > 1 && <Button variant="outline" size="sm" onClick={() => handleAddToCart(item.product as Product & { available_quantity: number }, item.product.units_per_pack)}>+ Pack</Button>}
                  {item.product.stock_unit !== 'pack' && (item.product.units_per_pack ?? 1) >= 2 && (item.product.units_per_pack ?? 1) % 2 === 0 && <Button variant="outline" size="sm" onClick={() => handleAddToCart(item.product as Product & { available_quantity: number }, (item.product.units_per_pack ?? 1) / 2)}>+ Half pack</Button>}
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    onClick={() => cart.removeItem(item.product.id)}
                    className="ml-1 text-destructive hover:text-destructive"
                  >
                    <X className="h-3 w-3" strokeWidth={1.75} />
                  </Button>
                </div>
                <div className="w-16 shrink-0 text-right">
                  <p className="tt-mono tt-tabular text-xs font-semibold">
                    {formatCurrency(item.unit_price * item.quantity)}
                  </p>
                </div>
              </div>
            ))
          )}
        </div>

        {/* Checkout Panel */}
        <div className="space-y-3 border-t border-border p-4">
          {/* Customer */}
          <div className="grid grid-cols-2 gap-2">
            <Input
              placeholder={t.pos.customer_name_short}
              value={customerName}
              onChange={(e) => setCustomerName(e.target.value)}
              className="h-8 text-xs"
            />
            <Input
              placeholder={t.pos.phone_short}
              value={customerPhone}
              onChange={(e) => setCustomerPhone(e.target.value)}
              className="h-8 text-xs"
            />
          </div>

          {/* Payment Method */}
          <Select
            value={cart.payment_method}
            onValueChange={(v) =>
              cart.setPaymentMethod(
                v as import("@/lib/supabase/types").PaymentMethod,
              )
            }
          >
            <SelectTrigger className="h-8 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="cash">{t.pos.cash}</SelectItem>
              <SelectItem value="transfer">{t.pos.bank_transfer}</SelectItem>
              <SelectItem value="pos_terminal">{t.pos.pos_terminal}</SelectItem>
              <SelectItem value="split">{t.pos.split}</SelectItem>
              <SelectItem value="partial">{t.pos.partial}</SelectItem>
            </SelectContent>
          </Select>

          {/* Credit sale fields — only shown after "Partial" payment is selected */}
          {cart.payment_method === 'partial' && (
            <div className="grid gap-2 sm:grid-cols-2">
              <div className="space-y-1">
                <Label className="text-xs">Credit customer type</Label>
                <Select value={saleType} onValueChange={(value) => setSaleType(value as 'b2b' | 'b2c')}>
                  <SelectTrigger className="h-8 text-xs"><SelectValue placeholder="Select customer type" /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="b2b">B2B / Vendor customer</SelectItem>
                    <SelectItem value="b2c">B2C / Direct customer</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <Label className="text-xs">Authorized by</Label>
                <Select value={creditAuthorizedBy} onValueChange={setCreditAuthorizedBy}>
                  <SelectTrigger className="h-8 text-xs"><SelectValue placeholder="Select approver" /></SelectTrigger>
                  <SelectContent>
                    {creditApprovers.map((approver) => (
                      <SelectItem key={approver.id} value={approver.id}>{approver.full_name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
          )}

          {/* Optional payment receipt upload */}
          <div className="space-y-1">
            {paymentReceiptUrl ? (
              <div className="flex items-center justify-between rounded-[var(--radius)] border border-border p-2 text-xs">
                <span style={{ color: "var(--c-success)" }}>
                  {t.pos.receipt_uploaded}
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-6 px-2"
                  onClick={() => setPaymentReceiptUrl("")}
                >
                  {t.pos.remove}
                </Button>
              </div>
            ) : (
              <label className="flex cursor-pointer items-center gap-2 rounded-[var(--radius)] border border-dashed border-border p-2 text-xs hover:bg-accent">
                {isUploadingReceipt ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Upload className="h-4 w-4" strokeWidth={1.75} />
                )}
                <span>{t.pos.upload_receipt}</span>
                <input
                  type="file"
                  accept="image/jpeg,image/png,image/webp"
                  className="hidden"
                  disabled={isUploadingReceipt}
                  onChange={async (e) => {
                    const file = e.target.files?.[0];
                    e.target.value = "";
                    if (!file) return;
                    if (!requireOnline("Receipt upload")) return;
                    setIsUploadingReceipt(true);
                    try {
                      const supabase = createClient();
                      const {
                        data: { user: authUser },
                      } = await supabase.auth.getUser();
                      if (!authUser) throw new Error("Not authenticated");
                      const path = `${authUser.id}/pos-${generateId()}-${Date.now()}.${file.name.split(".").pop() || "jpg"}`;
                      const { error: uploadErr } = await supabase.storage
                        .from("receipts")
                        .upload(path, file, { upsert: false });
                      if (uploadErr) throw uploadErr;
                      const { data: signed, error: signErr } = await supabase.storage
                        .from("receipts")
                        .createSignedUrl(path, 60 * 60 * 24 * 365);
                      if (signErr) throw signErr;
                      setPaymentReceiptUrl(signed.signedUrl);
                      toast.success(t.pos.receipt_uploaded);
                    } catch (err) {
                      toast.error(
                        err instanceof Error
                          ? err.message
                          : t.pos.upload_failed,
                      );
                    } finally {
                      setIsUploadingReceipt(false);
                    }
                  }}
                />
              </label>
            )}
          </div>

          <div className="rounded-lg border p-3 space-y-2">
            <Label className="text-xs">{copy('Cart discount percent')}</Label>
            <div className="flex gap-2"><Input type="number" min="0" max="100" step="0.01" value={discountInput} onChange={event => { setDiscountInput(event.target.value); setDiscountStatus('none'); }} className="h-10" /><Button type="button" variant="outline" className="min-h-11" disabled={discountBusy} onClick={applyOrRequestDiscount}>{discountBusy ? copy('Requesting') : copy('Apply or request')}</Button></div>
            <Input value={discountReason} onChange={event => setDiscountReason(event.target.value)} placeholder={copy('Required discount reason')} className="h-10" />
            {discountStatus !== 'none' && <p className="text-xs text-muted-foreground" role="status">{copy('Discount status')}: {copy(discountStatus)}</p>}
          </div>

          {/* Totals */}
          <div className="space-y-1 text-sm">
            <div className="flex justify-between tt-muted">
              <span>{t.pos.subtotal}</span>
              <span className="tt-tabular">{formatCurrency(subtotal)}</span>
            </div>
            {cart.discount > 0 && (
              <div
                className="flex justify-between"
                style={{ color: "var(--c-success)" }}
              >
                <span>
                  {t.pos.discount} ({cart.discount}%)
                </span>
                <span className="tt-tabular">
                  -{formatCurrency(discountAmount)}
                </span>
              </div>
            )}
            {cart.tax_rate > 0 && (
              <div className="flex justify-between tt-muted">
                <span>
                  {t.pos.tax} ({cart.tax_rate}%)
                </span>
                <span className="tt-tabular">{formatCurrency(taxAmount)}</span>
              </div>
            )}
            <div className="flex justify-between border-t border-border pt-2 text-base font-bold">
              <span>{t.common.total}</span>
              <span className="tt-tabular text-primary">
                {formatCurrency(total)}
              </span>
            </div>
          </div>

          {/* Amount Paid */}
          {cart.payment_method === 'split' ? <div className="space-y-2">
            <p className="text-xs font-medium">How much did the customer pay by each method?</p>
            {(['cash', 'transfer', 'pos_terminal'] as const).map(method => <label key={method} className="block space-y-1 text-xs">
              {method === 'cash' ? 'Cash' : method === 'transfer' ? 'Bank transfer' : 'POS terminal'}
              <Input type="number" min="0" step="0.01" inputMode="decimal" value={splitAmounts[method]} onChange={e => setSplitAmounts(current => ({ ...current, [method]: e.target.value }))} className="h-9 tt-tabular" />
            </label>)}
            <p className="tt-muted text-xs">Entered: {formatCurrency(paid)} of {formatCurrency(total)}</p>
          </div> : <div className="space-y-1">
            <Label className="text-xs">{t.pos.amount_paid_currency}</Label>
            <Input
              type="number"
              value={amountPaid}
              onChange={(e) => setAmountPaid(e.target.value)}
              placeholder={total.toString()}
              className="h-9 tt-tabular"
            />
            {paid > 0 && paid >= total && (
              <p
                className="flex items-center gap-1 text-xs"
                style={{ color: "var(--c-success)" }}
              >
                <Check className="h-3 w-3" strokeWidth={1.75} />
                {t.pos.change}: {formatCurrency(change)}
              </p>
            )}
          </div>}

          {/* Complete Sale Button — README §9.2 big-touch primary CTA */}
          <div className="sticky bottom-0 -mx-4 border-t border-border bg-card/95 px-4 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] backdrop-blur">
            <Button
              className="h-[var(--btn-h)] w-full text-base"
              onClick={handleCheckout}
              disabled={
                !isHydrated ||
                cart.items.length === 0 ||
                saleMutation.isPending ||
                checkoutLocked ||
                isUploadingReceipt
              }
            >
              {checkoutLocked || saleMutation.isPending ? (
                <>{t.pos.processing}</>
              ) : (
                <>
                  <CreditCard className="h-4 w-4 mr-2" strokeWidth={1.75} />
                  {t.pos.complete_sale}
                </>
              )}
            </Button>
          </div>
        </div>
      </div>

      {!mobileCartOpen && (
        <div className="fixed inset-x-0 bottom-0 z-30 border-t border-border bg-background px-3 pt-3 pb-[max(12px,env(safe-area-inset-bottom))] lg:hidden">
          <div className="mx-auto flex max-w-2xl items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="truncate text-xs text-muted-foreground">{t.pos.cart} · {cart.items.reduce((n, item) => n + item.quantity, 0)}</p>
              <p className="tt-mono tt-tabular text-base font-bold">{formatCurrency(total)}</p>
            </div>
            {parkedCarts.length > 0 && (
              <Button type="button" variant="outline" className="min-h-12 shrink-0 px-2 text-xs" aria-controls="pos-cart" aria-label={`${copy('Saved shopping lists')} (${parkedCarts.length})`} onClick={() => setMobileCartOpen(true)}>
                {copy('Saved')} ({parkedCarts.length})
              </Button>
            )}
            <Button
              ref={cartOpenButtonRef}
              className="min-h-12 min-w-32"
              aria-controls="pos-cart"
              aria-label={copy("View cart and pay")}
              disabled={cart.items.length === 0}
              onClick={() => setMobileCartOpen(true)}
            >
              <CreditCard className="h-4 w-4" aria-hidden="true" />
              <TranslatedText text="Pay" />
            </Button>
          </div>
        </div>
      )}
      {/* Receipt Modal */}
      {showReceipt && lastSale && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 no-print"
          style={{
            background: "color-mix(in oklch, var(--c-text), transparent 50%)",
          }}
        >
          <div className="tt-shadow-2 w-full max-w-sm rounded-[var(--radius-lg)] bg-card p-6">
            <div className="mb-6 text-center">
              <div
                className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full"
                style={{
                  background:
                    "color-mix(in oklch, var(--c-success), transparent 85%)",
                  color: "var(--c-success)",
                }}
              >
                <Check className="h-6 w-6" strokeWidth={1.75} />
              </div>
              <h3 className="tt-head text-lg">{t.pos.sale_complete}</h3>
              <p className="text-sm tt-muted">
                {t.pos.invoice_label}: {String(lastSale.invoice_number)}
              </p>
              <p className="tt-tabular mt-2 text-2xl font-bold text-primary">
                {formatCurrency(Number(lastSale.total))}
              </p>
            </div>

            {/* Primary print/export actions */}
            <div className="flex gap-3 mb-3">
              <Button
                variant="outline"
                className="flex-1"
                onClick={handleBrowserPrint}
              >
                <Printer className="h-4 w-4 mr-2" />
                {t.common.print}
              </Button>
              <Button
                variant="outline"
                className="flex-1"
                onClick={handleDownloadPDF}
              >
                <Download className="h-4 w-4 mr-2" /><TranslatedText text={"PDF"} /></Button>
            </div>

            {/* Hardware thermal-printer options — only shown when a printer
                is connected, or lets the trader connect one on the spot.
                Hidden entirely if neither WebUSB nor WebBluetooth are
                supported (e.g. iPhone Safari), since there's nothing useful
                to offer there beyond the browser print/PDF above. */}
            {(printer.usbSupported || printer.bluetoothSupported) && (
              <div
                className="mb-3 rounded-[var(--radius)] border border-border p-3"
                style={{ background: "var(--c-surfaceAlt)" }}
              >
                {printer.isConnected ? (
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-sm min-w-0">
                      {printer.transport === "usb" ? (
                        <Usb
                          className="h-4 w-4 shrink-0"
                          style={{ color: "var(--c-success)" }}
                          strokeWidth={1.75}
                        />
                      ) : (
                        <Bluetooth
                          className="h-4 w-4 shrink-0"
                          style={{ color: "var(--c-success)" }}
                          strokeWidth={1.75}
                        />
                      )}
                      <span className="truncate">{printer.deviceName}</span>
                    </div>
                    <Button
                      size="sm"
                      onClick={handleHardwarePrint}
                      disabled={printer.status === "printing"}
                    >
                      {printer.status === "printing" ? (
                        <Loader2 className="h-4 w-4 mr-1.5 animate-spin" />
                      ) : (
                        <Printer className="h-4 w-4 mr-1.5" />
                      )}<TranslatedText text={"Print to device"} /></Button>
                  </div>
                ) : (
                  <div>
                    <button
                      type="button"
                      className="text-xs text-muted-foreground underline w-full text-left"
                      onClick={() => setShowPrinterMenu((v) => !v)}
                    >
                      <TranslatedText text={printer.status === "connecting"
                        ? "Connecting…"
                        : "Connect a receipt printer (USB / Bluetooth)"} />
                    </button>
                    {showPrinterMenu && (
                      <div className="flex gap-2 mt-2">
                        {printer.usbSupported && (
                          <Button
                            size="sm"
                            variant="outline"
                            className="flex-1"
                            onClick={printer.connectUsb}
                            disabled={printer.status === "connecting"}
                          >
                            <Usb className="h-4 w-4 mr-1.5" /><TranslatedText text={"USB"} /></Button>
                        )}
                        {printer.bluetoothSupported && (
                          <Button
                            size="sm"
                            variant="outline"
                            className="flex-1"
                            onClick={printer.connectBluetooth}
                            disabled={printer.status === "connecting"}
                          >
                            <Bluetooth className="h-4 w-4 mr-1.5" /><TranslatedText text={"Bluetooth"} /></Button>
                        )}
                      </div>
                    )}
                    {printer.error && (
                      <p className="text-xs text-destructive mt-1.5">
                        {printer.error}
                      </p>
                    )}
                  </div>
                )}
              </div>
            )}

            <Button
              className="w-full"
              onClick={() => {
                setShowReceipt(false);
                setLastSale(null);
                setLastSaleItems([]);
                checkoutLockRef.current = false;
                setCheckoutLocked(false);
              }}
            >
              {t.pos.new_sale}
            </Button>
          </div>
        </div>
      )}

      {/* Print-only receipt — invisible on screen, the only thing shown by
          window.print() thanks to the .print-only/.no-print rules in
          globals.css. Rendered whenever we have data so it's ready the
          instant handleBrowserPrint() is called. */}
      {receiptData && <Receipt data={receiptData} />}
    </div>
  );
}
