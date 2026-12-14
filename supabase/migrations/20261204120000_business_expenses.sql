-- Shop outflows are separate from sales and remain auditable after cash-up.
CREATE TABLE public.business_expenses (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES public.organizations(id),
  recorded_by uuid NOT NULL REFERENCES public.users(id),
  incurred_at timestamptz NOT NULL DEFAULT now(),
  amount numeric(12,2) NOT NULL CHECK (amount > 0),
  payment_source text NOT NULL CHECK (payment_source IN ('cash', 'transfer', 'pos_terminal')),
  category text NOT NULL CHECK (category IN ('transport', 'loading', 'supplies', 'utilities', 'rent', 'wages', 'other')),
  description text NOT NULL CHECK (length(btrim(description)) BETWEEN 3 AND 500),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX business_expenses_org_date_idx ON public.business_expenses (organization_id, incurred_at DESC);
ALTER TABLE public.business_expenses ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.business_expenses FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON public.business_expenses TO authenticated;

CREATE POLICY business_expenses_read ON public.business_expenses
  FOR SELECT TO authenticated
  USING (organization_id = (SELECT public.get_user_org_id()) AND (SELECT public.is_admin_or_above()));
CREATE POLICY business_expenses_insert ON public.business_expenses
  FOR INSERT TO authenticated
  WITH CHECK (
    organization_id = (SELECT public.get_user_org_id())
    AND recorded_by = (SELECT auth.uid())
    AND (SELECT public.is_admin_or_above())
  );

CREATE TRIGGER business_expenses_immutable BEFORE UPDATE OR DELETE ON public.business_expenses
  FOR EACH ROW EXECUTE FUNCTION track_private.immutable_record();
CREATE TRIGGER business_expenses_audit AFTER INSERT ON public.business_expenses
  FOR EACH ROW EXECUTE FUNCTION track_private.capture_audit();

CREATE TABLE public.business_expense_voids (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id),
  expense_id uuid NOT NULL UNIQUE REFERENCES public.business_expenses(id),
  voided_by uuid NOT NULL REFERENCES public.users(id),
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 3 AND 500),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX business_expense_voids_org_idx ON public.business_expense_voids (organization_id, expense_id);
ALTER TABLE public.business_expense_voids ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.business_expense_voids FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON public.business_expense_voids TO authenticated;
CREATE POLICY business_expense_voids_read ON public.business_expense_voids
  FOR SELECT TO authenticated
  USING (organization_id = (SELECT public.get_user_org_id()) AND (SELECT public.is_admin_or_above()));
CREATE POLICY business_expense_voids_insert ON public.business_expense_voids
  FOR INSERT TO authenticated
  WITH CHECK (
    organization_id = (SELECT public.get_user_org_id())
    AND voided_by = (SELECT auth.uid())
    AND (SELECT public.is_business_owner())
    AND EXISTS (
      SELECT 1 FROM public.business_expenses e
      WHERE e.id = expense_id AND e.organization_id = organization_id
    )
  );
CREATE TRIGGER business_expense_voids_immutable BEFORE UPDATE OR DELETE ON public.business_expense_voids
  FOR EACH ROW EXECUTE FUNCTION track_private.immutable_record();
CREATE TRIGGER business_expense_voids_audit AFTER INSERT ON public.business_expense_voids
  FOR EACH ROW EXECUTE FUNCTION track_private.capture_audit();
