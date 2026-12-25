// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { getDB, type SyncQueueRecord } from '@/lib/offline/db';
const { update, insert, adjustProductStock, match }=vi.hoisted(()=>({update:vi.fn(),insert:vi.fn(),adjustProductStock:vi.fn(),match:{id:'10000000-0000-0000-0000-000000000001',organization_id:'org',name:'Rice',sku:'RICE',barcode:'123',cost_price:100,selling_price:150,status:'active',supplier_id:'supplier',created_by:'creator'}}));
vi.mock('./image-upload',()=>({ImageUpload:({onProductMatched}:{onProductMatched:(product:typeof match,cached:boolean)=>void})=><><button type="button" onClick={()=>onProductMatched(match,false)}>Select online match</button><button type="button" onClick={()=>onProductMatched(match,true)}>Select cached match</button></>}));
vi.mock('@/lib/utils/client-audit',()=>({createAuditEntry:vi.fn()}));
vi.mock('@/store',()=>({useAuthStore:{getState:()=>({user:{id:'actor',organization_id:'org',role:'business_owner'}})}}));
vi.mock('@/lib/supabase/client',()=>({createClient:()=>({auth:{getUser:async()=>({data:{user:{id:'actor'}}})},from:(table:string)=>table==='users'?{select:()=>({eq:()=>({single:async()=>({data:{organization_id:'org'}})})})}:table==='warehouses'?{select:()=>({order:async()=>({data:[{id:'warehouse',name:'Main'}]})})}:table==='inventory'?{select:()=>({eq:async()=>({data:[]})}),insert}:{update,insert}})}));
vi.mock('@/lib/inventory/adjust-stock',()=>({adjustProductStock}));
import { ProductForm } from './product-form';
it('prefills an existing match and updates its ID rather than inserting a duplicate',async()=>{
 Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});const eq=vi.fn().mockResolvedValue({error:null});update.mockReturnValue({eq});
 const host=document.createElement('div');document.body.append(host);const root=createRoot(host);const success=vi.fn();
 try{
  await act(()=>root.render(<ProductForm categories={[]} onSuccess={success} onCancel={vi.fn()} />));
  expect(host.querySelector('select[aria-label="Category"]')).not.toBeNull();
  expect(Array.from(host.querySelectorAll('button')).some(button=>button.textContent==='Add category')).toBe(true);
  await act(()=>Array.from(host.querySelectorAll('button')).find(b=>b.textContent==='Select online match')!.click());
  await act(async()=>{await new Promise(resolve=>setTimeout(resolve,0));});
  expect(host.querySelector<HTMLInputElement>('#name')!.value).toBe('Rice');expect(host.querySelector<HTMLInputElement>('#sku')!.value).toBe('RICE');
  await act(async()=>{host.querySelector('form')!.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));});
  expect(eq).toHaveBeenCalledWith('id',match.id);expect(insert).not.toHaveBeenCalled();expect(success).toHaveBeenCalled();
  expect(update.mock.calls[0][0]).toMatchObject({supplier_id:'supplier',created_by:'creator'});
  await act(()=>Array.from(host.querySelectorAll('button')).find(b=>b.textContent==='Select cached match')!.click());
  expect(host.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);
 }finally{await act(()=>root.unmount());host.remove();}
});

it('saves a new product opening quantity with an inventory row',async()=>{
 Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});insert.mockResolvedValue({error:null});adjustProductStock.mockClear();
 const host=document.createElement('div');document.body.append(host);const root=createRoot(host);const success=vi.fn();
 const setInput=(id:string,value:string)=>{
  const input=host.querySelector<HTMLInputElement>(`#${id}`)!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,value);
  input.dispatchEvent(new Event('input',{bubbles:true}));
  input.dispatchEvent(new Event('change',{bubbles:true}));
 };
 try{
  await act(()=>root.render(<ProductForm categories={[]} onSuccess={success} onCancel={vi.fn()} />));
  await act(async()=>{await new Promise(resolve=>setTimeout(resolve,0));});
  await act(()=>{
   setInput('name','Opening stock test');
   setInput('opening-quantity','3');
   host.querySelector('form')!.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));
  });
  await act(async()=>{await new Promise(resolve=>setTimeout(resolve,0));});
  expect(insert).toHaveBeenCalledWith(expect.objectContaining({
   organization_id:'org',product_id:expect.any(String),warehouse_id:'warehouse',quantity:3,min_stock_level:5,
  }));
  expect(adjustProductStock).not.toHaveBeenCalled();
  expect(success).toHaveBeenCalled();
 }finally{await act(()=>root.unmount());host.remove();}
});

it('clears unrecoverable photo retries after saving a product with its current remote photo',async()=>{
 Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});
 const db=await getDB();
 await db.clear('sync_queue');
 await db.clear('pending_product_images');
 const product={
  id:'product-classic-shorts',organization_id:'org',name:'Classic shorts',sku:'SHORTS',
  selling_price:150,cost_price:100,status:'active' as const,created_by:'actor',
  stock_unit:'piece',units_per_pack:1,created_at:'2026-12-01T00:00:00.000Z',updated_at:'2026-12-01T00:00:00.000Z',
  image_url:'https://example.com/classic-shorts.webp',
 };
 const missingPhoto:SyncQueueRecord={
  id:'missing-photo-queue',table_name:'product_images',record_id:'lost-photo',
  operation:'INSERT',payload:{product_id:product.id},status:'failed',retry_count:1,
  error:'Offline product photo is missing from this device',created_at:'2026-12-01T00:00:00.000Z',
 };
 const recoverablePhoto:SyncQueueRecord={
  ...missingPhoto,id:'recoverable-photo-queue',record_id:'replacement-photo',
 };
 await db.put('sync_queue',missingPhoto);
 await db.put('sync_queue',recoverablePhoto);
 await db.put('pending_product_images',{
  id:'replacement-photo',path:'actor/replacement.webp',content_type:'image/webp',
  blob:new Blob(['replacement'],{type:'image/webp'}),
 });
 const eq=vi.fn().mockResolvedValue({error:null});
 update.mockReturnValue({eq});
 const host=document.createElement('div');document.body.append(host);const root=createRoot(host);const success=vi.fn();
 try{
  await act(()=>root.render(<ProductForm product={product} categories={[]} onSuccess={success} onCancel={vi.fn()} />));
  await act(async()=>{await new Promise(resolve=>setTimeout(resolve,0));});
  await act(async()=>{host.querySelector('form')!.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));});
  await act(async()=>{await new Promise(resolve=>setTimeout(resolve,0));});
  expect(await db.get('sync_queue','missing-photo-queue')).toBeUndefined();
  expect(await db.get('sync_queue','recoverable-photo-queue')).toBeDefined();
  expect(success).toHaveBeenCalled();
 }finally{
  await act(()=>root.unmount());host.remove();
  await db.clear('sync_queue');await db.clear('pending_product_images');
 }
});
