import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { expect, it } from 'vitest';

const migration = readFileSync('supabase/migrations/20261220120000_marvellous_private_lifetime_poster.sql', 'utf8');
const org = '10000000-0000-0000-0000-000000000001';

async function fixture(price: number) {
  const db = new PGlite();
  await db.exec(`CREATE ROLE service_role; CREATE ROLE anon; CREATE ROLE authenticated;
    CREATE TABLE public.organizations(id uuid PRIMARY KEY, name text NOT NULL);
    CREATE TABLE public.private_subscription_offers(organization_id uuid PRIMARY KEY, is_active boolean NOT NULL, monthly_price numeric NOT NULL);
    INSERT INTO public.organizations VALUES ('${org}', 'Marvellous San General Enterprise');
    INSERT INTO public.private_subscription_offers VALUES ('${org}', true, ${price});`);
  return db;
}

it('creates only the approved organization-scoped informational offer', async () => {
  const db = await fixture(45000);
  try {
    await db.exec(migration);
    const result = await db.query<{ organization_id: string; split_initial_kobo: number; full_instalments: number }>(
      'SELECT organization_id,split_initial_kobo,full_instalments FROM public.lifetime_private_posters');
    expect(result.rows).toEqual([{ organization_id: org, split_initial_kobo: 20000000, full_instalments: 4 }]);
  } finally { await db.close(); }
}, 20000);

it('rejects a changed monthly agreement without leaving a poster table', async () => {
  const db = await fixture(1500);
  try {
    await expect(db.exec(migration)).rejects.toThrow('monthly private offer differs');
    await db.exec('ROLLBACK');
    const result = await db.query<{ exists: boolean }>(
      "SELECT to_regclass('public.lifetime_private_posters') IS NOT NULL AS exists");
    expect(result.rows[0].exists).toBe(false);
  } finally { await db.close(); }
}, 20000);
