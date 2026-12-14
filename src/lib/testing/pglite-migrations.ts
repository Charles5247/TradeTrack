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
