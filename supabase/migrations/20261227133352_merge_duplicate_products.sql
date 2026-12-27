-- Retire duplicate catalog rows without rewriting immutable sales and stock history.
BEGIN;

ALTER TABLE public.products
  ADD COLUMN merged_into uuid REFERENCES public.products(id);

CREATE INDEX products_merged_into_idx
  ON public.products (merged_into) WHERE merged_into IS NOT NULL;

CREATE FUNCTION track_private.guard_product_merge()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_role text;
  v_target public.products%ROWTYPE;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.merged_into IS NOT NULL THEN
      RAISE EXCEPTION 'Use the product merge operation';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF OLD.merged_into IS NOT NULL OR EXISTS (
      SELECT 1 FROM public.products WHERE merged_into = OLD.id
    ) THEN
      RAISE EXCEPTION 'Merged products and their targets cannot be deleted';
    END IF;
    RETURN OLD;
  END IF;

  IF NEW.merged_into IS DISTINCT FROM OLD.merged_into THEN
    SELECT role INTO v_role FROM public.users
    WHERE id = auth.uid() AND organization_id = OLD.organization_id AND status = 'active';
    SELECT * INTO v_target FROM public.products WHERE id = NEW.merged_into;
    IF current_setting('trackasuwa.product_merge', true) IS DISTINCT FROM 'on'
       OR v_role IS NULL OR v_role NOT IN ('business_owner', 'admin')
       OR OLD.merged_into IS NOT NULL OR NEW.merged_into IS NULL
       OR v_target.id IS NULL OR v_target.id = OLD.id
       OR v_target.organization_id <> OLD.organization_id
       OR v_target.merged_into IS NOT NULL THEN
      RAISE EXCEPTION 'Use the product merge operation';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.merged_into IS NOT NULL AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'PRODUCT_MERGED: refresh the catalog and use the surviving product';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION track_private.guard_product_merge() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER guard_product_merge
  BEFORE INSERT OR UPDATE OR DELETE ON public.products
  FOR EACH ROW EXECUTE FUNCTION track_private.guard_product_merge();

CREATE FUNCTION track_private.reject_merged_product_reference()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_product_id uuid;
  v_merged_into uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_product_id := OLD.product_id;
  ELSE
    v_product_id := NEW.product_id;
  END IF;

  SELECT merged_into INTO v_merged_into
  FROM public.products WHERE id = v_product_id FOR KEY SHARE;
  IF v_merged_into IS NOT NULL THEN
    RAISE EXCEPTION 'PRODUCT_MERGED: refresh the catalog and use the surviving product';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION track_private.reject_merged_product_reference() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER reject_merged_inventory
  BEFORE INSERT OR UPDATE OR DELETE ON public.inventory
  FOR EACH ROW EXECUTE FUNCTION track_private.reject_merged_product_reference();
CREATE TRIGGER reject_merged_inventory_movement
  BEFORE INSERT ON public.inventory_movements
  FOR EACH ROW EXECUTE FUNCTION track_private.reject_merged_product_reference();
CREATE TRIGGER reject_merged_sale_item
  BEFORE INSERT OR UPDATE OR DELETE ON public.sale_items
  FOR EACH ROW EXECUTE FUNCTION track_private.reject_merged_product_reference();
CREATE TRIGGER reject_merged_vendor_item
  BEFORE INSERT OR UPDATE OR DELETE ON public.vendor_transaction_items
  FOR EACH ROW EXECUTE FUNCTION track_private.reject_merged_product_reference();
CREATE TRIGGER reject_merged_purchase_item
  BEFORE INSERT OR UPDATE OR DELETE ON public.purchase_order_items
  FOR EACH ROW EXECUTE FUNCTION track_private.reject_merged_product_reference();
CREATE TRIGGER reject_merged_transfer
  BEFORE INSERT OR UPDATE OR DELETE ON public.warehouse_transfers
  FOR EACH ROW EXECUTE FUNCTION track_private.reject_merged_product_reference();
