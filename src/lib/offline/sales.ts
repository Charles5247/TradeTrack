import { getDB, addToSyncQueue } from './db';
import { requireTransactionSubscription } from '@/lib/subscriptions/verification';
import { generateId } from '@/lib/utils/id';

export interface OfflineSaleItemPayload {
  product_id: string;
  warehouse_id: string;
  quantity: number;
  unit_price: number;
  cost_price: number;
  discount: number;
  total: number;
}

export interface OfflineSalePayload {
  checkout_id?: string;
  cashier_id: string;
  organization_id: string;
  warehouse_id: string;
  invoice_number: string;
  items: OfflineSaleItemPayload[];
  subtotal: number;
  discount: number;
  tax: number;
  total: number;
  amount_paid: number;
  change_amount: number;
  payment_method: string;
  payment_breakdown?: { cash: number; transfer: number; pos_terminal: number };
  customer_name?: string;
  customer_phone?: string;
  sale_type?: 'retail' | 'b2b' | 'b2c';
  credit_authorized_by?: string;
  notes?: string;
  receipt_url?: string;
  discount_authorized_by?: string;
  discount_request_id?: string;
  discount_reason?: string;
  discount_cart_hash?: string;
  discount_permission_snapshot?: Record<string, unknown>;
}

export async function persistOfflineSale(payload: OfflineSalePayload) {
  const saleId = payload.checkout_id ?? generateId();
  const signature = JSON.stringify(payload);
  const db = await getDB();
  const saved = await db.get('sales', saleId);
  if (saved) {
    if (saved.checkout_payload_signature !== signature) throw new Error('This checkout ID was already used with different sale details. Review the existing receipt before starting a new sale.');
    return saved;
  }
  await requireTransactionSubscription(payload.organization_id);
  const createdAt = new Date().toISOString();

  const saleRecord = {
    id: saleId,
    checkout_payload_signature: signature,
    organization_id: payload.organization_id,
    invoice_number: payload.invoice_number,
    cashier_id: payload.cashier_id,
    warehouse_id: payload.warehouse_id,
    subtotal: payload.subtotal,
    discount: payload.discount,
    tax: payload.tax,
    total: payload.total,
    amount_paid: payload.amount_paid,
    change_amount: payload.change_amount,
    payment_method: payload.payment_method,
    ...(payload.payment_breakdown ? { payment_breakdown: payload.payment_breakdown } : {}),
    customer_name: payload.customer_name ?? null,
    customer_phone: payload.customer_phone ?? null,
    payment_status: payload.amount_paid >= payload.total
      ? 'paid'
      : payload.amount_paid > 0
        ? 'partial'
        : 'unpaid',
    sale_type: payload.sale_type ?? 'retail',
    credit_authorized_by: payload.credit_authorized_by ?? null,
    status: 'completed',
    notes: payload.notes ?? null,
    receipt_url: payload.receipt_url ?? null,
    discount_authorized_by: payload.discount_authorized_by ?? null,
    discount_request_id: payload.discount_request_id ?? null,
    discount_reason: payload.discount_reason ?? null,
    discount_cart_hash: payload.discount_cart_hash ?? null,
    discount_permission_snapshot: payload.discount_permission_snapshot ?? null,
    created_at: createdAt,
    updated_at: createdAt,
    synced: false,
  };

  const saleItems = payload.items.map((item) => ({
    id: generateId(),
    sale_id: saleId,
    product_id: item.product_id,
    warehouse_id: item.warehouse_id,
    quantity: item.quantity,
    unit_price: item.unit_price,
    cost_price: item.cost_price,
    discount: item.discount,
    total: item.total,
    created_at: createdAt,
  }));

  const transaction = db.transaction(['sales', 'sale_items', 'inventory', 'sync_queue', 'products'], 'readwrite');
  const done = transaction.done;
  void done.catch(() => {});
  try {
  // The readwrite transaction serializes concurrent tabs on this device.
  // A retry returns the original receipt without touching stock or the queue.
  const existing = await transaction.objectStore('sales').get(saleId);
  if (existing) {
    if (existing.checkout_payload_signature !== signature) throw new Error('This checkout ID was already used with different sale details. Review the existing receipt before starting a new sale.');
    await done;
    return existing;
  }
  for (const [index, item] of payload.items.entries()) {
    const product = await transaction.objectStore('products').get(item.product_id);
    if (product?.medical_stock_managed) throw new Error('Use the medical batch workflow for this product');
    // A cart may have been opened before a new purchase changed the average.
    // Snapshot the freshest cost known on this device when the sale is saved.
    if (product && Number.isFinite(Number(product.cost_price)))
      saleItems[index].cost_price = Number(product.cost_price);
  }
  await transaction.objectStore('sales').put(saleRecord);

  // Fetch the full inventory list ONCE up front and look up each cart
  // line's matching stock row in memory, instead of re-reading the entire
  // `inventory` store on every single iteration of this loop.
  const inventory = (await transaction.objectStore('inventory').getAll()) as Record<
    string,
    unknown
  >[];
  const inventoryByProductWarehouse = new Map<string, Record<string, unknown>>();
  for (const record of inventory) {
    if (record.organization_id !== payload.organization_id) continue;
    inventoryByProductWarehouse.set(
      `${record.product_id as string}::${record.warehouse_id as string}`,
      record,
    );
  }

  // Validate the whole cart in the same transaction before it commits. This
  // also covers two lines for the same product in one checkout.
  const remainingByProductWarehouse = new Map<string, number>();
  for (const item of saleItems) {
    const key = `${item.product_id}::${item.warehouse_id}`;
    const stock = inventoryByProductWarehouse.get(key);
    const available = remainingByProductWarehouse.get(key) ?? Number(stock?.quantity ?? NaN);
    if (!Number.isFinite(available) || available < item.quantity) {
      throw new Error('Not enough current stock for this item. Refresh inventory or reduce the quantity before checkout.');
    }
    remainingByProductWarehouse.set(key, available - item.quantity);
  }

  for (const item of saleItems) {
    await transaction.objectStore('sale_items').put(item);

    // Apply the stock reduction locally so subsequent offline sales see the
    // correct availability. The sale-specific stock command is queued below.
    const stock = inventoryByProductWarehouse.get(
      `${item.product_id}::${item.warehouse_id}`,
    );
    if (stock) {
      const updated = {
        ...stock,
        quantity: Number(stock.quantity) - item.quantity,
        updated_at: createdAt,
      };
      await transaction.objectStore('inventory').put(updated);
      // Keep the in-memory snapshot consistent in case the same
      // product/warehouse appears in more than one cart line.
      inventoryByProductWarehouse.set(
        `${item.product_id}::${item.warehouse_id}`,
        updated,
      );
    }
  }
  // Commit the receipt, stock and outbox atomically. A device interruption
  // or queue write failure cannot leave a sale with no sync record.
  await Promise.all([
    addToSyncQueue('sales', 'INSERT', saleId, saleRecord, transaction),
    ...saleItems.map((item) => addToSyncQueue('sale_items', 'INSERT', item.id, item, transaction)),
  ]);
  // The server applies each confirmed sale to its current stock. Queuing an
  // absolute inventory snapshot here could overwrite or drop older sales.
  await addToSyncQueue('sale_stock', 'INSERT', saleId, {
    sale_id: saleId,
    item_ids: saleItems.map((item) => item.id),
  }, transaction);
  await done;

  return saleRecord;
  } catch (error) {
    try { transaction.abort(); } catch { /* Already aborted or completed. */ }
    await done.catch(() => {});
    throw error;
  }
}
