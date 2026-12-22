import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { uuid_ossp } from '@electric-sql/pglite/contrib/uuid_ossp';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CUSTOM_AGREEMENT_PLAN_ID,
  LIVE_BUSINESS_PLAN_ID,
  PLAN_ORDER,
  hasAIEntitlement,
  isValidUntilActive,
} from '@/lib/ai/entitlement';

const mock = vi.hoisted(() => ({
  apiContext: vi.fn(),
  rpc: vi.fn(),
  from: vi.fn(),
  serviceRpc: vi.fn(),
}));

vi.mock('@/lib/auth/api-context', () => ({ apiContext: mock.apiContext }));
vi.mock('@/lib/platform/support', () => ({ platformDb: () => ({ rpc: mock.serviceRpc }) }));

import { DELETE as convDelete, PATCH as convPatch } from '@/app/api/ai/conversations/[id]/route';
import { DELETE as memDelete, POST as memPost } from '@/app/api/ai/memory/route';
import { POST as pricePost } from '@/app/api/ai/price-changes/route';

const ORG = '10000000-0000-0000-0000-000000000001';
const FOREIGN_ORG = '10000000-0000-0000-0000-000000000002';
const OWNER = '20000000-0000-0000-0000-000000000001';
const ADMIN = '20000000-0000-0000-0000-000000000002';
const FOREIGN_OWNER = '20000000-0000-0000-0000-000000000004';
const WH_MAIN = '40000000-0000-0000-0000-000000000001';
const WH_ANNEX = '40000000-0000-0000-0000-000000000002';
const PROD_RICE = '30000000-0000-0000-0000-000000000001';
const PROD_OIL = '30000000-0000-0000-0000-000000000002';
const CONV_ID = '30000000-0000-0000-0000-000000000099';
const MEM_ID = '70000000-0000-0000-0000-000000000099';
const OP_ID = '90000000-0000-0000-0000-000000000099';

function makeChain(overrides: Record<string, unknown> = {}) {
  const chain: Record<string, unknown> = {
    select: () => chain,
    insert: () => chain,
    update: () => chain,
    delete: () => chain,
    eq: () => chain,
    neq: () => chain,
    order: () => chain,
    limit: () => chain,
    maybeSingle: async () => ({ data: null, error: null }),
    single: async () => ({ data: null, error: null }),
    then: (resolve: (v: { data: unknown[]; error: null }) => void) => resolve({ data: [], error: null }),
    ...overrides,
  };
  return chain;
}

describe('entitlement parity & lifetime helpers', () => {
  const serverTime = '2026-12-17T12:00:00Z';

  it('grants entitlement to b3/b4/b5, live Business, Custom agreement, and eligible lifetime tiers while excluding Starter/Small/Mini/Lite', () => {
    expect(hasAIEntitlement({ active: true, plan_id: LIVE_BUSINESS_PLAN_ID, server_time: serverTime })).toBe(true);
    expect(hasAIEntitlement({ active: true, plan_id: CUSTOM_AGREEMENT_PLAN_ID, server_time: serverTime })).toBe(true);
    expect(hasAIEntitlement({ active: true, plan_id: PLAN_ORDER[2], server_time: serverTime })).toBe(true);
    expect(hasAIEntitlement({ active: true, plan_id: PLAN_ORDER[3], server_time: serverTime })).toBe(true);
    expect(hasAIEntitlement({ active: true, plan_id: PLAN_ORDER[4], server_time: serverTime })).toBe(true);

    // Excluded tiers (Free b1, Starter b2, Small/Mini b7, Lite b8)
    for (const excluded of [
      PLAN_ORDER[0],
      PLAN_ORDER[1],
      'b7000000-0000-0000-0000-000000000007',
      'b8000000-0000-0000-0000-000000000008',
    ]) {
      expect(hasAIEntitlement({ active: true, plan_id: excluded, server_time: serverTime })).toBe(false);
      expect(hasAIEntitlement({ active: true, plan_id: excluded, billing_cycle: 'lifetime', server_time: serverTime })).toBe(false);
    }

    // Active lifetime with eligible plan or positive ai_monthly_cap
    expect(hasAIEntitlement({
      active: true,
      plan_id: LIVE_BUSINESS_PLAN_ID,
      billing_cycle: 'lifetime',
      valid_until: 'infinity',
      server_time: serverTime,
    })).toBe(true);
    expect(hasAIEntitlement({
      active: true,
      plan_id: 'a2222222-0000-0000-0000-000000000002',
      billing_cycle: 'lifetime',
      ai_monthly_cap: 100,
      server_time: serverTime,
    })).toBe(true);
    expect(hasAIEntitlement({
      active: true,
      plan_id: PLAN_ORDER[1],
      billing_cycle: 'lifetime',
      ai_monthly_cap: 0,
      server_time: serverTime,
    })).toBe(false);
  });

  it('handles Postgres infinity and normal valid_until timestamps in isValidUntilActive', () => {
    expect(isValidUntilActive('infinity', serverTime, 'lifetime')).toBe(true);
    expect(isValidUntilActive('INFINITY', serverTime)).toBe(true);
    expect(isValidUntilActive('infinity', serverTime, 'monthly')).toBe(false);
    expect(isValidUntilActive('2026-12-31T00:00:00Z', serverTime, 'monthly')).toBe(true);
    expect(isValidUntilActive('2026-12-17T12:00:00Z', serverTime, 'monthly')).toBe(false);
    expect(isValidUntilActive(null, serverTime, 'lifetime')).toBe(false);
    expect(isValidUntilActive('infinity', 'invalid-date', 'lifetime')).toBe(false);
  });
});

