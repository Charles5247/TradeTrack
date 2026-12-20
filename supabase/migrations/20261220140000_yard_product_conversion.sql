-- Support-only conversion of an existing whole-yard SKU to a new half-yard SKU.
-- Historical sale lines and movements retain the old product ID and unit.
BEGIN;

CREATE TABLE public.product_yard_conversions (
  operation_id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES public.organizations(id),
  old_product_id uuid NOT NULL UNIQUE REFERENCES public.products(id),
  new_product_id uuid NOT NULL UNIQUE REFERENCES public.products(id),
  actor_id uuid NOT NULL REFERENCES public.users(id),
  old_inventory jsonb NOT NULL,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 10 AND 1000),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (old_product_id <> new_product_id)
);
ALTER TABLE public.product_yard_conversions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.product_yard_conversions FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.product_yard_conversions TO service_role;

CREATE FUNCTION track_private.reject_retired_yard_product() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE old_id uuid;
BEGIN
  IF TG_TABLE_NAME = 'products' THEN
    old_id := NEW.id;
  ELSE
    old_id := NEW.product_id;
  END IF;
  IF EXISTS (SELECT 1 FROM public.product_yard_conversions WHERE old_product_id = old_id) THEN
    RAISE EXCEPTION 'This yard product was converted. Sync or repair this device and use its replacement product.'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION track_private.reject_retired_yard_product() FROM PUBLIC, anon, authenticated;

-- A stale device may not reactivate the source or apply old-unit stock/sales.
CREATE TRIGGER retired_yard_product_update BEFORE UPDATE ON public.products
  FOR EACH ROW EXECUTE FUNCTION track_private.reject_retired_yard_product();
CREATE TRIGGER retired_yard_inventory_write BEFORE INSERT OR UPDATE ON public.inventory
  FOR EACH ROW EXECUTE FUNCTION track_private.reject_retired_yard_product();
CREATE TRIGGER retired_yard_sale_item BEFORE INSERT ON public.sale_items
  FOR EACH ROW EXECUTE FUNCTION track_private.reject_retired_yard_product();
CREATE TRIGGER retired_yard_vendor_item BEFORE INSERT ON public.vendor_transaction_items
  FOR EACH ROW EXECUTE FUNCTION track_private.reject_retired_yard_product();
CREATE TRIGGER retired_yard_purchase_item BEFORE INSERT ON public.purchase_order_items
  FOR EACH ROW EXECUTE FUNCTION track_private.reject_retired_yard_product();
CREATE TRIGGER retired_yard_transfer BEFORE INSERT ON public.warehouse_transfers
  FOR EACH ROW EXECUTE FUNCTION track_private.reject_retired_yard_product();
CREATE TRIGGER retired_yard_memo_effect BEFORE INSERT ON public.warehouse_memo_effects
  FOR EACH ROW EXECUTE FUNCTION track_private.reject_retired_yard_product();

