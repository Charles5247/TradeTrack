-- Paid product-capacity bands. Keep existing plan IDs and subscription history.
BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.subscription_plans
    WHERE id = 'b2000000-0000-0000-0000-000000000002'::uuid AND name = 'Starter'
  ) THEN
    RAISE EXCEPTION 'Expected canonical Starter plan is missing; inspect the catalog before changing prices';
  END IF;
END
$$;

INSERT INTO public.subscription_plans (
  id, name, price, currency, billing_cycle,
  max_cashiers, max_products, max_warehouses,
  features, is_active, is_popular, trial_days
) VALUES
  (
    'b6000000-0000-0000-0000-000000000006'::uuid,
    'Micro', 1500, 'NGN', 'monthly',
    2, 200, 1,
    '["pos","inventory","basic_reports","receipt_printing","daily_summaries"]'::jsonb,
    true, false, 0
  ),
  (
    'b7000000-0000-0000-0000-000000000007'::uuid,
    'Small', 3000, 'NGN', 'monthly',
    2, 300, 1,
    '["pos","inventory","basic_reports","receipt_printing","daily_summaries"]'::jsonb,
    true, false, 0
  );

UPDATE public.subscription_plans
SET price = 8500, max_products = 500
WHERE id = 'b2000000-0000-0000-0000-000000000002'::uuid
  AND name = 'Starter';

COMMIT;