CREATE TRIGGER reject_merged_memo_effect
  BEFORE INSERT OR UPDATE OR DELETE ON public.warehouse_memo_effects
  FOR EACH ROW EXECUTE FUNCTION track_private.reject_merged_product_reference();
CREATE TRIGGER reject_merged_supplier_product
  BEFORE INSERT OR UPDATE OR DELETE ON public.supplier_products
  FOR EACH ROW EXECUTE FUNCTION track_private.reject_merged_product_reference();
CREATE TRIGGER reject_merged_cost_history
  BEFORE INSERT OR UPDATE OR DELETE ON public.product_cost_history
  FOR EACH ROW EXECUTE FUNCTION track_private.reject_merged_product_reference();
CREATE TRIGGER reject_merged_ai_stock_receipt
  BEFORE INSERT OR UPDATE OR DELETE ON public.ai_stock_receipts
  FOR EACH ROW EXECUTE FUNCTION track_private.reject_merged_product_reference();

CREATE FUNCTION public.merge_duplicate_products(p_source uuid, p_target uuid)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_org uuid;
  v_role text;
  v_source public.products%ROWTYPE;
  v_target public.products%ROWTYPE;
  v_stock public.inventory%ROWTYPE;
  v_target_stock public.inventory%ROWTYPE;
  v_rows integer := 0;
  v_before_stock jsonb;
