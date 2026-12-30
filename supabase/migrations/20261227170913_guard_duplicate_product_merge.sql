-- Product names alone are not enough to identify duplicates. Require matching
-- prices and pre-merge total stock for every source in an atomic merge group.
CREATE OR REPLACE FUNCTION public.merge_duplicate_product_group(p_sources uuid[], p_target uuid)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_org uuid;
  v_role text;
  v_source uuid;
  v_source_product public.products%ROWTYPE;
  v_target_product public.products%ROWTYPE;
  v_target_quantity bigint;
  v_source_quantity bigint;
  v_rows integer := 0;
  v_count integer;
BEGIN
  SELECT organization_id, role INTO v_org, v_role
  FROM public.users WHERE id = auth.uid() AND status = 'active';
  IF v_org IS NULL OR v_role NOT IN ('business_owner', 'admin') THEN
    RAISE EXCEPTION 'Permission denied';
  END IF;
  IF p_target IS NULL OR p_sources IS NULL OR cardinality(p_sources) NOT BETWEEN 1 AND 50
     OR array_position(p_sources, NULL) IS NOT NULL
     OR p_target = ANY (p_sources) THEN
    RAISE EXCEPTION 'Choose one surviving product and unique duplicate products';
  END IF;
  SELECT count(DISTINCT source_id) INTO v_count
  FROM unnest(p_sources) AS source(source_id);
  IF v_count <> cardinality(p_sources) THEN
    RAISE EXCEPTION 'Choose one surviving product and unique duplicate products';
  END IF;

  -- Lock every product and stock row before comparing the pre-merge totals.
  PERFORM 1 FROM public.products
  WHERE organization_id = v_org AND id = ANY (p_sources || ARRAY[p_target])
  ORDER BY id FOR UPDATE;
  SELECT * INTO v_target_product FROM public.products
  WHERE id = p_target AND organization_id = v_org AND merged_into IS NULL AND status = 'active';
  IF v_target_product.id IS NULL THEN
    RAISE EXCEPTION 'Products are unavailable or already merged';
  END IF;
  SELECT count(*) INTO v_count FROM public.products
  WHERE organization_id = v_org AND id = ANY (p_sources);
  IF v_count <> cardinality(p_sources) THEN
    RAISE EXCEPTION 'Products are unavailable or already merged';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.products
    WHERE organization_id = v_org AND id = ANY (p_sources) AND merged_into IS DISTINCT FROM p_target
  ) THEN
    RETURN 0;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.products
    WHERE organization_id = v_org AND id = ANY (p_sources)
      AND (merged_into IS NOT NULL OR status <> 'active')
  ) THEN
    RAISE EXCEPTION 'Products are unavailable or already merged';
  END IF;

  PERFORM 1 FROM public.inventory
  WHERE organization_id = v_org AND product_id = ANY (p_sources || ARRAY[p_target])
  ORDER BY warehouse_id, product_id FOR UPDATE;
  SELECT coalesce(sum(quantity), 0) INTO v_target_quantity
  FROM public.inventory WHERE organization_id = v_org AND product_id = p_target;

  FOR v_source IN SELECT source_id FROM unnest(p_sources) AS source(source_id) ORDER BY source_id LOOP
    SELECT * INTO v_source_product FROM public.products
    WHERE id = v_source AND organization_id = v_org;
    IF v_source_product.selling_price IS DISTINCT FROM v_target_product.selling_price
       OR v_source_product.cost_price IS DISTINCT FROM v_target_product.cost_price THEN
      RAISE EXCEPTION 'Products have different selling or cost prices';
    END IF;
    SELECT coalesce(sum(quantity), 0) INTO v_source_quantity
    FROM public.inventory WHERE organization_id = v_org AND product_id = v_source;
    IF v_source_quantity <> v_target_quantity THEN
      RAISE EXCEPTION 'Products have different stock quantities';
    END IF;
  END LOOP;

  FOR v_source IN SELECT source_id FROM unnest(p_sources) AS source(source_id) ORDER BY source_id LOOP
    v_rows := v_rows + public.merge_duplicate_products(v_source, p_target);
  END LOOP;
  RETURN v_rows;
END;
$$;

REVOKE ALL ON FUNCTION public.merge_duplicate_products(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.merge_duplicate_product_group(uuid[], uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.merge_duplicate_product_group(uuid[], uuid) TO authenticated;
