import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const migration = readFileSync('supabase/migrations/20261206180000_repair_private_plan_and_small_tiers.sql', 'utf8');

async function fixture() {
  const db = new PGlite();
  await db.exec(`
    CREATE TABLE organizations (id uuid PRIMARY KEY, name text, subscription_plan_id uuid);
    CREATE TABLE subscription_plans (
      id uuid PRIMARY KEY, name text, price numeric, currency text, billing_cycle text,
      max_cashiers integer, max_products integer, max_warehouses integer,
      features jsonb, is_active boolean, is_popular boolean, trial_days integer
    );
    CREATE TABLE private_subscription_offers (organization_id uuid, plan_id uuid, monthly_price numeric, is_active boolean);
    CREATE TABLE subscription_checkouts (organization_id uuid, plan_id uuid, amount_kobo bigint);
    CREATE TABLE subscriptions (organization_id uuid, plan_id uuid);
    CREATE TABLE subscription_card_mandates (organization_id uuid, plan_id uuid);
    CREATE TABLE merchants (organization_id uuid, subscription_plan_id uuid);
    INSERT INTO organizations VALUES
      ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Marvellous San General Enterprise', NULL),
      ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'Another shop', NULL);
    INSERT INTO subscription_plans VALUES
      ('b4000000-0000-0000-0000-000000000004', 'Growth', 20000, 'NGN', 'monthly', 5, 3000, 6, '["pos","inventory"]', true, false, 30),
      ('c3d4e5f6-a7b8-9012-cdef-123456789012', 'Business', 30000, 'NGN', 'monthly', 10, 5000, -1, '["pos","inventory","advanced_reports"]', true, false, 30),
      ('b6000000-0000-0000-0000-000000000006', 'Marvellous San private agreement', 1500, 'NGN', 'monthly', 2, 200, 1, '["pos","inventory","basic_reports","receipt_printing","daily_summaries"]', true, false, 0),
      ('b7000000-0000-0000-0000-000000000007', 'Small', 3000, 'NGN', 'monthly', 2, 300, 1, '["pos","inventory","basic_reports","receipt_printing","daily_summaries"]', true, false, 0);
    INSERT INTO private_subscription_offers VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'b6000000-0000-0000-0000-000000000006', 45000, true);
    INSERT INTO subscription_checkouts VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'b6000000-0000-0000-0000-000000000006', 4500000);
  `);
  return db;
}

it('restores the private plan and adds separate Lite/Mini IDs without touching the checkout', async () => {
  const db = await fixture();
  try {
    await db.exec(migration);
    const { rows } = await db.query<{ id: string; name: string; price: string; max_products: number; max_cashiers: number; max_warehouses: number; is_active: boolean }>(
      `SELECT id, name, price, max_products, max_cashiers, max_warehouses, is_active FROM subscription_plans WHERE id IN (
        'b6000000-0000-0000-0000-000000000006', 'b7000000-0000-0000-0000-000000000007', 'b8000000-0000-0000-0000-000000000008') ORDER BY id`,
    );
    expect(rows.map(row => [row.name, Number(row.price), row.max_products, row.is_active])).toEqual([
      ['Custom agreement', 45000, 5000, false],
      ['Mini', 3000, 300, true],
      ['Lite', 1000, 100, true],
    ]);
    expect([rows[0].max_cashiers, rows[0].max_warehouses]).toEqual([12, 3]);
    const checkout = await db.query<{ amount_kobo: string }>('SELECT amount_kobo FROM subscription_checkouts');
    expect(Number(checkout.rows[0].amount_kobo)).toBe(4500000);
  } finally { await db.close(); }
}, 30000);

it('uses the audited active Business plan and fails closed if that row changes', async () => {
  const db = await fixture();
  try {
    await db.exec(`UPDATE subscription_plans SET is_active = false WHERE id = 'c3d4e5f6-a7b8-9012-cdef-123456789012'`);
    await expect(db.exec(migration)).rejects.toThrow('query returned no rows');
    await db.exec('ROLLBACK');
    const lite = await db.query(`SELECT id FROM subscription_plans WHERE id = 'b8000000-0000-0000-0000-000000000008'`);
    expect(lite.rows).toHaveLength(0);
  } finally { await db.close(); }
}, 30000);

it('rolls back when another organization references the private plan', async () => {
  const db = await fixture();
  try {
    await db.exec(`INSERT INTO subscriptions VALUES ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'b6000000-0000-0000-0000-000000000006')`);
    await expect(db.exec(migration)).rejects.toThrow('Another organization references the private plan');
    await db.exec('ROLLBACK');
    const { rows } = await db.query<{ price: string; is_active: boolean }>(
      `SELECT price, is_active FROM subscription_plans WHERE id = 'b6000000-0000-0000-0000-000000000006'`,
    );
    expect([Number(rows[0].price), rows[0].is_active]).toEqual([1500, true]);
  } finally { await db.close(); }
}, 30000);
