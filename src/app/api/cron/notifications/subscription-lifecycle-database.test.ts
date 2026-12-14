import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('queues one subscription expiry email and does not duplicate it on cron retry', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
      CREATE TABLE public.organizations(id uuid PRIMARY KEY, subscription_status text, trial_ends_at timestamptz);
      CREATE TABLE public.users(id uuid PRIMARY KEY, organization_id uuid, role text, status text, email text);
      CREATE TABLE public.subscriptions(id uuid PRIMARY KEY, organization_id uuid, status text, expires_at timestamptz, created_at timestamptz DEFAULT now());
      CREATE TABLE public.notification_preferences(user_id uuid, organization_id uuid, event_type text, email_enabled boolean);
      CREATE TABLE public.notifications(
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid, user_id uuid,
        recipient_role text, type text, title text, message text, body text,
        severity text, entity_type text, entity_id uuid, dedupe_key text, data jsonb
      );
      CREATE UNIQUE INDEX notifications_org_dedupe_key ON public.notifications(organization_id,dedupe_key) WHERE dedupe_key IS NOT NULL;
      CREATE TABLE public.notification_delivery_outbox(
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), notification_id uuid, organization_id uuid,
        channel text, UNIQUE(notification_id,channel)
      );
      INSERT INTO public.organizations VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa','active',NULL);
      INSERT INTO public.users VALUES (
        'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb','aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
        'business_owner','active','owner@example.com'
      );
      INSERT INTO public.subscriptions(id,organization_id,status,expires_at) VALUES (
        'cccccccc-cccc-cccc-cccc-cccccccccccc','aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
        'active',now()+interval '6 days'
      );
    `);
    await db.exec(readFileSync('supabase/migrations/20261206120000_subscription_lifecycle_email.sql','utf8'));
    expect((await db.query<{ count: number }>('SELECT public.generate_subscription_lifecycle_emails() AS count')).rows[0].count).toBe(1);
    expect((await db.query<{ count: number }>('SELECT public.generate_subscription_lifecycle_emails() AS count')).rows[0].count).toBe(0);
    const notices = await db.query<{ type: string; channel: string }>(`
      SELECT n.type, o.channel FROM public.notifications n
      JOIN public.notification_delivery_outbox o ON o.notification_id=n.id
    `);
    expect(notices.rows).toEqual([{ type: 'subscription_ending', channel: 'email' }]);
  } finally {
    await db.close();
  }
}, 30000);
