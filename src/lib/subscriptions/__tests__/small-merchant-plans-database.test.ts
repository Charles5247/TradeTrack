import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { billingPrice } from '../billing-cycle';

it('adds the paid bands, keeps subscription references, and prices checkout periods from the catalog', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE subscription_plans (
        id uuid PRIMARY KEY, name text NOT NULL, price numeric NOT NULL,
        currency text NOT NULL, billing_cycle text NOT NULL,
        max_cashiers integer NOT NULL, max_products integer NOT NULL,
        max_warehouses integer NOT NULL, features jsonb NOT NULL,
        is_active boolean NOT NULL, is_popular boolean NOT NULL, trial_days integer NOT NULL
      );
      CREATE TABLE subscriptions (id uuid PRIMARY KEY, plan_id uuid REFERENCES subscription_plans(id));
      INSERT INTO subscription_plans VALUES (
        'b2000000-0000-0000-0000-000000000002', 'Starter', 5000, 'NGN',
        'monthly', 2, 300, 1, '["pos","inventory","basic_reports","receipt_printing","daily_summaries"]', true, false, 0
      );
      INSERT INTO subscriptions VALUES (
        '11111111-1111-1111-1111-111111111111',
        'b2000000-0000-0000-0000-000000000002'
      );
    `);
    const sql = readFileSync('supabase/migrations/20261204130000_small_merchant_paid_plans.sql', 'utf8');
    await db.exec(sql);
    const { rows } = await db.query<{ name: string; price: string; max_products: number; max_cashiers: number; features: string[] }>(
      `SELECT name, price, max_products, max_cashiers, features FROM subscription_plans WHERE name IN ('Micro','Small','Starter') ORDER BY price`,
    );
    expect(rows.map(row => [row.name, Number(row.price), row.max_products])).toEqual([
      ['Micro', 1500, 200],
      ['Small', 3000, 300],
      ['Starter', 8500, 500],
    ]);
    expect(rows.map(row => row.max_cashiers)).toEqual([2, 2, 2]);
    expect(rows.every(row => row.features.includes('receipt_printing') && row.features.includes('daily_summaries'))).toBe(true);
    expect(billingPrice(Number(rows[0].price), 'yearly')).toBe(14400);
    expect(billingPrice(Number(rows[1].price), 'yearly')).toBe(28800);
    expect(billingPrice(Number(rows[2].price), 'yearly')).toBe(81600);
    const existing = await db.query<{ plan_id: string }>('SELECT plan_id FROM subscriptions');
    expect(existing.rows[0].plan_id).toBe('b2000000-0000-0000-0000-000000000002');
  } finally {
    await db.close();
  }
}, 30000);
