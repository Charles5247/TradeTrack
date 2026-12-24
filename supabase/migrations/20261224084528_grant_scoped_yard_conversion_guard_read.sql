-- The retirement trigger needs to check converted products during ordinary
-- merchant writes, while conversion snapshots and support reasons stay private.
BEGIN;

CREATE POLICY product_yard_conversions_select_org
  ON public.product_yard_conversions
  FOR SELECT TO authenticated
  USING (organization_id = (SELECT public.get_user_org_id()));

GRANT SELECT (organization_id, old_product_id)
  ON public.product_yard_conversions TO authenticated;

COMMIT;