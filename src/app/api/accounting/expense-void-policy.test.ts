import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('rejects a void whose organization differs from its expense', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE ROLE authenticated;
      CREATE SCHEMA auth;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$
        SELECT '11111111-1111-1111-1111-111111111111'::uuid
      $$;
      CREATE FUNCTION public.get_user_org_id() RETURNS uuid LANGUAGE sql AS $$
        SELECT 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid
      $$;
      CREATE FUNCTION public.is_business_owner() RETURNS boolean LANGUAGE sql AS $$
        SELECT true
      $$;
      CREATE TABLE public.business_expenses(id uuid PRIMARY KEY, organization_id uuid NOT NULL);
      CREATE TABLE public.business_expense_voids(
        id uuid PRIMARY KEY, organization_id uuid NOT NULL,
        expense_id uuid NOT NULL, voided_by uuid NOT NULL, reason text
      );
      GRANT USAGE ON SCHEMA auth TO authenticated;
      GRANT SELECT ON public.business_expenses TO authenticated;
      GRANT INSERT ON public.business_expense_voids TO authenticated;
      ALTER TABLE public.business_expense_voids ENABLE ROW LEVEL SECURITY;
      CREATE POLICY business_expense_voids_insert ON public.business_expense_voids
        FOR INSERT TO authenticated WITH CHECK (true);
      INSERT INTO public.business_expenses VALUES (
        'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
        'cccccccc-cccc-cccc-cccc-cccccccccccc'
      );
      INSERT INTO public.business_expenses VALUES (
        'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee',
        'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
      );
    `);
    const sql = readFileSync('supabase/migrations/20261204130100_expense_void_org_policy.sql', 'utf8');
    await db.exec(sql);
    await db.exec('SET ROLE authenticated');
    await expect(db.exec(`
      INSERT INTO public.business_expense_voids VALUES (
        'dddddddd-dddd-dddd-dddd-dddddddddddd',
        'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
        'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
        '11111111-1111-1111-1111-111111111111', 'incorrect merchant'
      )
    `)).rejects.toThrow();
    await db.exec(`
      INSERT INTO public.business_expense_voids VALUES (
        'ffffffff-ffff-ffff-ffff-ffffffffffff',
        'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
        'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee',
        '11111111-1111-1111-1111-111111111111', 'valid correction'
      )
    `);
  } finally {
    await db.close();
  }
}, 30000);
