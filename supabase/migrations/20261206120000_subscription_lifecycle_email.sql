-- Transactional subscription notices use the existing notification outbox.
-- Monthly greetings require the owner's explicit email preference.
BEGIN;

CREATE FUNCTION public.generate_subscription_lifecycle_emails()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE generated integer := 0;
DECLARE added integer := 0;
BEGIN
  WITH latest_paid AS (
    SELECT DISTINCT ON (s.organization_id)
      s.organization_id, s.id, s.expires_at
    FROM public.subscriptions AS s
    WHERE s.status = 'active'
    ORDER BY s.organization_id, s.created_at DESC, s.id DESC
  ), candidates AS (
    SELECT o.id AS organization_id, u.id AS user_id,
      CASE WHEN p.id IS NOT NULL THEN p.expires_at ELSE o.trial_ends_at END AS ends_at,
      CASE WHEN p.id IS NOT NULL THEN p.id::text ELSE o.id::text || ':' || o.trial_ends_at::text END AS source_key,
      CASE WHEN p.id IS NOT NULL THEN 'subscription' ELSE 'trial' END AS period_name
    FROM public.organizations AS o
    JOIN public.users AS u ON u.organization_id = o.id
      AND u.role = 'business_owner' AND u.status = 'active' AND u.email IS NOT NULL
    LEFT JOIN latest_paid AS p ON p.organization_id = o.id AND p.expires_at > now() - interval '1 day'
    WHERE (p.id IS NOT NULL AND p.expires_at <= now() + interval '7 days')
       OR (p.id IS NULL AND o.subscription_status = 'trial'
           AND o.trial_ends_at > now() - interval '1 day'
           AND o.trial_ends_at <= now() + interval '7 days')
  ), notices AS (
    SELECT organization_id, user_id, ends_at, source_key, period_name,
      CASE WHEN ends_at <= now() THEN 'expired'
           WHEN ends_at <= now() + interval '1 day' THEN 'one_day'
           ELSE 'seven_days' END AS milestone
    FROM candidates
  ), created AS (
    INSERT INTO public.notifications (
      organization_id, user_id, recipient_role, type, title, message, body,
      severity, entity_type, entity_id, dedupe_key, data
    )
    SELECT n.organization_id, n.user_id, 'business_owner',
      CASE WHEN n.milestone = 'expired' THEN 'subscription_expired' ELSE 'subscription_ending' END,
      CASE WHEN n.milestone = 'expired' THEN 'Your Trackasuwa access has expired'
           ELSE 'Your Trackasuwa subscription ends soon' END,
      CASE WHEN n.milestone = 'expired'
        THEN 'Your ' || n.period_name || ' has ended. Open Trackasuwa to choose or renew a plan.'
        ELSE 'Your ' || n.period_name || ' ends on ' || to_char(n.ends_at AT TIME ZONE 'Africa/Lagos', 'DD Mon YYYY') || '. Open Trackasuwa to renew before it ends.' END,
      CASE WHEN n.milestone = 'expired'
        THEN 'Your ' || n.period_name || ' has ended. Open Trackasuwa to choose or renew a plan.'
        ELSE 'Your ' || n.period_name || ' ends on ' || to_char(n.ends_at AT TIME ZONE 'Africa/Lagos', 'DD Mon YYYY') || '. Open Trackasuwa to renew before it ends.' END,
      'warning', 'organization', n.organization_id,
      'subscription-email:' || n.source_key || ':' || n.milestone || ':' || n.user_id,
      jsonb_build_object('ends_at', n.ends_at, 'milestone', n.milestone)
    FROM notices AS n
    ON CONFLICT (organization_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
    RETURNING id, organization_id
  ), queued AS (
    INSERT INTO public.notification_delivery_outbox(notification_id, organization_id, channel)
    SELECT id, organization_id, 'email' FROM created
    ON CONFLICT (notification_id, channel) DO NOTHING
    RETURNING id
  )
  SELECT count(*) INTO generated FROM queued;

  IF (now() AT TIME ZONE 'Africa/Lagos')::date =
     date_trunc('month', now() AT TIME ZONE 'Africa/Lagos')::date THEN
    WITH created AS (
      INSERT INTO public.notifications (
        organization_id, user_id, recipient_role, type, title, message, body,
        severity, entity_type, entity_id, dedupe_key, data
      )
      SELECT o.id, u.id, 'business_owner', 'monthly_greeting',
        'A new month with Trackasuwa',
        'Happy new month. Your sales, stock and reports are ready when you open Trackasuwa.',
        'Happy new month. Your sales, stock and reports are ready when you open Trackasuwa.',
        'info', 'organization', o.id,
        'monthly-greeting:' || to_char(now() AT TIME ZONE 'Africa/Lagos', 'YYYY-MM') || ':' || u.id,
        '{}'::jsonb
      FROM public.organizations AS o
      JOIN public.users AS u ON u.organization_id = o.id
        AND u.role = 'business_owner' AND u.status = 'active' AND u.email IS NOT NULL
      JOIN public.notification_preferences AS pref ON pref.user_id = u.id
        AND pref.organization_id = o.id AND pref.event_type = 'monthly_greeting'
        AND pref.email_enabled = true
      ON CONFLICT (organization_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
      RETURNING id, organization_id
    ), queued AS (
      INSERT INTO public.notification_delivery_outbox(notification_id, organization_id, channel)
      SELECT id, organization_id, 'email' FROM created
      ON CONFLICT (notification_id, channel) DO NOTHING
      RETURNING id
    )
    SELECT count(*) INTO added FROM queued;
    generated := generated + added;
  END IF;
  RETURN generated;
END;
$$;

REVOKE ALL ON FUNCTION public.generate_subscription_lifecycle_emails() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.generate_subscription_lifecycle_emails() TO service_role;

COMMIT;
