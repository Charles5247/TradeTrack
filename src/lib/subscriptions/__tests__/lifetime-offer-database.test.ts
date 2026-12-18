import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const migration = readFileSync('supabase/migrations/20261216120000_lifetime_founding_offer.sql', 'utf8');
const anyCountMigration = readFileSync('supabase/migrations/20261218120000_lifetime_offer_any_current_product_count.sql', 'utf8');
const org = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const owner = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const platform = 'cccccccc-cccc-cccc-cccc-cccccccccccc';

async function fixture(withNamedCycleConstraint = false) {
  const db = new PGlite();
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE SCHEMA auth; CREATE SCHEMA track_private;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$;
    CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql AS $$ SELECT '{}'::jsonb $$;
    CREATE TABLE public.organizations(id uuid PRIMARY KEY,subscription_status text DEFAULT 'trial',subscription_plan_id uuid,
      subscription_expires_at timestamptz,trial_started_at timestamptz,trial_ends_at timestamptz,
      subscription_period_start timestamptz,intro_eligible boolean DEFAULT false);
    CREATE TABLE public.users(id uuid PRIMARY KEY,organization_id uuid,role text,status text DEFAULT 'active');
    ALTER TABLE public.users ADD COLUMN email text;
    CREATE TABLE public.notifications(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid,user_id uuid,
      recipient_role text,type text,title text,message text,body text,severity text,entity_type text,entity_id uuid,
      dedupe_key text,data jsonb);
    CREATE UNIQUE INDEX notifications_dedupe_key ON public.notifications(organization_id,dedupe_key) WHERE dedupe_key IS NOT NULL;
    CREATE TABLE public.notification_delivery_outbox(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),notification_id uuid,
      organization_id uuid,channel text,UNIQUE(notification_id,channel));
    CREATE TABLE public.merchants(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid,state text,
      created_at timestamptz DEFAULT now(),verification_status text DEFAULT 'verified');
    CREATE TABLE public.products(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid);
    CREATE TABLE public.subscription_plans(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),name text,max_products integer,
      max_cashiers integer,currency text,is_active boolean);
    CREATE TABLE public.private_subscription_offers(organization_id uuid,is_active boolean);
    CREATE TABLE public.subscription_checkouts(reference text,organization_id uuid,status text,mode text);
    CREATE TABLE public.subscriptions(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid,plan_id uuid,
      status text,starts_at timestamptz,expires_at timestamptz NOT NULL,created_by uuid,created_at timestamptz DEFAULT now(),
      billing_cycle text DEFAULT 'monthly');
    CREATE TABLE public.payment_transactions(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid,
      amount numeric,currency text,status text,payment_method text,reference text UNIQUE,provider_reference text,
      provider text,plan_id uuid,initiated_by uuid,metadata jsonb,provider_response jsonb);
    CREATE TABLE public.invoices(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid,
      subscription_id uuid,payment_transaction_id uuid,invoice_number text UNIQUE,amount numeric,
      currency text,status text,paid_at timestamptz);
    CREATE TABLE public.audit_logs(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid,user_id uuid,
      action text,resource_type text,resource_id uuid,old_values jsonb,new_values jsonb,reason text);
    INSERT INTO public.organizations(id,trial_started_at,trial_ends_at) VALUES
      ('${org}',now()-interval '2 days',now()+interval '28 days');
    INSERT INTO public.users(id,organization_id,role) VALUES
      ('${owner}','${org}','business_owner'),('${platform}',NULL,'platform_owner');
    UPDATE public.users SET email='owner@example.com' WHERE id='${owner}';
    INSERT INTO public.merchants(organization_id,state) VALUES ('${org}',' KaDuNa ');
    INSERT INTO public.subscription_plans(name,max_products,max_cashiers,currency,is_active) VALUES
      ('Mini',300,2,'NGN',true),('Starter',500,2,'NGN',true),('Standard',1500,3,'NGN',true),
      ('Growth',3000,5,'NGN',true),('Business',5000,10,'NGN',true);
    INSERT INTO public.products(organization_id) SELECT '${org}'::uuid FROM generate_series(1,101);
  `);
  if (withNamedCycleConstraint) await db.exec(`ALTER TABLE subscriptions ADD CONSTRAINT subscriptions_billing_cycle_check
    CHECK (billing_cycle IN ('monthly','quarterly','biannual','yearly'))`);
  await db.exec(migration);
  return db;
}

it('accepts both existing and absent named billing-cycle constraints', async () => {
  const db = await fixture(true);
  try {
    const { rows } = await db.query<{ constraint_definition: string }>(
      `SELECT pg_get_constraintdef(oid) AS constraint_definition FROM pg_constraint
       WHERE conrelid='public.subscriptions'::regclass AND conname='subscriptions_billing_cycle_check'`);
    expect(rows[0].constraint_definition).toContain('lifetime');
  } finally { await db.close(); }
}, 30000);

it('allows one product to reserve any fitting tier after the forward migration', async () => {
  const db = await fixture();
  try {
    await db.exec(anyCountMigration);
    await db.exec(`DELETE FROM public.products WHERE organization_id='${org}'`);
    await db.exec(`INSERT INTO public.products(organization_id) VALUES ('${org}')`);
    const result = await db.query<{ create_lifetime_purchase: string }>(
      `SELECT public.create_lifetime_purchase($1,$2,1500,4,'2026-12-16')`, [org,owner]);
    expect(result.rows[0].create_lifetime_purchase).toBeTruthy();
  } finally { await db.close(); }
}, 30000);

it('keeps normal checkout available without an offer and blocks overlap after reservation', async () => {
  const db = await fixture();
  try {
    await db.exec(`INSERT INTO subscription_checkouts(reference,organization_id,status,mode)
      VALUES('normal-before','${org}','paid','live')`);
    await db.query(`SELECT public.create_lifetime_purchase($1,$2,300,1,'2026-12-16')`,[org,owner]);
    await expect(db.exec(`INSERT INTO subscription_checkouts(reference,organization_id,status,mode)
      VALUES('normal-after','${org}','pending','live')`))
      .rejects.toThrow('Resolve the lifetime offer');
  } finally { await db.close(); }
}, 30000);

it('seeds one guarded price and AI cap per tier', async () => {
  const db = await fixture();
  try {
    const { rows } = await db.query<{ product_limit: number; price_kobo: string; ai_monthly_cap: number }>(
      'SELECT product_limit,price_kobo,ai_monthly_cap FROM lifetime_offer_tiers ORDER BY product_limit');
    expect(rows.map(row => [row.product_limit,Number(row.price_kobo),row.ai_monthly_cap])).toEqual([
      [300,10000000,0],[500,20000000,0],[1500,35000000,100],[3000,45000000,200],[5000,70000000,400],
    ]);
  } finally { await db.close(); }
}, 30000);

it('uses the merchant state, exact schedule and owner role while preserving current access pending payment', async () => {
  const db = await fixture();
  try {
    const purchase = await db.query<{ create_lifetime_purchase: string }>(
      `SELECT public.create_lifetime_purchase($1,$2,300,4,'2026-12-16')`, [org,owner]);
    const id = purchase.rows[0].create_lifetime_purchase;
    const { rows } = await db.query<{ amount_kobo: string; status: string }>(
      `SELECT i.amount_kobo,p.status FROM lifetime_instalments i JOIN lifetime_purchases p ON p.id=i.purchase_id
       WHERE p.id=$1 ORDER BY i.sequence`, [id]);
    expect(rows).toHaveLength(4);
    expect(rows.reduce((sum,row) => sum + Number(row.amount_kobo),0)).toBe(10000000);
    expect(rows[0].status).toBe('pending');
    await expect(db.query(`SELECT public.create_lifetime_purchase($1,$2,300,4,'2026-12-16')`, [org,platform]))
      .rejects.toThrow('Business owner required');
  } finally { await db.close(); }
}, 30000);

it('enforces state, closing date and global slot cap server-side', async () => {
  const db = await fixture();
  try {
    await db.exec(`UPDATE merchants SET state='Lagos'`);
    await expect(db.query(`SELECT public.create_lifetime_purchase($1,$2,300,1,'2026-12-16')`, [org,owner]))
      .rejects.toThrow('Eligible state required');
    await db.exec(`UPDATE merchants SET state='Kano'; UPDATE lifetime_offer_settings SET closes_at=now()-interval '1 day'`);
    await expect(db.query(`SELECT public.create_lifetime_purchase($1,$2,300,1,'2026-12-16')`, [org,owner]))
      .rejects.toThrow('Lifetime offer closed');
    await db.exec(`UPDATE lifetime_offer_settings SET closes_at=now()+interval '1 day',slot_cap=1`);
    await db.query(`SELECT public.create_lifetime_purchase($1,$2,300,2,'2026-12-16')`, [org,owner]);
    await expect(db.query(`SELECT public.create_lifetime_purchase($1,$2,300,2,'2026-12-16')`, [org,owner]))
      .rejects.toThrow('Lifetime offer full');
  } finally { await db.close(); }
}, 30000);

it('finalizes each verified instalment once and activates lifetime only after the last one', async () => {
  const db = await fixture();
  try {
    await db.exec(`UPDATE merchants SET state='Kano'`);
    const created = await db.query<{ create_lifetime_purchase: string }>(
      `SELECT public.create_lifetime_purchase($1,$2,300,2,'2026-12-16')`, [org,owner]);
    const id = created.rows[0].create_lifetime_purchase;
    for (let n=1; n<=2; n++) {
      const reference = `TT-00000000-0000-0000-0000-00000000000${n}`;
      await db.query(`SELECT public.reserve_lifetime_checkout($1,$2,'live','box')`, [id,reference]);
      const first = await db.query<{ finalize_lifetime_checkout: { already_processed: boolean } }>(
        `SELECT public.finalize_lifetime_checkout($1,5000000,'{}'::jsonb)`, [reference]);
      expect(first.rows[0].finalize_lifetime_checkout.already_processed).toBe(false);
      const replay = await db.query<{ finalize_lifetime_checkout: { already_processed: boolean } }>(
        `SELECT public.finalize_lifetime_checkout($1,5000000,'{}'::jsonb)`, [reference]);
      expect(replay.rows[0].finalize_lifetime_checkout.already_processed).toBe(true);
      const state = await db.query<{ status: string }>('SELECT status FROM lifetime_purchases WHERE id=$1',[id]);
      expect(state.rows[0].status).toBe(n===2 ? 'active' : 'pending');
    }
    const subscriptions = await db.query<{ expires_at: string | null; billing_cycle: string }>(
      `SELECT expires_at,billing_cycle FROM subscriptions WHERE organization_id=$1`,[org]);
    expect(subscriptions.rows).toEqual([{ expires_at: null, billing_cycle: 'lifetime' }]);
    const invoices = await db.query<{ invoice_number: string }>(
      `SELECT invoice_number FROM invoices WHERE organization_id=$1 ORDER BY invoice_number`,[org]);
    expect(invoices.rows).toHaveLength(2);
  } finally { await db.close(); }
}, 30000);

it('restricts manual bank recording to platform owner and prevents duplicate references', async () => {
  const db = await fixture();
  try {
    const created = await db.query<{ create_lifetime_purchase: string }>(
      `SELECT public.create_lifetime_purchase($1,$2,300,1,'2026-12-16')`, [org,owner]);
    const id = created.rows[0].create_lifetime_purchase;
    const instalment = await db.query<{ id: string }>('SELECT id FROM lifetime_instalments WHERE purchase_id=$1',[id]);
    const installmentId = instalment.rows[0].id;
    await expect(db.query(`SELECT public.record_lifetime_bank_transfer($1,$2,'bank-123',10000000)`,[installmentId,owner]))
      .rejects.toThrow('Platform owner required');
    await db.query(`SELECT public.record_lifetime_bank_transfer($1,$2,'bank-123',10000000)`,[installmentId,platform]);
    await expect(db.query(`SELECT public.record_lifetime_bank_transfer($1,$2,'bank-123',10000000)`,[installmentId,platform]))
      .rejects.toThrow('Instalment cannot be recorded');
    const result = await db.query<{ status: string }>('SELECT status FROM lifetime_purchases WHERE id=$1',[id]);
    expect(result.rows[0].status).toBe('active');
    const invoice = await db.query<{ invoice_number: string }>(
      `SELECT invoice_number FROM invoices WHERE organization_id=$1`,[org]);
    expect(invoice.rows).toEqual([{ invoice_number: 'INV-bank-123' }]);
  } finally { await db.close(); }
}, 30000);

it('charges only the tier difference and updates access after one verified upgrade payment', async () => {
  const db = await fixture();
  try {
    const created = await db.query<{ create_lifetime_purchase: string }>(
      `SELECT public.create_lifetime_purchase($1,$2,300,1,'2026-12-16')`, [org,owner]);
    const purchaseId = created.rows[0].create_lifetime_purchase;
    const firstReference = 'TT-00000000-0000-0000-0000-000000000010';
    await db.query(`SELECT public.reserve_lifetime_checkout($1,$2,'live','box')`, [purchaseId,firstReference]);
    await db.query(`SELECT public.finalize_lifetime_checkout($1,10000000,'{}'::jsonb)`, [firstReference]);
    const upgrade = await db.query<{ create_lifetime_upgrade: string }>(
      `SELECT public.create_lifetime_upgrade($1,$2,500,'2026-12-16')`, [purchaseId,owner]);
    const upgradeId = upgrade.rows[0].create_lifetime_upgrade;
    const reference = 'TT-00000000-0000-0000-0000-000000000011';
    const reserved = await db.query<{ reserve_lifetime_upgrade_checkout: { amount_kobo: number } }>(
      `SELECT public.reserve_lifetime_upgrade_checkout($1,$2,'live','box')`, [upgradeId,reference]);
    expect(reserved.rows[0].reserve_lifetime_upgrade_checkout.amount_kobo).toBe(10000000);
    const completed = await db.query<{ finalize_lifetime_checkout: { already_processed: boolean } }>(
      `SELECT public.finalize_lifetime_checkout($1,10000000,'{}'::jsonb)`, [reference]);
    expect(completed.rows[0].finalize_lifetime_checkout.already_processed).toBe(false);
    const replay = await db.query<{ finalize_lifetime_checkout: { already_processed: boolean } }>(
      `SELECT public.finalize_lifetime_checkout($1,10000000,'{}'::jsonb)`, [reference]);
    expect(replay.rows[0].finalize_lifetime_checkout.already_processed).toBe(true);
    const { rows } = await db.query<{ tier_product_limit: number; care_fee_kobo: string; max_products: number }>(
      `SELECT p.tier_product_limit,p.care_fee_kobo,sp.max_products FROM lifetime_purchases p
       JOIN subscriptions s ON s.id=p.subscription_id JOIN subscription_plans sp ON sp.id=s.plan_id WHERE p.id=$1`, [purchaseId]);
    expect([rows[0].tier_product_limit,Number(rows[0].care_fee_kobo),rows[0].max_products]).toEqual([500,4000000,500]);
  } finally { await db.close(); }
}, 30000);

it('queues one care reminder per milestone without restricting lifetime access', async () => {
  const db = await fixture();
  try {
    const created = await db.query<{ create_lifetime_purchase: string }>(
      `SELECT public.create_lifetime_purchase($1,$2,300,1,'2026-12-16')`, [org,owner]);
    const id = created.rows[0].create_lifetime_purchase;
    const reference = 'TT-00000000-0000-0000-0000-000000000012';
    await db.query(`SELECT public.reserve_lifetime_checkout($1,$2,'live','box')`, [id,reference]);
    await db.query(`SELECT public.finalize_lifetime_checkout($1,10000000,'{}'::jsonb)`, [reference]);
    await db.query(`UPDATE lifetime_purchases SET care_due_at=now()+interval '7 days' WHERE id=$1`,[id]);
    const first = await db.query<{ count: number }>('SELECT public.generate_lifetime_care_reminders() AS count');
    const second = await db.query<{ count: number }>('SELECT public.generate_lifetime_care_reminders() AS count');
    expect([first.rows[0].count,second.rows[0].count]).toEqual([1,0]);
    const { rows } = await db.query<{ status: string; care_status: string }>(
      `SELECT status,care_status FROM lifetime_purchases WHERE id=$1`, [id]);
    expect(rows[0]).toEqual({ status: 'active', care_status: 'due' });
  } finally { await db.close(); }
}, 30000);

it('prevents manual bank recording while a live Zainpay checkout can still settle', async () => {
  const db = await fixture();
  try {
    const created = await db.query<{ create_lifetime_purchase: string }>(
      `SELECT public.create_lifetime_purchase($1,$2,300,1,'2026-12-16')`, [org,owner]);
    const id = created.rows[0].create_lifetime_purchase;
    const instalment = await db.query<{ id: string }>('SELECT id FROM lifetime_instalments WHERE purchase_id=$1',[id]);
    await db.query(`SELECT public.reserve_lifetime_checkout($1,'TT-00000000-0000-0000-0000-000000000013','live','box')`,[id]);
    await expect(db.query(`SELECT public.record_lifetime_bank_transfer($1,$2,'bank-456',10000000)`,
      [instalment.rows[0].id,platform])).rejects.toThrow('Verify pending Zainpay checkout');
    await expect(db.query(`SELECT public.admin_lifetime_purchase_status($1,$2,'cancel','Customer request')`,
      [id,platform])).rejects.toThrow('Verify pending Zainpay checkout');
    const { rows } = await db.query<{ status: string }>('SELECT status FROM lifetime_purchases WHERE id=$1',[id]);
    expect(rows[0].status).toBe('pending');
  } finally { await db.close(); }
}, 30000);

it('does not reserve lifetime while a previous live subscription checkout is unsettled', async () => {
  const db = await fixture();
  try {
    await db.query(`INSERT INTO subscription_checkouts(reference,organization_id,status,mode)
      VALUES('TT-existing',$1,'pending','live')`,[org]);
    await expect(db.query(`SELECT public.create_lifetime_purchase($1,$2,300,1,'2026-12-16')`,[org,owner]))
      .rejects.toThrow('Resolve existing subscription checkout');
  } finally { await db.close(); }
}, 30000);