CREATE FUNCTION public.convert_yard_product_to_half_yard(
  p_operation_id uuid, p_old_product_id uuid, p_new_sku text,
  p_expected_inventory jsonb, p_actor_id uuid, p_reason text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  source_product public.products;
  stock public.inventory;
  replacement_id uuid;
  replacement_stock_id uuid;
  actual_inventory jsonb;
  prior public.product_yard_conversions;
BEGIN
  -- This privileged support operation is never callable from a merchant browser.
  IF current_user <> 'service_role' AND COALESCE(auth.jwt()->>'role', '') <> 'service_role' THEN
    RAISE EXCEPTION 'Service role required' USING ERRCODE = '42501';
  END IF;
  IF p_operation_id IS NULL OR p_old_product_id IS NULL OR p_actor_id IS NULL
    OR p_expected_inventory IS NULL OR jsonb_typeof(p_expected_inventory) <> 'array'
    OR p_new_sku IS NULL OR length(btrim(p_new_sku)) NOT BETWEEN 1 AND 100
    OR p_reason IS NULL OR length(btrim(p_reason)) NOT BETWEEN 10 AND 1000 THEN
    RAISE EXCEPTION 'Valid operation, product, inventory snapshot, actor, SKU and reason are required';
  END IF;

  SELECT * INTO prior FROM public.product_yard_conversions WHERE operation_id = p_operation_id;
  IF FOUND THEN
    IF prior.old_product_id <> p_old_product_id OR prior.old_inventory <> p_expected_inventory
      OR prior.actor_id <> p_actor_id OR prior.reason <> p_reason
      OR (SELECT sku FROM public.products WHERE id = prior.new_product_id) <> btrim(p_new_sku) THEN
      RAISE EXCEPTION 'Operation ID already used with different conversion details';
    END IF;
    RETURN prior.new_product_id;
  END IF;

  -- Locks serialize conversion with new FK references and current inventory writes.
  SELECT * INTO source_product FROM public.products WHERE id = p_old_product_id FOR UPDATE;
  IF NOT FOUND OR source_product.stock_unit <> 'yard' OR source_product.status <> 'active'
     OR source_product.medical_stock_managed OR source_product.units_per_pack > 50000 THEN
    RAISE EXCEPTION 'Active non-medical whole-yard product with convertible pack size required';
  END IF;
  IF EXISTS (SELECT 1 FROM public.product_yard_conversions WHERE old_product_id = p_old_product_id) THEN
    RAISE EXCEPTION 'Product was already converted';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.users WHERE id = p_actor_id
    AND organization_id = source_product.organization_id AND role = 'business_owner' AND status = 'active') THEN
    RAISE EXCEPTION 'Active business owner authorisation required';
  END IF;
  IF EXISTS (SELECT 1 FROM public.products WHERE organization_id = source_product.organization_id AND sku = btrim(p_new_sku)) THEN
    RAISE EXCEPTION 'Replacement SKU already exists';
  END IF;
  -- A half-yard unit needs exact half prices in kobo; do not round silently.
  IF mod(source_product.selling_price * 100, 2) <> 0 OR mod(source_product.cost_price * 100, 2) <> 0 THEN
    RAISE EXCEPTION 'Price or cost cannot be halved exactly in kobo';
  END IF;
  IF EXISTS (SELECT 1 FROM public.purchase_order_items line JOIN public.purchase_orders po ON po.id = line.purchase_order_id
    WHERE line.product_id = p_old_product_id AND po.status NOT IN ('received', 'cancelled'))
    OR EXISTS (SELECT 1 FROM public.warehouse_transfers
      WHERE product_id = p_old_product_id AND status = 'pending')
    OR EXISTS (SELECT 1 FROM public.vendor_transaction_items line JOIN public.vendor_transactions txn ON txn.id = line.vendor_transaction_id
      WHERE line.product_id = p_old_product_id AND txn.status NOT IN ('completed', 'cancelled'))
    OR EXISTS (SELECT 1 FROM public.warehouse_memos
      WHERE organization_id = source_product.organization_id AND status IN ('draft', 'sent', 'submitted'))
    OR EXISTS (SELECT 1 FROM public.product_cost_history
      WHERE product_id = p_old_product_id AND expiry_date >= current_date) THEN
    RAISE EXCEPTION 'Close pending product work and resolve expiry batches before conversion';
  END IF;

  PERFORM 1 FROM public.inventory WHERE product_id = p_old_product_id ORDER BY warehouse_id FOR UPDATE;
  SELECT COALESCE(jsonb_agg(jsonb_build_object('warehouse_id', warehouse_id, 'quantity', quantity)
    ORDER BY warehouse_id), '[]'::jsonb) INTO actual_inventory
    FROM public.inventory WHERE product_id = p_old_product_id;
  IF actual_inventory <> p_expected_inventory THEN
    RAISE EXCEPTION 'Inventory changed or another location is missing; refresh and retry';
  END IF;
  IF EXISTS (SELECT 1 FROM public.inventory WHERE product_id = p_old_product_id
    AND (quantity < 0 OR quantity > 1073741823 OR min_stock_level > 1073741823
      OR max_stock_level > 1073741823)) THEN
    RAISE EXCEPTION 'Inventory or reorder limits cannot be doubled safely';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger
    WHERE tgrelid = 'public.inventory'::regclass AND tgname = 'stock_ledger'
      AND tgenabled IN ('O', 'A') AND NOT tgisinternal) THEN
    RAISE EXCEPTION 'Inventory movement ledger trigger is unavailable';
  END IF;

  PERFORM pg_catalog.set_config('track.reason',
    'Whole-yard conversion ' || p_operation_id::text, true);

  -- Move the scan code to the sellable SKU. Two matching products would make
  -- online and offline barcode lookups ambiguous, even if one is inactive.
  UPDATE public.products SET barcode = NULL WHERE id = p_old_product_id;

  INSERT INTO public.products
    (organization_id, name, make, description, image_url, sku, barcode, selling_price,
     cost_price, category_id, supplier_id, status, created_by, stock_unit,
     variant_size, variant_colour, model, units_per_pack)
  VALUES
    (source_product.organization_id, source_product.name, source_product.make,
     source_product.description, source_product.image_url, btrim(p_new_sku),
     source_product.barcode,
     source_product.selling_price / 2, source_product.cost_price / 2,
     source_product.category_id, source_product.supplier_id, 'active', p_actor_id,
     'half-yard', source_product.variant_size, source_product.variant_colour,
     source_product.model, source_product.units_per_pack * 2)
  RETURNING id INTO replacement_id;

  FOR stock IN SELECT * FROM public.inventory WHERE product_id = p_old_product_id ORDER BY warehouse_id LOOP
    UPDATE public.inventory SET quantity = 0 WHERE id = stock.id;
    INSERT INTO public.inventory
      (organization_id, product_id, warehouse_id, quantity, min_stock_level, max_stock_level)
    VALUES (stock.organization_id, replacement_id, stock.warehouse_id,
      stock.quantity * 2, stock.min_stock_level * 2,
      CASE WHEN stock.max_stock_level IS NULL THEN NULL ELSE stock.max_stock_level * 2 END)
    RETURNING id INTO replacement_stock_id;
    IF stock.quantity <> 0 AND (
      NOT EXISTS (SELECT 1 FROM public.inventory_movements WHERE reference_type = 'inventory_ledger'
        AND reference_id = stock.id AND product_id = p_old_product_id AND quantity = -stock.quantity
        AND notes = 'Whole-yard conversion ' || p_operation_id::text)
      OR NOT EXISTS (SELECT 1 FROM public.inventory_movements WHERE reference_type = 'inventory_ledger'
        AND reference_id = replacement_stock_id AND product_id = replacement_id AND quantity = stock.quantity * 2
        AND notes = 'Whole-yard conversion ' || p_operation_id::text)
    ) THEN
      RAISE EXCEPTION 'Inventory movement ledger did not record both sides of conversion';
    END IF;
  END LOOP;
  UPDATE public.products SET status = 'inactive' WHERE id = p_old_product_id;
  INSERT INTO public.product_yard_conversions
    (operation_id, organization_id, old_product_id, new_product_id, actor_id, old_inventory, reason)
  VALUES (p_operation_id, source_product.organization_id, p_old_product_id,
    replacement_id, p_actor_id, actual_inventory, p_reason);
  INSERT INTO public.audit_logs
    (organization_id, user_id, action, resource_type, resource_id, old_values, new_values, reason)
  VALUES (source_product.organization_id, p_actor_id, 'YARD_PRODUCT_CONVERSION',
    'products', p_old_product_id,
    jsonb_build_object('old_product_id', p_old_product_id, 'inventory', actual_inventory),
    jsonb_build_object('new_product_id', replacement_id, 'sku', btrim(p_new_sku),
      'unit', 'half-yard', 'operation_id', p_operation_id), p_reason);
  RETURN replacement_id;
END $$;
REVOKE ALL ON FUNCTION public.convert_yard_product_to_half_yard(uuid,uuid,text,jsonb,uuid,text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.convert_yard_product_to_half_yard(uuid,uuid,text,jsonb,uuid,text)
  TO service_role;

COMMIT;
