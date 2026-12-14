// @vitest-environment jsdom
import './subscription-fixture';
import { beforeEach, expect, it, vi } from 'vitest';
import { getDB } from '../db';
import { persistOfflineSale } from '../sales';

const payload = {
  cashier_id: 'cashier', organization_id: 'org', warehouse_id: 'warehouse',
  invoice_number: 'ATOMIC', items: [{product_id:'product',warehouse_id:'warehouse',quantity:2,unit_price:10,cost_price:5,discount:0,total:20}],
  subtotal:20,discount:0,tax:0,total:20,amount_paid:20,change_amount:0,payment_method:'cash',
};
beforeEach(async()=>{
  vi.restoreAllMocks();
  const db=await getDB();
  for(const store of ['sales','sale_items','inventory','sync_queue','products'])await db.clear(store);
  await db.put('inventory',{id:'stock',organization_id:'org',product_id:'product',warehouse_id:'warehouse',quantity:10,updated_at:'2026-10-20T00:00:00Z'});
});
it('rolls back sale, items, stock and queue together if an outbox write fails',async()=>{
  const original=IDBObjectStore.prototype.add;
  vi.spyOn(IDBObjectStore.prototype,'add').mockImplementation(function(this:IDBObjectStore,...args:Parameters<IDBObjectStore['add']>){
    if(this.name==='sync_queue')throw new DOMException('Simulated disk full','QuotaExceededError');
    return original.apply(this,args);
  });
  await expect(persistOfflineSale(payload)).rejects.toThrow('Simulated disk full');
  const db=await getDB();
  expect(await db.count('sales')).toBe(0);
  expect(await db.count('sale_items')).toBe(0);
  expect(await db.count('sync_queue')).toBe(0);
  expect((await db.get('inventory','stock')).quantity).toBe(10);
});
it('keeps both receipts and queues each sale stock change separately',async()=>{
  await persistOfflineSale(payload);
  await persistOfflineSale({...payload,invoice_number:'ATOMIC-2'});
  const db=await getDB();
  expect(await db.count('sales')).toBe(2);
  expect((await db.get('inventory','stock')).quantity).toBe(6);
  const queue=await db.getAll('sync_queue');
  expect(queue.filter(r=>r.table_name==='sales')).toHaveLength(2);
  const stock=queue.filter(r=>r.table_name==='sale_stock');
  expect(stock).toHaveLength(2);
  expect(new Set(stock.map(r=>r.payload.sale_id)).size).toBe(2);
  expect(queue.filter(r=>r.table_name==='inventory')).toHaveLength(0);
});
it('returns the first receipt when the same checkout is retried without reducing stock twice',async()=>{
  const checkout = {...payload,checkout_id:'60000000-0000-4000-8000-000000000001',invoice_number:'INV-60000000-0000-4000-8000-000000000001'};
  const first = await persistOfflineSale(checkout);
  const second = await persistOfflineSale(checkout);
  expect(second.id).toBe(first.id);
  const db=await getDB();
  expect(await db.count('sales')).toBe(1);
  expect(await db.count('sale_items')).toBe(1);
  expect((await db.get('inventory','stock')).quantity).toBe(8);
  expect((await db.getAll('sync_queue')).filter(r=>r.table_name==='sale_stock')).toHaveLength(1);
  await expect(persistOfflineSale({...checkout,amount_paid:10})).rejects.toThrow('already used with different sale details');
  expect((await db.get('inventory','stock')).quantity).toBe(8);
});
it('serializes simultaneous submissions of one checkout on this device',async()=>{
  const checkout = {...payload,checkout_id:'60000000-0000-4000-8000-000000000002',invoice_number:'INV-60000000-0000-4000-8000-000000000002'};
  const [first, second] = await Promise.all([persistOfflineSale(checkout), persistOfflineSale(checkout)]);
  expect(second.id).toBe(first.id);
  const db=await getDB();
  expect(await db.count('sales')).toBe(1);
  expect((await db.get('inventory','stock')).quantity).toBe(8);
  expect((await db.getAll('sync_queue')).filter(r=>r.table_name==='sale_stock')).toHaveLength(1);
});
it('cannot use ordinary offline checkout to bypass batch-managed stock',async()=>{
  const db=await getDB();
  await db.put('products',{id:'product',organization_id:'org',medical_stock_managed:true});
  await expect(persistOfflineSale(payload)).rejects.toThrow('medical batch workflow');
  expect(await db.count('sales')).toBe(0);
  expect(await db.count('sync_queue')).toBe(0);
  expect((await db.get('inventory','stock')).quantity).toBe(10);
});
it('rejects an oversold cart without saving a receipt or queue entry',async()=>{
  const db=await getDB();
  await db.put('inventory',{id:'stock',organization_id:'org',product_id:'product',warehouse_id:'warehouse',quantity:3,updated_at:'2026-10-20T00:00:00Z'});
  await expect(persistOfflineSale({...payload,items:[...payload.items,{...payload.items[0]}]})).rejects.toThrow('Not enough current stock');
  expect(await db.count('sales')).toBe(0);
  expect(await db.count('sale_items')).toBe(0);
  expect(await db.count('sync_queue')).toBe(0);
  expect((await db.get('inventory','stock')).quantity).toBe(3);
});
