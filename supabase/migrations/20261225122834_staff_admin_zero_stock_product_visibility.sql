BEGIN;

CREATE SCHEMA IF NOT EXISTS track_policy;
REVOKE ALL ON SCHEMA track_policy FROM PUBLIC, anon;
GRANT USAGE ON SCHEMA track_policy TO authenticated;

CREATE OR REPLACE FUNCTION track_policy.admin_can_view_unstocked_product(
  target_organization_id uuid,
  target_product_id uuid
) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT auth.uid() IS NOT NULL
    AND public.get_user_role() = 'admin'
    AND public.get_user_org_id() = target_organization_id
    AND EXISTS (
      SELECT 1
      FROM public.warehouse_staff ws
      WHERE ws.organization_id = target_organization_id
        AND ws.user_id = auth.uid()
    )
    AND NOT EXISTS (
      SELECT 1
      FROM public.inventory i
      WHERE i.organization_id = target_organization_id
        AND i.product_id = target_product_id
    )
$$;
REVOKE ALL ON FUNCTION track_policy.admin_can_view_unstocked_product(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION track_policy.admin_can_view_unstocked_product(uuid, uuid) TO authenticated;

DROP POLICY IF EXISTS staff_product_select_scope ON public.products;
CREATE POLICY staff_product_select_scope ON public.products
  AS RESTRICTIVE FOR SELECT TO authenticated
  USING (
    COALESCE((SELECT public.get_user_role()) NOT IN ('admin','cashier'), false)
    OR (
      products.status = 'active'
      AND track_policy.admin_can_view_unstocked_product(products.organization_id, products.id)
    )
    OR EXISTS (
      SELECT 1 FROM public.inventory i
      JOIN public.warehouse_staff ws
        ON ws.organization_id = i.organization_id
       AND ws.warehouse_id = i.warehouse_id
      WHERE i.organization_id = products.organization_id
        AND i.product_id = products.id
        AND ws.user_id = (SELECT auth.uid())
    )
  );

COMMIT;