describe('NDPA owner delete after trial expiry & lifetime price-changes route', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.unstubAllEnvs();
    mock.rpc.mockResolvedValue({
      data: {
        organization_id: ORG,
        active: false,
        plan_id: PLAN_ORDER[0],
        trial_ends_at: '2026-12-01T00:00:00Z',
        server_time: '2026-12-17T12:00:00Z',
      },
      error: null,
    });
    mock.from.mockImplementation(() =>
      makeChain({
        then: (resolve: (v: { data: unknown[]; error: null }) => void) =>
          resolve({ data: [{ id: CONV_ID }], error: null }),
      }),
    );
    mock.apiContext.mockResolvedValue({
      db: { rpc: mock.rpc, from: mock.from },
      org: ORG,
      profile: { id: OWNER, organization_id: ORG, role: 'business_owner', status: 'active' },
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('allows an active Business Owner to DELETE conversations and memory even after trial expiry while keeping PATCH/POST gated', async () => {
    const delConv = await convDelete(
      new Request(`http://localhost/api/ai/conversations/${CONV_ID}`, { method: 'DELETE' }),
      { params: Promise.resolve({ id: CONV_ID }) },
    );
    expect(delConv.status).toBe(200);
    expect(await delConv.json()).toEqual({ deleted: true });

    const delMem = await memDelete(
      new Request(`http://localhost/api/ai/memory?id=${MEM_ID}`, { method: 'DELETE' }),
    );
    expect(delMem.status).toBe(200);
    expect(await delMem.json()).toEqual({ deleted: true });

    // PATCH conversation & POST memory remain blocked when entitlement is expired
    const patchConv = await convPatch(
      new Request(`http://localhost/api/ai/conversations/${CONV_ID}`, {
        method: 'PATCH',
        body: JSON.stringify({ title: 'Should block' }),
      }),
      { params: Promise.resolve({ id: CONV_ID }) },
    );
    expect(patchConv.status).toBe(403);

    const postMem = await memPost(
      new Request('http://localhost/api/ai/memory', {
        method: 'POST',
        body: JSON.stringify({
          category: 'warehouse_default',
          memoryKey: 'main',
          memoryValue: 'Main Store',
        }),
      }),
    );
    expect(postMem.status).toBe(403);
  });

  it('accepts lifetime valid_until=infinity on /api/ai/price-changes and enables writes by default unless explicitly false', async () => {
    mock.rpc.mockResolvedValue({
      data: {
        organization_id: ORG,
        active: true,
        plan_id: LIVE_BUSINESS_PLAN_ID,
        billing_cycle: 'lifetime',
        valid_until: 'infinity',
        server_time: '2026-12-17T12:00:00Z',
      },
      error: null,
    });
    mock.serviceRpc.mockResolvedValue({
      data: {
        operationId: OP_ID,
        job: '50000000-0000-0000-0000-000000000001',
        rowIndex: 0,
        productId: PROD_RICE,
        productName: 'Rice',
        oldPriceMinor: '17000',
        newPriceMinor: '20000',
        reviewDigest: 'a'.repeat(64),
        status: 'prepared',
        expiresAt: '2026-12-17T12:10:00Z',
        completedAt: null,
      },
      error: null,
    });

    const req = () =>
      new Request('https://localhost/api/ai/price-changes', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          host: 'shop.example',
          origin: 'https://shop.example',
          'x-track-expected-owner': OWNER,
          'x-track-expected-organization': ORG,
        },
        body: JSON.stringify({
          action: 'prepare',
          job: '50000000-0000-0000-0000-000000000001',
          rowIndex: 0,
          operationId: OP_ID,
          newPriceMinor: '20000',
        }),
      });

    const okRes = await pricePost(req());
    expect(okRes.status).toBe(200);
    expect(mock.serviceRpc).toHaveBeenCalledWith(
      'manage_ai_price_change',
      expect.objectContaining({ p_access_until: 'infinity' }),
    );

    vi.stubEnv('AI_PRICE_WRITES_ENABLED', 'false');
    const disabledRes = await pricePost(req());
    expect(disabledRes.status).toBe(503);
  });
});

