-- Retain merged category IDs because offline product operations may still reference them.
ALTER TABLE public.categories
  ADD COLUMN IF NOT EXISTS merged_into uuid REFERENCES public.categories(id);

CREATE INDEX IF NOT EXISTS categories_merged_into_idx
  ON public.categories(merged_into) WHERE merged_into IS NOT NULL;

-- The merge RPC owns this column. Keep the other column grants because queued
-- offline category INSERTs use INSERT ... ON CONFLICT DO UPDATE for retries.
REVOKE UPDATE ON public.categories FROM PUBLIC, anon, authenticated;
GRANT UPDATE (id, organization_id, name, description, color, created_at)
  ON public.categories TO authenticated;
REVOKE INSERT ON public.categories FROM PUBLIC, anon, authenticated;
GRANT INSERT (id, organization_id, name, description, color, created_at)
  ON public.categories TO authenticated;

CREATE OR REPLACE FUNCTION track_private.guard_category_alias()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_target public.categories%ROWTYPE;
  v_role text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.merged_into IS NOT NULL OR EXISTS
      (SELECT 1 FROM public.categories WHERE merged_into = OLD.id) THEN
      RAISE EXCEPTION 'Merged categories and their targets cannot be deleted';
    END IF;
    RETURN OLD;
  END IF;
  IF NEW.merged_into IS DISTINCT FROM OLD.merged_into THEN
    SELECT role INTO v_role FROM public.users
    WHERE id = auth.uid() AND organization_id = OLD.organization_id AND status = 'active';
    SELECT * INTO v_target FROM public.categories WHERE id = NEW.merged_into;
    IF current_setting('trackasuwa.category_merge', true) IS DISTINCT FROM 'on'
       OR v_role IS NULL OR v_role NOT IN ('business_owner', 'admin')
       OR OLD.merged_into IS NOT NULL OR NEW.merged_into IS NULL
       OR v_target.id IS NULL OR v_target.id = OLD.id
       OR v_target.organization_id <> OLD.organization_id
       OR v_target.merged_into IS NOT NULL
       OR lower(regexp_replace(btrim(OLD.name), '\s+', ' ', 'g')) <>
          lower(regexp_replace(btrim(v_target.name), '\s+', ' ', 'g')) THEN
      RAISE EXCEPTION 'Use the category merge operation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS guard_category_alias ON public.categories;
CREATE TRIGGER guard_category_alias BEFORE UPDATE OR DELETE ON public.categories
  FOR EACH ROW EXECUTE FUNCTION track_private.guard_category_alias();

CREATE OR REPLACE FUNCTION track_private.redirect_merged_product_category()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_target uuid;
BEGIN
  IF NEW.category_id IS NULL THEN RETURN NEW; END IF;
  SELECT c.merged_into INTO v_target
  FROM public.categories c
  WHERE c.id = NEW.category_id AND c.organization_id = NEW.organization_id
  FOR SHARE;
  IF v_target IS NOT NULL THEN NEW.category_id := v_target; END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS redirect_merged_product_category ON public.products;
CREATE TRIGGER redirect_merged_product_category
  BEFORE INSERT OR UPDATE OF category_id ON public.products
  FOR EACH ROW EXECUTE FUNCTION track_private.redirect_merged_product_category();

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
  -- Stable lock order prevents two opposing merges from deadlocking.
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
  UPDATE public.products SET category_id = p_target
  WHERE organization_id = v_org AND category_id = p_source;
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
