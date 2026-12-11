-- One canonical movement for a reviewed intake receipt. Historical movements
-- remain immutable and manual stock and POS keep the normal inventory ledger.
CREATE TABLE track_private.ai_stock_movement_context (
  transaction_id xid8 PRIMARY KEY,
  organization_id uuid NOT NULL,
  product_id uuid NOT NULL,
  warehouse_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  receipt_id uuid NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0)
);
ALTER TABLE track_private.ai_stock_movement_context ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON track_private.ai_stock_movement_context FROM PUBLIC, anon, authenticated;

CREATE POLICY ai_stock_receipt_movement_server_write ON public.inventory_movements
  AS RESTRICTIVE FOR ALL TO anon, authenticated USING (true)
  WITH CHECK (reference_type IS DISTINCT FROM 'ai_stock_receipt');

CREATE OR REPLACE FUNCTION track_private.record_stock_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  delta integer := NEW.quantity - CASE WHEN TG_OP = 'INSERT' THEN 0 ELSE OLD.quantity END;
  movement_actor_id uuid := auth.uid();
BEGIN
  IF delta = 0 THEN RETURN NEW; END IF;

  -- The private cost writer consumes this scope and records the movement in
  -- the same transaction. A caller-set session variable is never authority.
  IF EXISTS (
    SELECT 1 FROM track_private.ai_stock_movement_context AS context
    WHERE context.transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
      AND context.organization_id = NEW.organization_id AND context.product_id = NEW.product_id
      AND context.warehouse_id = NEW.warehouse_id AND context.actor_id = movement_actor_id
      AND context.quantity = delta
  ) THEN RETURN NEW; END IF;

  INSERT INTO public.inventory_movements (organization_id,product_id,warehouse_id,movement_type,
    quantity,reference_id,reference_type,notes,created_by,original_device_timestamp)
  VALUES (NEW.organization_id,NEW.product_id,NEW.warehouse_id,'adjustment',delta,NEW.id,'inventory_ledger',
    COALESCE(NULLIF(current_setting('track.reason',true),''),'Server-recorded stock change'),
    movement_actor_id,NEW.original_device_timestamp);
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION track_private.record_stock_change() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION track_private.apply_purchase_cost_receipt(
  p_org uuid,p_product uuid,p_warehouse uuid,p_order uuid,p_source uuid,p_quantity integer,
  p_unit_cost numeric,p_actor uuid,p_already_added boolean,p_notes text
) RETURNS numeric LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  product_row public.products;
  stock_row record;
  old_quantity integer := 0;
  new_cost numeric(12,2);
  movement_reference text;
