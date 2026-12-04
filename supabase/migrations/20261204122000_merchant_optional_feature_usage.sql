-- Sidebar preferences only. This table does not gate feature access or delete data.
CREATE TABLE public.merchant_optional_feature_usage (
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  feature_key text NOT NULL CHECK (feature_key IN ('warehouseMemos', 'warehouses', 'transfers')),
  last_used_at timestamptz NOT NULL DEFAULT now(),
  keep_visible boolean NOT NULL DEFAULT false,
  PRIMARY KEY (organization_id, feature_key)
);

ALTER TABLE public.merchant_optional_feature_usage ENABLE ROW LEVEL SECURITY;

CREATE POLICY merchant_optional_feature_usage_read ON public.merchant_optional_feature_usage
  FOR SELECT TO authenticated USING (
    EXISTS (SELECT 1 FROM public.users u WHERE u.id = (SELECT auth.uid())
      AND u.organization_id = merchant_optional_feature_usage.organization_id AND u.status = 'active')
  );

CREATE POLICY merchant_optional_feature_usage_insert ON public.merchant_optional_feature_usage
  FOR INSERT TO authenticated WITH CHECK (keep_visible = false AND
    EXISTS (SELECT 1 FROM public.users u WHERE u.id = (SELECT auth.uid())
      AND u.organization_id = merchant_optional_feature_usage.organization_id AND u.status = 'active')
  );

CREATE POLICY merchant_optional_feature_usage_update ON public.merchant_optional_feature_usage
  FOR UPDATE TO authenticated USING (
    EXISTS (SELECT 1 FROM public.users u WHERE u.id = (SELECT auth.uid())
      AND u.organization_id = merchant_optional_feature_usage.organization_id AND u.status = 'active')
  ) WITH CHECK (
    EXISTS (SELECT 1 FROM public.users u WHERE u.id = (SELECT auth.uid())
      AND u.organization_id = merchant_optional_feature_usage.organization_id AND u.status = 'active')
  );

REVOKE ALL ON public.merchant_optional_feature_usage FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON public.merchant_optional_feature_usage TO authenticated;
GRANT UPDATE (last_used_at) ON public.merchant_optional_feature_usage TO authenticated;

CREATE FUNCTION public.restore_optional_menu_tools() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_org uuid;
BEGIN
  SELECT organization_id INTO v_org FROM public.users
    WHERE id = (SELECT auth.uid()) AND role = 'business_owner' AND status = 'active';
  IF v_org IS NULL THEN RAISE EXCEPTION 'Permission denied'; END IF;
  INSERT INTO public.merchant_optional_feature_usage (organization_id, feature_key, last_used_at, keep_visible)
    SELECT v_org, feature.feature_key, now(), true
    FROM unnest(ARRAY['warehouseMemos','warehouses','transfers']) AS feature(feature_key)
    ON CONFLICT (organization_id, feature_key) DO UPDATE
      SET last_used_at = EXCLUDED.last_used_at, keep_visible = true;
END;
$$;
REVOKE ALL ON FUNCTION public.restore_optional_menu_tools() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.restore_optional_menu_tools() TO authenticated;