BEGIN
  SELECT organization_id, role INTO v_org, v_role
  FROM public.users WHERE id = auth.uid() AND status = 'active';
  IF v_org IS NULL OR v_role NOT IN ('business_owner', 'admin') THEN
    RAISE EXCEPTION 'Permission denied';
  END IF;
  IF p_source IS NULL OR p_target IS NULL OR p_source = p_target THEN
    RAISE EXCEPTION 'Choose two different products';
  END IF;

  -- Stable lock order protects both catalog rows and serializes stock movement.
  PERFORM 1 FROM public.products
  WHERE id IN (p_source, p_target) ORDER BY id FOR UPDATE;
  SELECT * INTO v_source FROM public.products WHERE id = p_source AND organization_id = v_org;
  SELECT * INTO v_target FROM public.products WHERE id = p_target AND organization_id = v_org;
  IF v_source.id IS NOT NULL AND v_target.id IS NOT NULL
     AND v_source.merged_into = p_target AND v_target.merged_into IS NULL THEN
    RETURN 0;
  END IF;
  IF v_source.id IS NULL OR v_target.id IS NULL
     OR v_source.merged_into IS NOT NULL OR v_target.merged_into IS NOT NULL
     OR v_source.status <> 'active' OR v_target.status <> 'active' THEN
    RAISE EXCEPTION 'Products are unavailable or already merged';
  END IF;
  IF lower(regexp_replace(btrim(v_source.name), '\s+', ' ', 'g')) <>
     lower(regexp_replace(btrim(v_target.name), '\s+', ' ', 'g')) THEN
    RAISE EXCEPTION 'Only products with the same name can be merged';
  END IF;
  IF lower(btrim(coalesce(v_source.make, ''))) <> lower(btrim(coalesce(v_target.make, '')))
     OR v_source.stock_unit IS DISTINCT FROM v_target.stock_unit
     OR v_source.units_per_pack IS DISTINCT FROM v_target.units_per_pack
     OR lower(btrim(coalesce(v_source.variant_size, ''))) <> lower(btrim(coalesce(v_target.variant_size, '')))
     OR lower(btrim(coalesce(v_source.variant_colour, ''))) <> lower(btrim(coalesce(v_target.variant_colour, '')))
     OR lower(btrim(coalesce(v_source.model, ''))) <> lower(btrim(coalesce(v_target.model, ''))) THEN
    RAISE EXCEPTION 'Products have different brands, variants, or stock units';
  END IF;
  IF v_source.medical_stock_managed OR v_target.medical_stock_managed THEN
    RAISE EXCEPTION 'Medical products cannot be merged';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.product_yard_conversions
    WHERE organization_id = v_org AND (old_product_id IN (p_source, p_target) OR new_product_id IN (p_source, p_target))
  ) THEN
    RAISE EXCEPTION 'Products involved in a yard conversion cannot be merged';
  END IF;
  IF v_source.barcode IS NOT NULL AND v_target.barcode IS NOT NULL
     AND v_source.barcode <> v_target.barcode THEN
    RAISE EXCEPTION 'Products have different barcodes; resolve the barcode before merging';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.import_rows r
    LEFT JOIN public.import_reversals reversal ON reversal.import_batch_id = r.import_batch_id
    WHERE r.organization_id = v_org AND r.target_type = 'products'
      AND r.entity_id IN (p_source, p_target) AND r.outcome IN ('create', 'update')
      AND reversal.id IS NULL
  ) THEN
    RAISE EXCEPTION 'Reverse or finish the product import before merging';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.purchase_order_items item
    JOIN public.purchase_orders order_row ON order_row.id = item.purchase_order_id
    WHERE item.product_id = p_source AND order_row.status NOT IN ('received', 'cancelled')
  ) OR EXISTS (
    SELECT 1 FROM public.warehouse_transfers
    WHERE product_id = p_source AND status = 'pending'
  ) OR EXISTS (
    SELECT 1 FROM public.vendor_transaction_items item
    JOIN public.vendor_transactions transaction_row ON transaction_row.id = item.vendor_transaction_id
    WHERE item.product_id = p_source AND transaction_row.status NOT IN ('completed', 'cancelled')
  ) OR EXISTS (
    SELECT 1 FROM public.warehouse_memos memo
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(memo.expected_items) = 'array' THEN memo.expected_items ELSE '[]'::jsonb END
    ) item
    WHERE memo.organization_id = v_org AND memo.status IN ('draft', 'sent', 'submitted')
      AND item->>'product_id' = p_source::text
  ) THEN
    RAISE EXCEPTION 'Close pending product work before merging';
  END IF;

  PERFORM 1 FROM public.inventory
  WHERE organization_id = v_org AND product_id IN (p_source, p_target)
  ORDER BY warehouse_id, product_id FOR UPDATE;
  IF EXISTS (
    SELECT 1 FROM public.inventory
    WHERE organization_id = v_org AND product_id IN (p_source, p_target)
      AND (quantity < 0 OR min_stock_level < 0 OR max_stock_level < 0)
  ) THEN
    RAISE EXCEPTION 'Negative stock or reorder limits must be resolved before merging';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger
    WHERE tgrelid = 'public.inventory'::regclass AND tgname = 'stock_ledger'
      AND tgenabled IN ('O', 'A') AND NOT tgisinternal
  ) THEN
    RAISE EXCEPTION 'Inventory movement ledger is unavailable';
  END IF;
  SELECT coalesce(jsonb_agg(jsonb_build_object(
      'warehouse_id', warehouse_id, 'quantity', quantity,
      'min_stock_level', min_stock_level, 'max_stock_level', max_stock_level
    ) ORDER BY warehouse_id), '[]'::jsonb)
  INTO v_before_stock FROM public.inventory
  WHERE organization_id = v_org AND product_id = p_source;

  PERFORM pg_catalog.set_config('track.reason',
    'Duplicate product merge ' || p_source::text || ' into ' || p_target::text, true);

  IF (v_target.barcode IS NULL AND v_source.barcode IS NOT NULL)
     OR (v_target.supplier_id IS NULL AND v_source.supplier_id IS NOT NULL) THEN
    UPDATE public.products SET
      barcode = coalesce(barcode, v_source.barcode),
      supplier_id = coalesce(supplier_id, v_source.supplier_id)
    WHERE id = p_target;
  END IF;

  FOR v_stock IN
    SELECT * FROM public.inventory
    WHERE organization_id = v_org AND product_id = p_source
    ORDER BY warehouse_id
  LOOP
    SELECT * INTO v_target_stock FROM public.inventory
    WHERE organization_id = v_org AND product_id = p_target AND warehouse_id = v_stock.warehouse_id;
    IF FOUND THEN
      IF v_target_stock.quantity::bigint + v_stock.quantity::bigint > 2147483647 THEN
        RAISE EXCEPTION 'Combined stock exceeds the supported quantity';
      END IF;
      UPDATE public.inventory SET quantity = v_target_stock.quantity + v_stock.quantity,
        original_device_timestamp = NULL WHERE id = v_target_stock.id;
    ELSE
      INSERT INTO public.inventory
        (organization_id, product_id, warehouse_id, quantity, min_stock_level, max_stock_level, original_device_timestamp)
      VALUES (v_org, p_target, v_stock.warehouse_id, v_stock.quantity,
        v_stock.min_stock_level, v_stock.max_stock_level, NULL);
    END IF;
    UPDATE public.inventory SET quantity = 0, original_device_timestamp = NULL
    WHERE id = v_stock.id;
    v_rows := v_rows + 1;
  END LOOP;

  INSERT INTO public.supplier_products (organization_id, supplier_id, product_id, created_at)
  SELECT organization_id, supplier_id, p_target, created_at
  FROM public.supplier_products WHERE organization_id = v_org AND product_id = p_source
  ON CONFLICT (supplier_id, product_id) DO NOTHING;
  DELETE FROM public.supplier_products WHERE organization_id = v_org AND product_id = p_source;

  PERFORM set_config('trackasuwa.product_merge', 'on', true);
  UPDATE public.products SET barcode = NULL, status = 'inactive', merged_into = p_target
  WHERE id = p_source AND organization_id = v_org;

  INSERT INTO public.audit_logs
    (organization_id, user_id, action, resource_type, resource_id, old_values, new_values, reason)
  VALUES
    (v_org, auth.uid(), 'PRODUCT_MERGED', 'products', p_source,
     jsonb_build_object('name', v_source.name, 'sku', v_source.sku,
       'barcode', v_source.barcode, 'inventory', v_before_stock),
     jsonb_build_object('merged_into', p_target, 'target_sku', v_target.sku,
       'inventory_rows_moved', v_rows), 'Duplicate product merged by merchant');
  RETURN v_rows;
