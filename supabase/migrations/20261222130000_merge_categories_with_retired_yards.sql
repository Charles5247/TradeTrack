-- Archived whole-yard products are immutable because their historical sales use
-- the original unit. Keep their category ID (the merged alias remains), while
-- moving every editable product to the surviving category.
BEGIN;

CREATE OR REPLACE FUNCTION public.merge_duplicate_categories(p_source uuid, p_target uuid)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_org uuid;
  v_role text;
  v_source public.categories%ROWTYPE;
  v_target public.categories%ROWTYPE;
  v_count integer;
BEGIN
  SELECT organization_id, role INTO v_org, v_role
  FROM public.users WHERE id = auth.uid() AND status = 'active';
  IF v_org IS NULL OR v_role NOT IN ('business_owner', 'admin') THEN
    RAISE EXCEPTION 'Permission denied';
  END IF;
  IF p_source IS NULL OR p_target IS NULL OR p_source = p_target THEN
    RAISE EXCEPTION 'Choose two different categories';
  END IF;
  PERFORM 1 FROM public.categories
  WHERE id IN (p_source, p_target) ORDER BY id FOR UPDATE;
  SELECT * INTO v_source FROM public.categories WHERE id = p_source AND organization_id = v_org;
  SELECT * INTO v_target FROM public.categories WHERE id = p_target AND organization_id = v_org;
  IF v_source.id IS NULL OR v_target.id IS NULL OR
     v_source.merged_into IS NOT NULL OR v_target.merged_into IS NOT NULL THEN
    RAISE EXCEPTION 'Categories are unavailable or already merged';
  END IF;
  IF lower(regexp_replace(btrim(v_source.name), '\s+', ' ', 'g')) <>
     lower(regexp_replace(btrim(v_target.name), '\s+', ' ', 'g')) THEN
    RAISE EXCEPTION 'Only categories with the same name can be merged';
  END IF;
  UPDATE public.products AS p SET category_id = p_target
  WHERE p.organization_id = v_org AND p.category_id = p_source
    AND NOT EXISTS (
      SELECT 1 FROM public.product_yard_conversions AS c
      WHERE c.old_product_id = p.id AND c.organization_id = v_org
    );
  GET DIAGNOSTICS v_count = ROW_COUNT;
  PERFORM set_config('trackasuwa.category_merge', 'on', true);
  UPDATE public.categories SET merged_into = p_target WHERE id = p_source;
  INSERT INTO public.audit_logs
    (organization_id, user_id, action, resource_type, resource_id, old_values, new_values, reason)
  VALUES
    (v_org, auth.uid(), 'CATEGORY_MERGED', 'categories', p_source,
     jsonb_build_object('name', v_source.name, 'product_count', v_count),
     jsonb_build_object('merged_into', p_target), 'Duplicate category merged by merchant');
  RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION public.merge_duplicate_categories(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.merge_duplicate_categories(uuid, uuid) TO authenticated;

COMMIT;
