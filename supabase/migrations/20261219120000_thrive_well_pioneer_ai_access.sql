-- Grant Thrive-Well an AI pioneer exception without changing its plan or payments.
-- Application entitlement must be deployed with this migration; the database
-- still requires an active subscription and an active business owner.
BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.organizations
    WHERE id = '461a56a3-86f0-4385-bc17-c2d0e3694ffa'::uuid
      AND lower(btrim(name)) = 'thrive-well pharmacy'
  ) THEN
    RAISE EXCEPTION 'Thrive-Well organization identity did not match; no AI exception applied';
  END IF;
  IF to_regprocedure('track_private.assert_ai_access()') IS NULL THEN
    RAISE EXCEPTION 'Existing AI access guard is missing';
  END IF;
  IF position('Business owner required' IN pg_get_functiondef('track_private.assert_ai_access()'::regprocedure)) = 0
     OR position('verify_business_subscription' IN pg_get_functiondef('track_private.assert_ai_access()'::regprocedure)) = 0 THEN
    RAISE EXCEPTION 'Existing AI access guard differs from the audited owner/subscription contract';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION track_private.assert_ai_access() RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v jsonb; org uuid;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.users
    WHERE id = auth.uid() AND role = 'business_owner' AND status = 'active'
  ) THEN RAISE EXCEPTION 'Business owner required'; END IF;
  v := public.verify_business_subscription();
  org := (v->>'organization_id')::uuid;
  IF NOT COALESCE((v->>'active')::boolean, false) OR NOT (
    COALESCE((v->>'trial_ends_at')::timestamptz > statement_timestamp(), false) OR
    COALESCE(v->>'plan_id' IN (
      'b3000000-0000-0000-0000-000000000003',
      'b4000000-0000-0000-0000-000000000004',
      'b5000000-0000-0000-0000-000000000005'
    ), false) OR
    org = '461a56a3-86f0-4385-bc17-c2d0e3694ffa'::uuid
  ) THEN RAISE EXCEPTION 'AI access requires an eligible plan or pioneer grant'; END IF;
  RETURN org;
END $$;
REVOKE ALL ON FUNCTION track_private.assert_ai_access() FROM PUBLIC, anon, authenticated;

INSERT INTO public.audit_logs (organization_id, action, resource_type, resource_id, new_values, reason)
VALUES (
  '461a56a3-86f0-4385-bc17-c2d0e3694ffa'::uuid,
  'AI_PIONEER_ACCESS_GRANTED', 'organization',
  '461a56a3-86f0-4385-bc17-c2d0e3694ffa'::uuid,
  jsonb_build_object('requires_active_subscription', true, 'role', 'business_owner'),
  'Founding merchant AI exception approved by platform owner; subscription billing unchanged'
);
COMMIT;
