-- Repair the b6 private-plan ID collision without changing payment history.
-- This migration is intentionally guarded against drift from the audited state.
BEGIN;

DO $repair$
DECLARE
  v_private_id constant uuid := 'b6000000-0000-0000-0000-000000000006';
  v_mini_id constant uuid := 'b7000000-0000-0000-0000-000000000007';
  v_lite_id constant uuid := 'b8000000-0000-0000-0000-000000000008';
  v_org_id uuid;
  v_business public.subscription_plans%ROWTYPE;
BEGIN
  SELECT id INTO STRICT v_org_id
  FROM public.organizations
  WHERE lower(trim(name)) = lower('Marvellous San General Enterprise');

  IF NOT EXISTS (
    SELECT 1 FROM public.private_subscription_offers
    WHERE organization_id = v_org_id AND plan_id = v_private_id
      AND monthly_price = 45000 AND is_active = true
  ) THEN
    RAISE EXCEPTION 'Marvellous San private offer differs from audit; inspect before repair';
  END IF;
  IF EXISTS (SELECT 1 FROM public.private_subscription_offers WHERE plan_id = v_private_id AND organization_id <> v_org_id) THEN
    RAISE EXCEPTION 'Private plan is offered to another organization; inspect before repair';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.subscription_plans
    WHERE id = v_private_id AND name = 'Marvellous San private agreement'
      AND price = 1500 AND currency = 'NGN' AND billing_cycle = 'monthly'
      AND is_active = true AND max_cashiers = 2 AND max_products = 200
      AND max_warehouses = 1
      AND features = '["pos","inventory","basic_reports","receipt_printing","daily_summaries"]'::jsonb
  ) THEN
    RAISE EXCEPTION 'Private plan row differs from audit; inspect before repair';
  END IF;
  IF EXISTS (SELECT 1 FROM public.subscription_checkouts WHERE plan_id = v_private_id AND organization_id <> v_org_id)
    OR EXISTS (SELECT 1 FROM public.subscriptions WHERE plan_id = v_private_id AND organization_id <> v_org_id)
    OR EXISTS (SELECT 1 FROM public.subscription_card_mandates WHERE plan_id = v_private_id AND organization_id <> v_org_id)
    OR EXISTS (SELECT 1 FROM public.organizations WHERE subscription_plan_id = v_private_id AND id <> v_org_id)
    OR EXISTS (SELECT 1 FROM public.merchants WHERE subscription_plan_id = v_private_id AND organization_id <> v_org_id)
  THEN
    RAISE EXCEPTION 'Another organization references the private plan; inspect before repair';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.subscription_checkouts
    WHERE plan_id = v_private_id AND (organization_id <> v_org_id OR amount_kobo <> 4500000)
  ) THEN
    RAISE EXCEPTION 'Private checkout amount differs from audit; inspect before repair';
  END IF;
  IF (SELECT count(*) FROM public.subscription_checkouts WHERE plan_id = v_private_id) <> 1 THEN
    RAISE EXCEPTION 'Private checkout count differs from audit; inspect before repair';
  END IF;
  IF EXISTS (SELECT 1 FROM public.subscription_plans WHERE id = v_lite_id) THEN
    RAISE EXCEPTION 'Lite plan ID is already used; inspect before repair';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.subscription_plans WHERE id = v_mini_id
      AND (name <> 'Small' OR price <> 3000 OR max_products <> 300)
  ) THEN
    RAISE EXCEPTION 'Existing Mini/Small plan differs from audit; inspect before repair';
  END IF;
  -- The live Business row has this ID; b4 is Growth in this project.
  SELECT * INTO STRICT v_business FROM public.subscription_plans
  WHERE id = 'c3d4e5f6-a7b8-9012-cdef-123456789012'
    AND name = 'Business' AND is_active = true AND price = 30000;

  UPDATE public.subscription_plans
  SET name = 'Custom agreement', price = 45000, is_active = false,
      is_popular = false, max_cashiers = greatest(v_business.max_cashiers, 12),
      max_products = v_business.max_products,
      max_warehouses = greatest(v_business.max_warehouses, 3),
      features = v_business.features
  WHERE id = v_private_id;

  INSERT INTO public.subscription_plans (
    id, name, price, currency, billing_cycle, max_cashiers, max_products,
    max_warehouses, features, is_active, is_popular, trial_days
  ) VALUES (
    v_lite_id, 'Lite', 1000, 'NGN', 'monthly', 2, 100, 1,
    '["pos","inventory","basic_reports","receipt_printing","daily_summaries"]'::jsonb,
    true, false, 0
  );

  IF EXISTS (SELECT 1 FROM public.subscription_plans WHERE id = v_mini_id) THEN
    UPDATE public.subscription_plans SET name = 'Mini', is_active = true
    WHERE id = v_mini_id;
  ELSE
    INSERT INTO public.subscription_plans (
      id, name, price, currency, billing_cycle, max_cashiers, max_products,
      max_warehouses, features, is_active, is_popular, trial_days
    ) VALUES (
      v_mini_id, 'Mini', 3000, 'NGN', 'monthly', 2, 300, 1,
      '["pos","inventory","basic_reports","receipt_printing","daily_summaries"]'::jsonb,
      true, false, 0
    );
  END IF;
END
$repair$;

COMMIT;