END;
$$;

REVOKE ALL ON FUNCTION public.merge_duplicate_products(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.merge_duplicate_products(uuid, uuid) TO authenticated;

CREATE FUNCTION public.merge_duplicate_product_group(p_sources uuid[], p_target uuid)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_role text;
  v_source uuid;
  v_rows integer := 0;
BEGIN
  SELECT role INTO v_role FROM public.users
  WHERE id = auth.uid() AND status = 'active';
  IF v_role IS NULL OR v_role NOT IN ('business_owner', 'admin') THEN
    RAISE EXCEPTION 'Permission denied';
  END IF;
  IF p_target IS NULL OR p_sources IS NULL OR cardinality(p_sources) NOT BETWEEN 1 AND 50
     OR array_position(p_sources, NULL) IS NOT NULL
     OR p_target = ANY (p_sources)
     OR cardinality(p_sources) <> (SELECT count(DISTINCT source_id) FROM unnest(p_sources) source_id) THEN
    RAISE EXCEPTION 'Choose one surviving product and unique duplicate products';
  END IF;
  FOR v_source IN SELECT source_id FROM unnest(p_sources) source_id ORDER BY source_id LOOP
    v_rows := v_rows + public.merge_duplicate_products(v_source, p_target);
  END LOOP;
  RETURN v_rows;
END;
$$;
REVOKE ALL ON FUNCTION public.merge_duplicate_product_group(uuid[], uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.merge_duplicate_product_group(uuid[], uuid) TO authenticated;

-- A later category merge must skip retained product aliases whose history uses
-- the original product row.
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
  IF v_source.id IS NULL OR v_target.id IS NULL
     OR v_source.merged_into IS NOT NULL OR v_target.merged_into IS NOT NULL THEN
    RAISE EXCEPTION 'Categories are unavailable or already merged';
  END IF;
  IF lower(regexp_replace(btrim(v_source.name), '\s+', ' ', 'g')) <>
     lower(regexp_replace(btrim(v_target.name), '\s+', ' ', 'g')) THEN
    RAISE EXCEPTION 'Only categories with the same name can be merged';
  END IF;
  UPDATE public.products AS product SET category_id = p_target
  WHERE product.organization_id = v_org AND product.category_id = p_source
    AND product.merged_into IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM public.product_yard_conversions AS conversion
      WHERE conversion.old_product_id = product.id AND conversion.organization_id = v_org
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

-- Reversals of pre-merge sales restore stock to the surviving product.
CREATE OR REPLACE FUNCTION public.reverse_financial_sale(target uuid, reversal_kind text, reversal_reason text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  s public.sales;
  result uuid;
  line record;
  actor public.users;
BEGIN
  SELECT * INTO actor FROM public.users WHERE id = auth.uid() AND status = 'active';
  IF actor.id IS NULL OR actor.role NOT IN ('business_owner', 'admin') THEN
    RAISE EXCEPTION 'Owner or manager permission required';
  END IF;
  IF length(trim(reversal_reason)) < 3 THEN RAISE EXCEPTION 'A reason is required'; END IF;
  SELECT * INTO s FROM public.sales WHERE id = target AND organization_id = actor.organization_id FOR UPDATE;
  IF s.id IS NULL THEN RAISE EXCEPTION 'Sale not found'; END IF;
  IF EXISTS (SELECT 1 FROM public.financial_reversals
    WHERE sale_id = target AND kind IN ('void', 'refund', 'return')) THEN
    RAISE EXCEPTION 'Sale already reversed';
  END IF;
  IF reversal_kind = 'vendor_payment_correction' AND NOT EXISTS (
    SELECT 1 FROM public.vendor_transactions v WHERE v.organization_id = s.organization_id
      AND s.notes = 'Vendor transaction ' || v.id::text AND v.amount_paid >= v.total_value
  ) THEN
    RAISE EXCEPTION 'Vendor payment is not confirmed';
  END IF;
  INSERT INTO public.financial_reversals
    (organization_id, sale_id, kind, reason, amount, created_by)
  VALUES (s.organization_id, s.id, reversal_kind, reversal_reason,
    CASE WHEN reversal_kind = 'vendor_payment_correction' THEN s.total - s.amount_paid ELSE -s.total END,
    actor.id) RETURNING id INTO result;
  IF reversal_kind IN ('void', 'refund', 'return') THEN
    IF EXISTS (SELECT 1 FROM public.sale_items WHERE sale_id = s.id)
       AND NOT EXISTS (SELECT 1 FROM public.inventory_movements
         WHERE organization_id = s.organization_id AND original_device_timestamp = s.created_at
           AND reference_type = 'inventory_ledger') THEN
      RAISE EXCEPTION 'Stock has not reconciled. Sync and review stock before reversing this sale';
    END IF;
    PERFORM set_config('track.reason', reversal_reason, true);
    FOR line IN
      SELECT coalesce(product.merged_into, movement.product_id) AS product_id,
        movement.warehouse_id, -sum(movement.quantity)::integer AS quantity
      FROM public.inventory_movements movement
      LEFT JOIN public.products product ON product.id = movement.product_id
      WHERE movement.organization_id = s.organization_id
        AND movement.original_device_timestamp = s.created_at
        AND movement.reference_type = 'inventory_ledger' AND movement.quantity < 0
      GROUP BY coalesce(product.merged_into, movement.product_id), movement.warehouse_id
      ORDER BY coalesce(product.merged_into, movement.product_id), movement.warehouse_id
    LOOP
      UPDATE public.inventory SET quantity = quantity + line.quantity, original_device_timestamp = NULL
      WHERE product_id = line.product_id AND warehouse_id = line.warehouse_id
        AND organization_id = s.organization_id;
      IF NOT FOUND THEN RAISE EXCEPTION 'Inventory missing; reconcile before reversal'; END IF;
    END LOOP;
  END IF;
  RETURN result;
END;
$$;
REVOKE ALL ON FUNCTION public.reverse_financial_sale(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.reverse_financial_sale(uuid, text, text) TO authenticated;

COMMIT;