describe('20261217120000_ai_copilot_scale_and_entitlement.sql (PGlite)', () => {
  let db: PGlite;

  async function rpc(name: string, args: unknown[] = [], uid = OWNER): Promise<unknown> {
    await db.exec('SAVEPOINT copilot_rpc;');
    await db.query(`SELECT set_config('test.uid', $1, true)`, [uid]);
    await db.exec('SET LOCAL ROLE authenticated;');
    try {
      const placeholders = args.map((_, i) => `$${i + 1}`).join(',');
      const res = await db.query<{ value: unknown }>(`SELECT public.${name}(${placeholders}) AS value`, args);
      await db.exec('RESET ROLE; RELEASE SAVEPOINT copilot_rpc;');
      return res.rows[0].value;
    } catch (err) {
      await db.exec('ROLLBACK TO SAVEPOINT copilot_rpc; RELEASE SAVEPOINT copilot_rpc; RESET ROLE;');
      throw err;
    }
  }

  beforeAll(async () => {
    db = new PGlite({ extensions: { uuid_ossp, pg_trgm } });
    await db.exec(readFileSync('src/lib/ai/__tests__/fixtures/stock-review-bootstrap.sql', 'utf8'));
    await db.exec(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
          CREATE ROLE service_role;
        END IF;
      END $$;
      CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$
        SELECT '{}'::jsonb
      $$;
      CREATE OR REPLACE FUNCTION public.is_business_owner() RETURNS boolean LANGUAGE sql STABLE AS $$
        SELECT role = 'business_owner' FROM public.users WHERE id = auth.uid()
      $$;
      ALTER TABLE public.organizations
        ADD COLUMN IF NOT EXISTS subscription_status text DEFAULT 'active',
        ADD COLUMN IF NOT EXISTS subscription_plan_id uuid,
        ADD COLUMN IF NOT EXISTS subscription_expires_at timestamptz,
        ADD COLUMN IF NOT EXISTS trial_started_at timestamptz,
        ADD COLUMN IF NOT EXISTS trial_ends_at timestamptz,
        ADD COLUMN IF NOT EXISTS subscription_period_start timestamptz,
        ADD COLUMN IF NOT EXISTS intro_eligible boolean DEFAULT false;
      ALTER TABLE public.subscription_plans
        ADD COLUMN IF NOT EXISTS name text,
        ADD COLUMN IF NOT EXISTS price numeric(12,2) DEFAULT 0,
        ADD COLUMN IF NOT EXISTS currency text DEFAULT 'NGN',
        ADD COLUMN IF NOT EXISTS billing_cycle text DEFAULT 'monthly',
        ADD COLUMN IF NOT EXISTS max_cashiers integer DEFAULT 5,
        ADD COLUMN IF NOT EXISTS max_warehouses integer DEFAULT 3,
        ADD COLUMN IF NOT EXISTS features jsonb DEFAULT '[]'::jsonb,
        ADD COLUMN IF NOT EXISTS is_active boolean DEFAULT true;
      ALTER TABLE public.subscriptions
        ADD COLUMN IF NOT EXISTS starts_at timestamptz DEFAULT now() - interval '1 day',
        ADD COLUMN IF NOT EXISTS created_by uuid,
        ADD COLUMN IF NOT EXISTS billing_cycle text DEFAULT 'monthly';
      CREATE TABLE IF NOT EXISTS public.merchants (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id uuid REFERENCES public.organizations(id),
        state text,
        verification_status text DEFAULT 'verified',
        created_at timestamptz DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS public.private_subscription_offers (
        organization_id uuid PRIMARY KEY,
        plan_id uuid,
        monthly_price numeric(12,2),
        is_active boolean DEFAULT true
      );
      CREATE TABLE IF NOT EXISTS public.subscription_checkouts (
        reference text PRIMARY KEY,
        organization_id uuid,
        status text,
        mode text
      );
      CREATE TABLE IF NOT EXISTS public.payment_transactions (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id uuid,
        amount numeric,
        currency text,
        status text,
        payment_method text,
        reference text UNIQUE,
        provider_reference text,
        provider text,
        plan_id uuid,
        initiated_by uuid,
        metadata jsonb,
        provider_response jsonb
      );
      CREATE TABLE IF NOT EXISTS public.invoices (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id uuid,
        subscription_id uuid,
        payment_transaction_id uuid,
        invoice_number text UNIQUE,
        amount numeric,
        currency text,
        status text,
        paid_at timestamptz
      );
      CREATE TABLE IF NOT EXISTS public.sales (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id uuid NOT NULL REFERENCES public.organizations(id),
        warehouse_id uuid NOT NULL REFERENCES public.warehouses(id),
        subtotal numeric(12,2),
        discount numeric(12,2) DEFAULT 0,
        tax numeric(12,2) DEFAULT 0,
        total numeric(12,2) NOT NULL,
        amount_paid numeric(12,2) NOT NULL DEFAULT 0,
        change_amount numeric(12,2) DEFAULT 0,
        payment_method text NOT NULL DEFAULT 'cash',
        payment_status text DEFAULT 'paid',
        status text NOT NULL DEFAULT 'completed',
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS public.sale_items (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        sale_id uuid NOT NULL REFERENCES public.sales(id),
        product_id uuid NOT NULL REFERENCES public.products(id),
        warehouse_id uuid REFERENCES public.warehouses(id),
        quantity integer NOT NULL,
        unit_price numeric(12,2) NOT NULL,
        cost_price numeric(12,2) NOT NULL DEFAULT 0,
        discount numeric(12,2) DEFAULT 0,
        total numeric(12,2) NOT NULL
      );
      CREATE TABLE IF NOT EXISTS public.financial_reversals (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id uuid NOT NULL REFERENCES public.organizations(id),
        sale_id uuid NOT NULL REFERENCES public.sales(id),
        kind text NOT NULL,
        reason text DEFAULT 'reversal',
        amount numeric(12,2) NOT NULL DEFAULT 0,
        created_by uuid,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS public.ai_conversations (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id uuid NOT NULL REFERENCES public.organizations(id),
        user_id uuid NOT NULL REFERENCES public.users(id),
        title text NOT NULL DEFAULT 'Chat',
        active_canvas jsonb NOT NULL DEFAULT '{"type":"empty"}'::jsonb,
        summary text,
        archived_at timestamptz,
        last_message_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
      );
      CREATE TABLE IF NOT EXISTS public.ai_agent_runs (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id uuid NOT NULL REFERENCES public.organizations(id),
        user_id uuid NOT NULL REFERENCES public.users(id),
        conversation_id uuid,
        provider text NOT NULL DEFAULT 'mock',
        model text NOT NULL DEFAULT 'mock',
        intent text NOT NULL DEFAULT 'chat',
        step_count integer NOT NULL DEFAULT 0,
        tools_called text[] NOT NULL DEFAULT '{}',
        input_tokens integer NOT NULL DEFAULT 0,
        output_tokens integer NOT NULL DEFAULT 0,
        thought_tokens integer NOT NULL DEFAULT 0,
        estimated_cost_usd numeric(10,6) NOT NULL DEFAULT 0,
        latency_ms integer NOT NULL DEFAULT 0,
        outcome text NOT NULL DEFAULT 'completed',
        error_code text,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp()
      );
      ALTER TABLE public.subscription_plans ADD COLUMN IF NOT EXISTS trial_days integer DEFAULT 0;
      UPDATE public.subscription_plans SET name = 'Growth', price = 15000, max_products = 1500, is_active = true
        WHERE id = 'b3000000-0000-0000-0000-000000000003';
      INSERT INTO public.subscription_plans(id, name, price, max_products, max_cashiers, currency, is_active) VALUES
        ('b2000000-0000-0000-0000-000000000002', 'Starter', 8500, 500, 2, 'NGN', true),
        ('b6000000-0000-0000-0000-000000000006', 'Custom agreement', 45000, 5000, 12, 'NGN', false),
        ('b7000000-0000-0000-0000-000000000007', 'Mini', 3000, 300, 2, 'NGN', true),
        ('c3d4e5f6-a7b8-9012-cdef-123456789012', 'Business', 30000, 5000, 12, 'NGN', true),
        ('a2222222-0000-0000-0000-000000000002', 'Standard', 10000, 1500, 3, 'NGN', true),
        ('b3000000-0000-0000-0000-000000000033', 'Growth', 15000, 3000, 5, 'NGN', true)
      ON CONFLICT (id) DO NOTHING;
      UPDATE public.subscription_plans SET max_products = 3000 WHERE id = 'b3000000-0000-0000-0000-000000000003';
      DELETE FROM public.subscription_plans WHERE id = 'b3000000-0000-0000-0000-000000000033';
    `);
    await db.exec(readFileSync('supabase/migrations/20261108160000_ai_owner_access.sql', 'utf8'));
    await db.exec(readFileSync('supabase/migrations/20261204120000_business_expenses.sql', 'utf8'));
    await db.exec(readFileSync('supabase/migrations/20261204121000_sale_payment_breakdown.sql', 'utf8'));
    await db.exec(readFileSync('supabase/migrations/20261216120000_lifetime_founding_offer.sql', 'utf8'));
    await db.exec(readFileSync('supabase/migrations/20261217120000_ai_copilot_scale_and_entitlement.sql', 'utf8'));
  }, 120_000);

  beforeEach(async () => {
    await db.exec(`BEGIN; SELECT set_config('test.uid', '${OWNER}', false);`);
  });

  afterEach(async () => {
    await db.exec('ROLLBACK; RESET ROLE;');
  });

  afterAll(async () => {
    await db?.close();
  });

  it('grants assert_ai_access to Live Business, Custom agreement, and Lifetime >= 1500 while blocking Starter/Small and non-owners', async () => {
    // Starter excluded
    await db.query(`UPDATE public.subscriptions SET plan_id = 'b2000000-0000-0000-0000-000000000002' WHERE organization_id = $1`, [ORG]);
    await expect(rpc('search_ai_catalog', ['Rice', 5])).rejects.toThrow('Growth and above');

    // Live Business c3d4e5f6-... allowed
    await db.query(`UPDATE public.subscriptions SET plan_id = 'c3d4e5f6-a7b8-9012-cdef-123456789012' WHERE organization_id = $1`, [ORG]);
    expect(await rpc('search_ai_catalog', ['Rice', 5])).toMatchObject({ count: 1 });

    // Custom agreement b6000000-... allowed
    await db.query(`UPDATE public.subscriptions SET plan_id = 'b6000000-0000-0000-0000-000000000006' WHERE organization_id = $1`, [ORG]);
    expect(await rpc('search_ai_catalog', ['Rice', 5])).toMatchObject({ count: 1 });

    // Active 1,500-product Lifetime (Standard plan + ai_monthly_cap = 100) allowed even if plan_id is Standard
    await db.query(`
      UPDATE public.subscriptions
      SET plan_id = 'a2222222-0000-0000-0000-000000000002', billing_cycle = 'lifetime', expires_at = NULL
      WHERE organization_id = $1
    `, [ORG]);
    await db.query(`
      INSERT INTO public.lifetime_purchases(organization_id, tier_product_limit, plan_id, state, total_kobo, care_fee_kobo, instalment_count, status, terms_version, accepted_at, accepted_by, activated_at)
      VALUES ($1, 1500, 'a2222222-0000-0000-0000-000000000002', 'kano', 35000000, 4000000, 1, 'active', '2026-12-16', now(), $2, now())
    `, [ORG, OWNER]);
    expect(await rpc('search_ai_catalog', ['Rice', 5])).toMatchObject({ count: 1 });

    // 300-product Mini lifetime (ai_monthly_cap = 0) stays excluded
    await db.query(`UPDATE public.lifetime_purchases SET tier_product_limit = 300, plan_id = 'b7000000-0000-0000-0000-000000000007' WHERE organization_id = $1`, [ORG]);
    await db.query(`UPDATE public.subscriptions SET plan_id = 'b7000000-0000-0000-0000-000000000007' WHERE organization_id = $1`, [ORG]);
    await expect(rpc('search_ai_catalog', ['Rice', 5])).rejects.toThrow('Growth and above');

    // Non-owner rejected even on Growth
    await db.query(`UPDATE public.subscriptions SET plan_id = 'b3000000-0000-0000-0000-000000000003', billing_cycle = 'monthly', expires_at = now() + interval '1 day' WHERE organization_id = $1`, [ORG]);
    await expect(rpc('search_ai_catalog', ['Rice', 5], ADMIN)).rejects.toThrow('Business owner required');
  });

  it('searches >500 products with pg_trgm typos, exact SKU/barcode, and excludes medical & foreign products', async () => {
    // Insert 550 products alphabetically before R-Z + R-Z targets + medical + foreign
    await db.query(`
      INSERT INTO public.products (organization_id, name, sku, barcode, stock_unit, selling_price, cost_price, status, medical_stock_managed)
      SELECT $1, 'AAA Item ' || lpad(g::text, 4, '0'), 'AAA-' || g::text, NULL, 'piece', 500, 300, 'active', false
      FROM generate_series(1, 550) AS g
    `, [ORG]);
    await db.query(`
      INSERT INTO public.products (id, organization_id, name, sku, barcode, stock_unit, selling_price, cost_price, status, medical_stock_managed) VALUES
        ('30000000-0000-0000-0000-000000000101', $1, 'Royal Stallion Rice 50kg', 'RICE-STAL-50', '5901234567890', 'bag', 62000, 54000, 'active', false),
        ('30000000-0000-0000-0000-000000000102', $1, 'Paracetamol Tablet 500mg', 'MED-PARA-1', NULL, 'pack', 1500, 900, 'active', true),
        ('30000000-0000-0000-0000-000000000103', $1, 'Discontinued Rice 25kg', 'OLD-RICE', NULL, 'bag', 30000, 25000, 'inactive', false),
        ('30000000-0000-0000-0000-000000000104', $2, 'Royal Stallion Foreign', 'FOREIGN-RICE', NULL, 'bag', 60000, 50000, 'active', false)
    `, [ORG, FOREIGN_ORG]);

    // Fuzzy typo query past index 500
    const typo = (await rpc('search_ai_catalog', ['Stalion Riec', 10])) as {
      count: number;
      products: Array<{ name: string; sku: string; warehouses: unknown[] }>;
    };
    expect(typo.count).toBeGreaterThanOrEqual(1);
    expect(typo.products[0].name).toBe('Royal Stallion Rice 50kg');
    expect(typo.products.some(p => p.name.includes('Paracetamol'))).toBe(false);
    expect(typo.products.some(p => p.name.includes('Discontinued'))).toBe(false);
    expect(typo.products.some(p => p.name.includes('Foreign'))).toBe(false);

    // Exact barcode lookup
    const byBarcode = (await rpc('search_ai_catalog', ['5901234567890', 5])) as {
      count: number;
      products: Array<{ sku: string }>;
    };
    expect(byBarcode.count).toBe(1);
    expect(byBarcode.products[0].sku).toBe('RICE-STAL-50');

    // Foreign owner sees only foreign products
    const foreignRes = (await rpc('search_ai_catalog', ['Royal Stallion', 5], FOREIGN_OWNER)) as {
      products: Array<{ sku: string }>;
    };
    expect(foreignRes.products.map(p => p.sku)).toEqual(['FOREIGN-RICE']);
  });

  it('computes Africa/Lagos analytics with split payment_breakdown, non-voided expenses, netOperatingProfit, and transferSuggestions', async () => {
    // Make Rice low in Main (stock 2, min 5) and surplus in Annex (stock 25, min 5 -> 2x = 10, surplus = 15)
    await db.query(`UPDATE public.inventory SET quantity = 2, min_stock_level = 5 WHERE product_id = $1 AND warehouse_id = $2`, [PROD_RICE, WH_MAIN]);
    await db.query(`INSERT INTO public.inventory(organization_id, product_id, warehouse_id, quantity, min_stock_level) VALUES ($1, $2, $3, 25, 5)`, [ORG, PROD_RICE, WH_ANNEX]);

    // 2026-12-14T23:30:00Z is 2026-12-15 00:30 WAT (Africa/Lagos)!
    // Split sale: 10,000 cash + 5,000 transfer + 5,000 pos_terminal = 20,000
    await db.query(`
      INSERT INTO public.sales(id, organization_id, warehouse_id, subtotal, discount, tax, total, amount_paid, change_amount, payment_method, payment_breakdown, status, created_at) VALUES
        ('50000000-0000-0000-0000-000000000001', $1, $2, 20000, 0, 0, 20000, 20000, 0, 'split', '{"cash":10000,"transfer":5000,"pos_terminal":5000}'::jsonb, 'completed', '2026-12-14T23:30:00Z'),
        ('50000000-0000-0000-0000-000000000002', $1, $2, 5000, 0, 0, 5000, 5000, 0, 'cash', NULL, 'completed', '2026-12-15T10:00:00Z'),
        ('50000000-0000-0000-0000-000000000003', $1, $2, 9999, 0, 0, 9999, 9999, 0, 'transfer', NULL, 'completed', '2026-12-15T11:00:00Z')
    `, [ORG, WH_MAIN]);

    // Sale 1: Rice qty 2 @ 10,000 (cost 6,000 => profit 8,000)
    // Sale 2: Oil qty 1 @ 5,000 (cost 0 => uncosted)
    await db.query(`UPDATE public.products SET cost_price = 6000 WHERE id = $1`, [PROD_RICE]);
    await db.query(`UPDATE public.products SET cost_price = 0 WHERE id = $1`, [PROD_OIL]);
    await db.query(`
      INSERT INTO public.sale_items(sale_id, product_id, warehouse_id, quantity, unit_price, cost_price, discount, total) VALUES
        ('50000000-0000-0000-0000-000000000001', $1, $2, 2, 10000, 6000, 0, 20000),
        ('50000000-0000-0000-0000-000000000002', $3, $2, 1, 5000, 0, 0, 5000),
        ('50000000-0000-0000-0000-000000000003', $1, $2, 1, 9999, 6000, 0, 9999)
    `, [PROD_RICE, WH_MAIN, PROD_OIL]);

    // Void sale #3, keep vendor_payment_correction on #2
    await db.query(`
      INSERT INTO public.financial_reversals(organization_id, sale_id, kind, reason, amount, created_by, created_at) VALUES
        ($1, '50000000-0000-0000-0000-000000000003', 'void', 'Duplicate', -9999, $2, '2026-12-15T11:05:00Z'),
        ($1, '50000000-0000-0000-0000-000000000002', 'vendor_payment_correction', 'Settled', 0, $2, '2026-12-15T11:10:00Z')
    `, [ORG, OWNER]);

    // Expenses: 2,500 utilities (valid) + 1,000 transport (voided)
    await db.query(`
      INSERT INTO public.business_expenses(id, organization_id, recorded_by, incurred_at, amount, payment_source, category, description) VALUES
        ('61000000-0000-0000-0000-000000000001', $1, $2, '2026-12-15T08:00:00Z', 2500, 'cash', 'utilities', 'Generator fuel'),
        ('61000000-0000-0000-0000-000000000002', $1, $2, '2026-12-15T09:00:00Z', 1000, 'cash', 'transport', 'Wrong entry')
    `, [ORG, OWNER]);
    await db.query(`
      INSERT INTO public.business_expense_voids(organization_id, expense_id, voided_by, reason)
      VALUES ($1, '61000000-0000-0000-0000-000000000002', $2, 'Duplicate expense')
    `, [ORG, OWNER]);

    const res = (await rpc('get_ai_business_analytics', [
      '2026-12-15',
      '2026-12-15',
      '2026-12-14',
      '2026-12-14',
      null,
    ])) as {
      timezone: string;
      kpis: {
        netRevenue: number;
        transactionCount: number;
        grossProfit: number;
        totalExpenses: number;
        expenseCount: number;
        netOperatingProfit: number;
        cashCollected: number;
        transferCollected: number;
        posTerminalCollected: number;
        splitUnallocated: number;
        reversalsCount: number;
        reversalsTotal: number;
      };
      dailySeries: Array<{ date: string; netRevenue: number; transactions: number }>;
      expensesByCategory: Array<{ category: string; amount: number; count: number }>;
      transferSuggestions: Array<{
        productId: string;
        fromWarehouseId: string;
        toWarehouseId: string;
        availableSurplus: number;
        suggestedTransferQty: number;
      }>;
    };

    expect(res.timezone).toBe('Africa/Lagos');
    expect(res.kpis.netRevenue).toBe(25000);
    expect(res.kpis.transactionCount).toBe(2);
    expect(res.kpis.grossProfit).toBe(8000);
    expect(res.kpis.totalExpenses).toBe(2500);
    expect(res.kpis.expenseCount).toBe(1);
    expect(res.kpis.netOperatingProfit).toBe(5500);
    // Split (10k cash + 5k transfer + 5k pos) + Cash (5k) = 15k cash, 5k transfer, 5k pos
    expect(res.kpis.cashCollected).toBe(15000);
    expect(res.kpis.transferCollected).toBe(5000);
    expect(res.kpis.posTerminalCollected).toBe(5000);
    expect(res.kpis.splitUnallocated).toBe(0);
    expect(res.kpis.reversalsCount).toBe(1);
    expect(res.kpis.reversalsTotal).toBe(9999);
    // 2026-12-14T23:30:00Z grouped into 2026-12-15 WAT
    expect(res.dailySeries).toEqual([
      expect.objectContaining({ date: '2026-12-15', netRevenue: 25000, transactions: 2 }),
    ]);
    expect(res.expensesByCategory).toEqual([{ category: 'utilities', amount: 2500, count: 1 }]);
    expect(res.transferSuggestions).toEqual([
      expect.objectContaining({
        productId: PROD_RICE,
        fromWarehouseId: WH_ANNEX,
        toWarehouseId: WH_MAIN,
        availableSurplus: 15,
        suggestedTransferQty: 8,
      }),
    ]);
  });

  it('enforces hourly bucket limits and lifetime monthly caps in check_ai_usage_quota', async () => {
    await db.query(`
      INSERT INTO public.ai_agent_runs(organization_id, user_id, intent, outcome) VALUES
        ($1, $2, 'chat', 'completed'),
        ($1, $2, 'analytics', 'completed'),
        ($1, $2, 'transcribe', 'completed')
    `, [ORG, OWNER]);

    const chatOk = (await rpc('check_ai_usage_quota', ['chat', 40])) as {
      allowed: boolean;
      hourlyCount: number;
      monthlyCount: number;
      monthlyCap: number | null;
      reason: string | null;
    };
    expect(chatOk).toEqual({
      allowed: true,
      hourlyCount: 2,
      hourlyLimit: 40,
      monthlyCount: 3,
      monthlyCap: null,
      reason: null,
    });

    const transcribeLimited = (await rpc('check_ai_usage_quota', ['transcribe', 1])) as {
      allowed: boolean;
      hourlyCount: number;
      reason: string | null;
    };
    expect(transcribeLimited).toMatchObject({
      allowed: false,
      hourlyCount: 1,
      reason: 'hourly_limit',
    });

    // Attach active 1500-product lifetime tier (ai_monthly_cap = 100) and verify monthly cap enforcement
    await db.query(`
      INSERT INTO public.lifetime_purchases(organization_id, tier_product_limit, plan_id, state, total_kobo, care_fee_kobo, instalment_count, status, terms_version, accepted_at, accepted_by, activated_at)
      VALUES ($1, 1500, 'a2222222-0000-0000-0000-000000000002', 'kano', 35000000, 4000000, 1, 'active', '2026-12-16', now(), $2, now())
    `, [ORG, OWNER]);
    await db.query(`
      INSERT INTO public.ai_agent_runs(organization_id, user_id, intent, outcome, created_at)
      SELECT $1, $2, 'chat', 'completed', clock_timestamp() - interval '2 days'
      FROM generate_series(1, 97)
    `, [ORG, OWNER]);

    const monthlyHit = (await rpc('check_ai_usage_quota', ['chat', 40])) as {
      allowed: boolean;
      hourlyCount: number;
      monthlyCount: number;
      monthlyCap: number | null;
      reason: string | null;
    };
    expect(monthlyHit).toEqual({
      allowed: false,
      hourlyCount: 2,
      hourlyLimit: 40,
      monthlyCount: 100,
      monthlyCap: 100,
      reason: 'monthly_cap',
    });
  });
});
