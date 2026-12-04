-- Qualify both sides of the tenant match in the existing void policy.
BEGIN;
DROP POLICY business_expense_voids_insert ON public.business_expense_voids;
CREATE POLICY business_expense_voids_insert ON public.business_expense_voids
  FOR INSERT TO authenticated
  WITH CHECK (
    organization_id = (SELECT public.get_user_org_id())
    AND voided_by = (SELECT auth.uid())
    AND (SELECT public.is_business_owner())
    AND EXISTS (
      SELECT 1 FROM public.business_expenses AS expense
      WHERE expense.id = business_expense_voids.expense_id
        AND expense.organization_id = business_expense_voids.organization_id
    )
  );
COMMIT;
