import type { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';

export const SUPABASE_PGLITE_EXTENSION_STUBS = `
CREATE SCHEMA IF NOT EXISTS storage;
CREATE TABLE IF NOT EXISTS storage.buckets (
  id text PRIMARY KEY,
  name text NOT NULL,
  public boolean NOT NULL DEFAULT false,
  file_size_limit bigint,
  allowed_mime_types text[]
);
CREATE TABLE IF NOT EXISTS storage.objects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bucket_id text,
  name text,
  owner_id text
);
ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
CREATE OR REPLACE FUNCTION storage.foldername(name text) RETURNS text[]
LANGUAGE sql IMMUTABLE AS $$ SELECT string_to_array(name, '/') $$;

CREATE SCHEMA IF NOT EXISTS cron;
CREATE OR REPLACE FUNCTION cron.schedule(job_name text, schedule text, command text)
RETURNS bigint LANGUAGE sql AS $$ SELECT 1::bigint $$;

CREATE SCHEMA IF NOT EXISTS net;
CREATE OR REPLACE FUNCTION net.http_get(
  url text,
  headers jsonb DEFAULT '{}'::jsonb,
  timeout_milliseconds integer DEFAULT 10000
) RETURNS bigint LANGUAGE sql AS $$ SELECT 1::bigint $$;

CREATE SCHEMA IF NOT EXISTS vault;
CREATE TABLE IF NOT EXISTS vault.decrypted_secrets (
  name text,
  decrypted_secret text
);

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    CREATE ROLE service_role;
  END IF;
END $$;
`;

export async function runAllSupabaseMigrations(db: PGlite) {
  await db.exec(SUPABASE_PGLITE_EXTENSION_STUBS);
  for (const file of readdirSync('supabase/migrations').sort()) {
    if (!file.endsWith('.sql')) continue;
    try {
      let sql = readFileSync(`supabase/migrations/${file}`, 'utf8');
      // Pre-existing main migration 20261107190000 assumed transfer_write preceded memo_write,
      // whereas 20261106112119 (memo) ran before 20261106153000 (transfer); align its replace target
      // in the PGlite replay harness without mutating applied migration history.
      if (file === '20261107190000_guard_inventory_only_fields.sql') {
        sql = sql.replaceAll(
          "'THEN RETURN NEW; END IF; IF TG_TABLE_NAME=''inventory'' THEN IF current_setting(''track.memo_write'''",
          "'THEN RETURN NEW; END IF; IF TG_TABLE_NAME=''inventory'' THEN IF current_setting(''track.transfer_write'''",
        );
      }
      await db.exec(sql);
    } catch (error) {
      throw new Error(`Migration ${file}: ${error instanceof Error ? error.message : error}`);
    }
  }
}

export async function runWave1AiMigrations(db: PGlite) {
  await db.exec(readFileSync('src/lib/ai/__tests__/fixtures/stock-review-bootstrap.sql', 'utf8'));
  const accounting = readFileSync('supabase/migrations/014_accounting_controls.sql', 'utf8');
  const ledger = accounting.match(/CREATE FUNCTION track_private\.record_stock_change\(\)[\s\S]*?CREATE TRIGGER stock_ledger[^\n]+/);
  if (!ledger) {
    throw new Error('The accounting ledger trigger changed. Review the stock receipt fixture.');
  }
  await db.exec(`
    ALTER TABLE public.inventory ADD COLUMN IF NOT EXISTS original_device_timestamp timestamptz;
    ALTER TABLE public.inventory_movements ADD COLUMN IF NOT EXISTS original_device_timestamp timestamptz;
    ALTER TABLE public.inventory_movements ENABLE ROW LEVEL SECURITY;
    GRANT INSERT ON public.inventory_movements TO authenticated;
    CREATE POLICY fixture_client_movement ON public.inventory_movements FOR INSERT TO authenticated
      WITH CHECK (organization_id = public.get_user_org_id());
    ${ledger[0]}
  `);
  await db.exec(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role; END IF; END $$;`);
  for (const migration of [
    '20261108090000_purchase_cost_history.sql',
    '20261108160000_ai_owner_access.sql',
    '20261115120000_ai_stock_intake_receipts.sql',
    '20261115130000_ai_new_product_intake.sql',
    '20261116080912_ai_stock_review_approvals.sql',
    '20261124120001_default_ai_stock_review_expiry.sql',
    '20261127122000_ai_stock_delivery_identity.sql',
    '20261127173658_canonical_ai_stock_movements.sql',
    '20261129120000_ai_stock_review_duplicate_resolution.sql',
    '20261130094129_ai_stock_review_deferred_duplicate.sql',
    '20261130180000_ai_config_rls_and_source_purge.sql',
    '20261214120000_ai_conversations_memory_and_updates.sql',
  ]) {
    if (migration === '20261116080912_ai_stock_review_approvals.sql') {
      await db.exec('GRANT ALL ON public.ai_jobs,public.ai_stock_receipts TO authenticated,anon;');
    }
    await db.exec(readFileSync(`supabase/migrations/${migration}`, 'utf8'));
  }
}