BEGIN
  IF p_quantity <= 0 OR p_unit_cost < 0 THEN RAISE EXCEPTION 'Invalid receipt quantity or cost'; END IF;
  SELECT * INTO product_row FROM public.products WHERE id=p_product AND organization_id=p_org FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Purchase product does not belong to this business'; END IF;
  FOR stock_row IN SELECT quantity FROM public.inventory WHERE organization_id=p_org AND product_id=p_product ORDER BY id FOR UPDATE LOOP
    old_quantity := old_quantity + stock_row.quantity;
  END LOOP;
  IF p_already_added THEN
    old_quantity := old_quantity - p_quantity;
    IF old_quantity < 0 THEN RAISE EXCEPTION 'Received stock is less than the order quantity'; END IF;
  ELSE
    INSERT INTO public.inventory (organization_id,product_id,warehouse_id,quantity,min_stock_level)
    VALUES (p_org,p_product,p_warehouse,p_quantity,5)
    ON CONFLICT (product_id,warehouse_id) DO UPDATE SET quantity=public.inventory.quantity+EXCLUDED.quantity;

    IF p_order IS NULL THEN
      DELETE FROM track_private.ai_stock_movement_context AS context
      WHERE context.transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
        AND context.organization_id = p_org AND context.product_id = p_product
        AND context.warehouse_id = p_warehouse AND context.actor_id = p_actor
        AND context.receipt_id = p_source AND context.quantity = p_quantity;
      movement_reference := CASE WHEN FOUND THEN 'ai_stock_receipt' ELSE 'stock_receipt' END;
    ELSE
      movement_reference := 'purchase_order';
    END IF;

    INSERT INTO public.inventory_movements (organization_id,product_id,warehouse_id,movement_type,
      quantity,reference_id,reference_type,notes,created_by)
    VALUES (p_org,p_product,p_warehouse,'in',p_quantity,COALESCE(p_order,p_source),movement_reference,
      COALESCE(NULLIF(trim(p_notes),''),'Received from purchase order'),p_actor);
  END IF;
  new_cost := track_private.stock_review_average(old_quantity,product_row.cost_price,p_quantity,p_unit_cost);
  UPDATE public.products SET cost_price=new_cost WHERE id=p_product;
  INSERT INTO public.product_cost_history (organization_id,product_id,warehouse_id,source_type,source_id,
    purchase_order_id,purchase_order_item_id,previous_stock,received_quantity,unit_cost,previous_average_cost,new_average_cost,recorded_by,notes)
  VALUES (p_org,p_product,p_warehouse,CASE WHEN p_order IS NULL THEN 'stock_receipt' ELSE 'purchase_order' END,
    p_source,p_order,CASE WHEN p_order IS NULL THEN NULL ELSE p_source END,old_quantity,p_quantity,p_unit_cost,product_row.cost_price,new_cost,p_actor,p_notes);
  RETURN new_cost;
END $$;

-- Preserve the original receipt and cost implementation, including source,
-- entitlement, idempotency, product, warehouse and cost bounds checks.
ALTER FUNCTION track_private.apply_ai_stock_receipt_base(uuid,integer,uuid,uuid,integer,numeric)
  RENAME TO apply_ai_stock_receipt_with_cost;
REVOKE ALL ON FUNCTION track_private.apply_ai_stock_receipt_with_cost(uuid,integer,uuid,uuid,integer,numeric)
  FROM PUBLIC, anon, authenticated;

CREATE FUNCTION track_private.apply_ai_stock_receipt_base(
  p_job_id uuid,p_row_index integer,p_product_id uuid,p_warehouse_id uuid,p_quantity integer,p_unit_cost numeric
) RETURNS numeric LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  actor_id uuid := auth.uid();
  org_id uuid;
  average_cost numeric;
BEGIN
  -- Existing receipts follow their original recovery path and have no new ledger effect.
  IF EXISTS (SELECT 1 FROM public.ai_stock_receipts WHERE job_id = p_job_id AND row_index = p_row_index) THEN
    RETURN track_private.apply_ai_stock_receipt_with_cost(p_job_id,p_row_index,p_product_id,p_warehouse_id,p_quantity,p_unit_cost);
  END IF;

  SELECT job.organization_id INTO org_id FROM public.ai_jobs AS job
  WHERE job.id = p_job_id AND job.user_id = actor_id;
  IF org_id IS NULL THEN RAISE EXCEPTION 'Ready stock proposal not found'; END IF;

  INSERT INTO track_private.ai_stock_movement_context (transaction_id,organization_id,product_id,warehouse_id,actor_id,receipt_id,quantity)
  VALUES (pg_catalog.pg_current_xact_id(),org_id,p_product_id,p_warehouse_id,actor_id,
    pg_catalog.md5(p_job_id::text || ':' || p_row_index::text)::uuid,p_quantity);

  average_cost := track_private.apply_ai_stock_receipt_with_cost(p_job_id,p_row_index,p_product_id,p_warehouse_id,p_quantity,p_unit_cost);
  IF EXISTS (
    SELECT 1 FROM track_private.ai_stock_movement_context AS context
    WHERE context.transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
  ) THEN
    RAISE EXCEPTION 'AI stock movement was not recorded for this receipt';
  END IF;
  RETURN average_cost;
END $$;
REVOKE ALL ON FUNCTION track_private.apply_ai_stock_receipt_base(uuid,integer,uuid,uuid,integer,numeric)
  FROM PUBLIC, anon, authenticated;
