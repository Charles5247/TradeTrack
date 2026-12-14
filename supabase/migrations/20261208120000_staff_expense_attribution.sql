-- Let active cashiers record their own expenses while preserving owner/admin oversight.
-- Managers use the existing admin role; cashier-assigned staff use cashier.
DROP POLICY business_expenses_read ON public.business_expenses;
CREATE POLICY business_expenses_read ON public.business_expenses
  FOR SELECT TO authenticated
  USING (
    organization_id = (SELECT public.get_user_org_id())
    AND ((SELECT public.is_admin_or_above()) OR recorded_by = (SELECT auth.uid()))
    AND EXISTS (
      SELECT 1 FROM public.users actor
      WHERE actor.id = (SELECT auth.uid())
        AND actor.organization_id = business_expenses.organization_id
        AND actor.status = 'active'
    )
  );

DROP POLICY business_expenses_insert ON public.business_expenses;
CREATE POLICY business_expenses_insert ON public.business_expenses
  FOR INSERT TO authenticated
  WITH CHECK (
    organization_id = (SELECT public.get_user_org_id())
    AND recorded_by = (SELECT auth.uid())
    AND (SELECT public.get_user_role()) IN ('business_owner', 'admin', 'cashier')
    AND EXISTS (
      SELECT 1 FROM public.users actor
      WHERE actor.id = (SELECT auth.uid())
        AND actor.organization_id = business_expenses.organization_id
        AND actor.status = 'active'
    )
  );
