import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { expect, it } from 'vitest';

const migration = readFileSync('supabase/migrations/20261220130000_category_merge_redirect.sql', 'utf8');
const org = '10000000-0000-0000-0000-000000000001';
const otherOrg = '10000000-0000-0000-0000-000000000002';
const owner = '20000000-0000-0000-0000-000000000001';
const staff = '20000000-0000-0000-0000-000000000002';
const source = '30000000-0000-0000-0000-000000000001';
const target = '30000000-0000-0000-0000-000000000002';
const foreign = '30000000-0000-0000-0000-000000000003';

async function fixture() {
  const db = new PGlite();
  await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE SCHEMA auth; CREATE SCHEMA track_private;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.user_id', true), '')::uuid $$;
    CREATE TABLE public.users(id uuid PRIMARY KEY, organization_id uuid NOT NULL, role text NOT NULL, status text NOT NULL);
    CREATE TABLE public.categories(id uuid PRIMARY KEY, organization_id uuid NOT NULL, name text NOT NULL, merged_into uuid REFERENCES public.categories(id), description text, color text, created_at timestamptz DEFAULT now());
    CREATE TABLE public.products(id uuid PRIMARY KEY, organization_id uuid NOT NULL, category_id uuid REFERENCES public.categories(id));
    CREATE TABLE public.audit_logs(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL, user_id uuid, action text, resource_type text, resource_id uuid, old_values jsonb, new_values jsonb, reason text);
    INSERT INTO public.users VALUES ('${owner}','${org}','business_owner','active'),('${staff}','${org}','cashier','active');
    INSERT INTO public.categories(id,organization_id,name,merged_into) VALUES ('${source}','${org}',' Lace ',NULL),('${target}','${org}','lace',NULL),('${foreign}','${otherOrg}','lace',NULL);
    INSERT INTO public.products VALUES (gen_random_uuid(),'${org}','${source}');
    GRANT SELECT, UPDATE, INSERT ON public.categories TO authenticated;`);
  // Fixture defines the new column; replay the migration from its function declarations.
  await db.exec(migration.slice(migration.indexOf('CREATE INDEX')));
  return db;
}

it('moves products atomically, retains source ID, and redirects a later offline product write', async () => {
  const db = await fixture();
  try {
    await db.exec(`SELECT set_config('request.user_id','${owner}',false)`);
    const result = await db.query<{ merge_duplicate_categories: number }>(`SELECT public.merge_duplicate_categories('${source}','${target}')`);
    expect(result.rows[0].merge_duplicate_categories).toBe(1);
    await db.exec(`INSERT INTO public.products VALUES (gen_random_uuid(),'${org}','${source}')`);
    const products = await db.query<{ count: number }>(`SELECT count(*)::int AS count FROM public.products WHERE category_id='${target}'`);
    expect(products.rows[0].count).toBe(2);
    const retired = await db.query<{ merged_into: string }>(`SELECT merged_into FROM public.categories WHERE id='${source}'`);
    expect(retired.rows[0].merged_into).toBe(target);
    await expect(db.query(`DELETE FROM public.categories WHERE id='${source}'`)).rejects.toThrow('cannot be deleted');
    await expect(db.query(`DELETE FROM public.categories WHERE id='${target}'`)).rejects.toThrow('cannot be deleted');
  } finally { await db.close(); }
}, 20000);

it('rejects staff and cross-organization merges', async () => {
  const db = await fixture();
  try {
    await db.exec(`SELECT set_config('request.user_id','${staff}',false)`);
    await expect(db.query(`SELECT public.merge_duplicate_categories('${source}','${target}')`)).rejects.toThrow('Permission denied');
    await db.exec(`SELECT set_config('request.user_id','${owner}',false)`);
    await expect(db.query(`SELECT public.merge_duplicate_categories('${foreign}','${target}')`)).rejects.toThrow('unavailable');
  } finally { await db.close(); }
}, 20000);

it('rejects a forged internal merge flag and direct alias update', async () => {
  const db = await fixture();
  try {
    await db.exec(`SELECT set_config('request.user_id','${owner}',false)`);
    await db.exec(`SELECT set_config('trackasuwa.category_merge','on',false)`);
    await db.exec('SET ROLE authenticated');
    await expect(db.query(`UPDATE public.categories SET merged_into='${target}' WHERE id='${source}'`)).rejects.toThrow('permission denied');
    await expect(db.query(`INSERT INTO public.categories(id,organization_id,name,merged_into)
      VALUES (gen_random_uuid(),'${org}','lace','${target}')`)).rejects.toThrow('permission denied');
    // Product form queues ordinary category inserts as upserts for retry.
    await db.query(`INSERT INTO public.categories(id,organization_id,name)
      VALUES (gen_random_uuid(),'${org}','cotton') ON CONFLICT (id) DO UPDATE SET name=excluded.name`);
    await db.exec('RESET ROLE');
    const row = await db.query<{ merged_into: string | null }>(`SELECT merged_into FROM public.categories WHERE id='${source}'`);
    expect(row.rows[0].merged_into).toBeNull();
  } finally { await db.close(); }
}, 20000);
