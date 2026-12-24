import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, expect, it } from 'vitest';

const org = '10000000-0000-0000-0000-000000000001';
const owner = '20000000-0000-0000-0000-000000000001';
const warehouse = '30000000-0000-0000-0000-000000000001';
const oldProduct = '40000000-0000-0000-0000-000000000001';
const newProduct = '40000000-0000-0000-0000-000000000002';
const operation = '50000000-0000-0000-0000-000000000001';
let db: PGlite;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE SCHEMA auth; CREATE SCHEMA track_private;
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
    SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
  $$;
  GRANT USAGE ON SCHEMA auth TO authenticated;
  GRANT EXECUTE ON FUNCTION auth.uid() TO authenticated;
    CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$ SELECT '{"role":"service_role"}'::jsonb $$;
    CREATE TABLE organizations(id uuid PRIMARY KEY);
    CREATE TABLE users(id uuid PRIMARY KEY, organization_id uuid, role text, status text);
  CREATE FUNCTION public.get_user_org_id() RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT organization_id FROM public.users WHERE id = auth.uid()
  $$;
    CREATE TABLE warehouses(id uuid PRIMARY KEY);
    CREATE TABLE products(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid,
      name text, make text, description text, image_url text, sku text, barcode text, selling_price numeric(12,2),
      cost_price numeric(12,2), category_id uuid, supplier_id uuid, status text, created_by uuid,
      stock_unit text, variant_size text, variant_colour text, model text, units_per_pack integer,
      medical_stock_managed boolean DEFAULT false, UNIQUE(organization_id,sku));
    CREATE TABLE inventory(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid,
      product_id uuid, warehouse_id uuid, quantity integer, min_stock_level integer,
      max_stock_level integer, UNIQUE(product_id,warehouse_id));
    CREATE TABLE inventory_movements(product_id uuid, quantity integer, reference_id uuid,
      reference_type text, notes text);
    CREATE FUNCTION track_private.record_stock_change() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
    DECLARE delta integer;
    BEGIN
      delta := NEW.quantity - CASE WHEN TG_OP='INSERT' THEN 0 ELSE OLD.quantity END;
      IF delta <> 0 THEN
        INSERT INTO public.inventory_movements VALUES(NEW.product_id,delta,NEW.id,'inventory_ledger',
          current_setting('track.reason',true));
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER stock_ledger AFTER INSERT OR UPDATE OF quantity ON inventory
      FOR EACH ROW EXECUTE FUNCTION track_private.record_stock_change();
    GRANT INSERT ON inventory TO authenticated;
    CREATE TABLE sale_items(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), product_id uuid);
    CREATE TABLE vendor_transaction_items(product_id uuid, vendor_transaction_id uuid);
    CREATE TABLE vendor_transactions(id uuid PRIMARY KEY, status text);
    CREATE TABLE purchase_orders(id uuid PRIMARY KEY, status text);
    CREATE TABLE purchase_order_items(product_id uuid, purchase_order_id uuid);
    CREATE TABLE warehouse_transfers(product_id uuid, status text);
    CREATE TABLE warehouse_memos(organization_id uuid, status text);
    CREATE TABLE warehouse_memo_effects(product_id uuid);
    CREATE TABLE product_cost_history(product_id uuid, expiry_date date);
    CREATE TABLE audit_logs(organization_id uuid,user_id uuid,action text,resource_type text,
      resource_id uuid,old_values jsonb,new_values jsonb,reason text);
    INSERT INTO organizations VALUES('${org}');
    INSERT INTO users VALUES('${owner}','${org}','business_owner','active');
    INSERT INTO warehouses VALUES('${warehouse}');
    INSERT INTO products(id,organization_id,name,sku,barcode,selling_price,cost_price,status,stock_unit,units_per_pack)
      VALUES('${oldProduct}','${org}','Lace','LACE-1','SCAN-LACE',1500,800,'active','yard',1);
    INSERT INTO inventory(organization_id,product_id,warehouse_id,quantity,min_stock_level)
      VALUES('${org}','${oldProduct}','${warehouse}',5,2);
    INSERT INTO sale_items(product_id) VALUES('${oldProduct}');`);
  await db.exec(readFileSync('supabase/migrations/20261220140000_yard_product_conversion.sql', 'utf8'));
  await db.exec(readFileSync('supabase/migrations/20261224084528_grant_scoped_yard_conversion_guard_read.sql', 'utf8'));
}, 30000);

afterAll(async () => { await db?.close(); });

const snapshot = JSON.stringify([{ warehouse_id: warehouse, quantity: 5 }]);
const convert = (inventory = snapshot) =>
  `SELECT public.convert_yard_product_to_half_yard('${operation}','${oldProduct}',
    'LACE-HALF','${inventory}'::jsonb,'${owner}','Owner approved half-yard replacement') AS id`;

it('rejects stale stock and leaves all records untouched', async () => {
  await expect(db.exec(convert('[]'))).rejects.toThrow('Inventory changed');
  expect((await db.query<{ quantity: number }>('SELECT quantity FROM inventory')).rows).toEqual([{ quantity: 5 }]);
  expect((await db.query('SELECT operation_id FROM product_yard_conversions')).rows).toEqual([]);
});

it('allows an authenticated merchant to initialize stock without exposing conversion details', async () => {
  await db.exec(`INSERT INTO products(id,organization_id,name,sku,status,stock_unit,units_per_pack)
    VALUES ('${newProduct}','${org}','New product','NEW-1','active','piece',1)`);
  await db.exec(`SET request.jwt.claim.sub = '${owner}'; SET ROLE authenticated`);
  try {
    await db.exec(`INSERT INTO inventory(organization_id,product_id,warehouse_id,quantity,min_stock_level)
      VALUES ('${org}','${newProduct}','${warehouse}',3,5)`);
    await expect(db.query('SELECT reason FROM public.product_yard_conversions')).rejects.toThrow('permission denied');
  } finally {
    await db.exec('RESET ROLE; RESET request.jwt.claim.sub');
  }
  try {
    expect((await db.query<{ quantity: number }>(
      `SELECT quantity FROM inventory_movements WHERE product_id='${newProduct}'`,
    )).rows).toEqual([{ quantity: 3 }]);
  } finally {
    await db.exec(`DELETE FROM inventory WHERE product_id='${newProduct}'; DELETE FROM products WHERE id='${newProduct}'`);
  }
});

it('moves current stock atomically while retaining historical sale product and idempotency', async () => {
  const first = await db.query<{ id: string }>(convert());
  const replacement = first.rows[0].id;
  expect((await db.query<{ id: string }>(convert())).rows[0].id).toBe(replacement);
  await expect(db.exec(convert().replace('LACE-HALF', 'DIFFERENT-SKU'))).rejects.toThrow('already used');
  expect((await db.query<{ product_id: string }>('SELECT product_id FROM sale_items')).rows[0].product_id).toBe(oldProduct);
  expect((await db.query<{ product_id: string; quantity: number; min_stock_level: number }>(
    'SELECT product_id,quantity,min_stock_level FROM inventory ORDER BY quantity')).rows).toEqual([
      { product_id: oldProduct, quantity: 0, min_stock_level: 2 },
      { product_id: replacement, quantity: 10, min_stock_level: 4 },
    ]);
  expect((await db.query<{ status: string }>(`SELECT status FROM products WHERE id='${oldProduct}'`)).rows[0].status).toBe('inactive');
  expect((await db.query<{ id: string }>("SELECT id FROM products WHERE barcode='SCAN-LACE'")).rows)
    .toEqual([{ id: replacement }]);
  expect((await db.query<{ product_id: string; quantity: number }>(
    `SELECT product_id,quantity FROM inventory_movements WHERE notes='Whole-yard conversion ${operation}' ORDER BY quantity`)).rows)
    .toEqual([{ product_id: oldProduct, quantity: -5 }, { product_id: replacement, quantity: 10 }]);
  await expect(db.exec(`UPDATE inventory SET quantity=1 WHERE product_id='${oldProduct}'`)).rejects.toThrow('converted');
  await expect(db.exec(`INSERT INTO sale_items(product_id) VALUES('${oldProduct}')`)).rejects.toThrow('converted');
  await expect(db.exec(`UPDATE products SET status='active' WHERE id='${oldProduct}'`)).rejects.toThrow('converted');
  expect((await db.query('SELECT operation_id FROM product_yard_conversions')).rows).toHaveLength(1);
});
