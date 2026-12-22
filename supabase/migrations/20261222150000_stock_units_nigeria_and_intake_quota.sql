-- Synchronize public.products stock_unit constraint, AI stock review preview/execution
-- unit allowlists (adding everyday Nigerian retail units: crate, tin, keg alongside roll/etc.),
-- and raise the hourly ai_jobs cap so deterministic spreadsheet intake never hits false 429s.
BEGIN;

-- 1. Unify public.products.stock_unit CHECK constraint (drops legacy products_stock_unit_check if present).
DO $$
DECLARE
  old_constraint record;
BEGIN
  IF to_regclass('public.products') IS NOT NULL THEN
    FOR old_constraint IN
      SELECT conname
      FROM pg_constraint
      WHERE conrelid = 'public.products'::regclass
        AND contype = 'c'
        AND conname IN ('products_stock_unit_check', 'products_stock_unit_supported')
    LOOP
      EXECUTE format('ALTER TABLE public.products DROP CONSTRAINT %I', old_constraint.conname);
    END LOOP;

    ALTER TABLE public.products ADD CONSTRAINT products_stock_unit_supported
      CHECK (stock_unit IN (
        'piece','pair','pack','carton','bag','crate','tin','keg',
        'g','kg','mL','L','cm','m','yard','half-yard','bale','bundle','roll',
        'dozen','set','tablet','bottle','vial'
      ));
  END IF;
END $$;

-- 2. Keep track_private.stock_review_group unit list in lockstep with public.products.
CREATE OR REPLACE FUNCTION track_private.stock_review_group(p_job public.ai_jobs,p_row jsonb,p_selection_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  product public.products; location public.warehouses; stock record;
  product_id uuid; warehouse_id uuid; quantity integer; unit_cost numeric; selling_price numeric;
  all_stock bigint := 0; destination_stock integer := 0; old_cost numeric := 0;
  inventory_snapshot jsonb := '[]'; dependencies jsonb; display_name text; display_unit text;
  product_token text; warehouse_token text; name_available boolean; sku_available boolean;
BEGIN
  IF p_row->>'mode' IS NULL OR COALESCE(p_row->>'quantity','') !~ '^\d+$'
    OR length(p_row->>'quantity') > 10 OR (p_row->>'quantity')::numeric NOT BETWEEN 1 AND 2147483647
    OR COALESCE(p_row->>'unit_cost','') !~ '^\d+(\.\d{1,2})?$'
    OR length(p_row->>'unit_cost') > 13 OR (p_row->>'unit_cost')::numeric > 9999999999.99
    OR ((p_row->>'unit_cost')::numeric=0 AND p_row->>'zero_confirmed' IS DISTINCT FROM 'true')
    OR COALESCE(p_row->>'warehouse_id','') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'REVIEW_NOT_READY: Resolve product, destination, whole quantity and known buying cost';
  END IF;
  warehouse_id := (p_row->>'warehouse_id')::uuid;
  quantity := (p_row->>'quantity')::integer;
  unit_cost := (p_row->>'unit_cost')::numeric;
  IF p_row->>'mode'='existing' THEN
    IF COALESCE(p_row->>'product_id','') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RAISE EXCEPTION 'REVIEW_NOT_READY: Choose a catalog product';
    END IF;
    product_id := (p_row->>'product_id')::uuid;
    SELECT * INTO product FROM public.products WHERE id=product_id AND organization_id=p_job.organization_id FOR UPDATE;
    IF product.id IS NULL OR product.status IS DISTINCT FROM 'active' OR COALESCE(product.medical_stock_managed,false) THEN
      RAISE EXCEPTION 'REVIEW_NOT_READY: Choose an active ordinary product in this business';
    END IF;
    SELECT xmin::text INTO product_token FROM public.products WHERE id=product.id;
    display_name := product.name; display_unit := product.stock_unit; old_cost := product.cost_price;
  ELSE
    IF length(btrim(p_row->>'name')) NOT BETWEEN 1 AND 255 OR length(btrim(p_row->>'sku')) NOT BETWEEN 1 AND 100
      OR p_row->>'stock_unit' <> ALL(ARRAY[
        'piece','pair','pack','carton','bag','crate','tin','keg',
        'g','kg','mL','L','cm','m','yard','half-yard','bale','bundle','roll',
        'dozen','set','tablet','bottle','vial'])
      OR COALESCE(p_row->>'selling_price','') !~ '^\d+(\.\d{1,2})?$' OR length(p_row->>'selling_price') > 13
      OR (p_row->>'selling_price')::numeric > 9999999999.99 THEN
      RAISE EXCEPTION 'REVIEW_NOT_READY: Resolve the new product name, SKU, unit and selling price';
    END IF;
    selling_price := (p_row->>'selling_price')::numeric;
    display_name := btrim(p_row->>'name'); display_unit := p_row->>'stock_unit';
    FOR stock IN SELECT id FROM public.products WHERE organization_id=p_job.organization_id ORDER BY id FOR SHARE LOOP NULL; END LOOP;
    SELECT NOT EXISTS(SELECT 1 FROM public.products WHERE organization_id=p_job.organization_id AND lower(name)=lower(display_name)),
      NOT EXISTS(SELECT 1 FROM public.products WHERE organization_id=p_job.organization_id AND lower(sku)=lower(btrim(p_row->>'sku')))
      INTO name_available,sku_available;
    IF NOT name_available OR NOT sku_available THEN RAISE EXCEPTION 'REVIEW_NOT_READY: Match the existing name or SKU instead of creating a duplicate'; END IF;
  END IF;
  SELECT * INTO location FROM public.warehouses WHERE id=warehouse_id AND organization_id=p_job.organization_id FOR SHARE;
  IF location.id IS NULL THEN RAISE EXCEPTION 'REVIEW_NOT_READY: Choose a warehouse in this business'; END IF;
  SELECT xmin::text INTO warehouse_token FROM public.warehouses WHERE id=location.id;
  IF product.id IS NOT NULL THEN
    FOR stock IN SELECT i.*,i.xmin::text AS row_token FROM public.inventory i
      WHERE i.organization_id=p_job.organization_id AND i.product_id=product.id ORDER BY i.id FOR UPDATE LOOP
      IF stock.quantity < 0 THEN RAISE EXCEPTION 'REVIEW_NOT_READY: Reconcile negative stock before receiving'; END IF;
      all_stock := all_stock+stock.quantity;
      IF stock.warehouse_id=location.id THEN destination_stock := stock.quantity; END IF;
      inventory_snapshot := inventory_snapshot || jsonb_build_array(jsonb_build_object(
        'id',stock.id,'warehouse_id',stock.warehouse_id,'quantity',stock.quantity,'version',stock.row_token));
    END LOOP;
    IF old_cost < 0 OR old_cost::text IN ('NaN','Infinity','-Infinity') THEN RAISE EXCEPTION 'REVIEW_NOT_READY: Review existing valuation'; END IF;
    IF all_stock > 0 AND old_cost=0 THEN RAISE EXCEPTION 'EXISTING_VALUATION_REVIEW_REQUIRED: Existing zero-cost stock is not evidence of known-free valuation'; END IF;
    dependencies := jsonb_build_object('product',jsonb_build_object('id',product.id,'version',product_token,
      'name',product.name,'sku',product.sku,'barcode',product.barcode,'stock_unit',product.stock_unit,
      'status',product.status,'medical_stock_managed',COALESCE(product.medical_stock_managed,false),'cost_minor',(product.cost_price*100)::bigint::text),
      'inventory',inventory_snapshot);
  ELSE
    dependencies := jsonb_build_object('new_product',jsonb_build_object('name',display_name,'sku',btrim(p_row->>'sku'),
      'name_available',name_available,'sku_available',sku_available));
  END IF;
  IF all_stock+quantity > 2147483647 OR destination_stock::bigint+quantity > 2147483647 THEN
    RAISE EXCEPTION 'REVIEW_NOT_READY: Receipt exceeds the supported stock range';
  END IF;
  dependencies := dependencies || jsonb_build_object('warehouse',jsonb_build_object('id',location.id,'name',location.name,'version',warehouse_token));
  RETURN jsonb_build_object('dependencies',dependencies,'group',jsonb_build_object(
    'row_index',(p_row->>'row_index')::integer,
    'operation_id',md5(p_selection_id::text || ':' || (p_row->>'row_index'))::uuid,
    'receipt_id',md5(p_job.id::text || ':' || (p_row->>'row_index'))::uuid,
    'mode',p_row->>'mode','product_id',product.id,'warehouse_id',location.id,
    'product_name',display_name,'warehouse_name',location.name,'stock_unit',display_unit,
    'quantity',quantity,'cost_kind',CASE WHEN unit_cost=0 THEN 'free' ELSE 'paid' END,
    'unit_cost_minor',(unit_cost*100)::bigint::text,
    'selling_price_minor',CASE WHEN selling_price IS NULL THEN NULL ELSE (selling_price*100)::bigint::text END,
    'stock_before',destination_stock,'stock_after',destination_stock+quantity,
    'cost_before_minor',(old_cost*100)::bigint::text,
    'cost_after_minor',(track_private.stock_review_average(all_stock::integer,old_cost,quantity,unit_cost)*100)::bigint::text));
END $$;

REVOKE ALL ON FUNCTION track_private.stock_review_group(public.ai_jobs, jsonb, uuid)
  FROM PUBLIC, anon, authenticated;

-- 3. Keep track_private.apply_ai_new_product_receipt_base unit list in lockstep with public.products.
CREATE OR REPLACE FUNCTION track_private.apply_ai_new_product_receipt_base(
  p_job_id uuid, p_row_index integer, p_name text, p_sku text,
  p_stock_unit text, p_selling_price numeric, p_warehouse_id uuid,
  p_quantity integer, p_unit_cost numeric
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  actor public.users;
  job public.ai_jobs;
  prior public.ai_stock_receipts;
  product_id uuid;
  product_limit integer;
  current_products integer;
  normalized_name text := pg_catalog.btrim(p_name);
  normalized_sku text := pg_catalog.btrim(p_sku);
  product_details jsonb;
BEGIN
  SELECT * INTO actor FROM public.users WHERE id = (SELECT auth.uid()) AND status = 'active';
  IF actor.id IS NULL OR actor.role <> 'business_owner'
     OR track_private.assert_ai_access() IS DISTINCT FROM actor.organization_id THEN
    RAISE EXCEPTION 'Only an entitled business owner can approve AI product creation';
  END IF;
  IF p_row_index IS NULL OR p_row_index < 0 OR p_job_id IS NULL
     OR normalized_name IS NULL OR pg_catalog.length(normalized_name) NOT BETWEEN 1 AND 255
     OR normalized_sku IS NULL OR pg_catalog.length(normalized_sku) NOT BETWEEN 1 AND 100
     OR p_stock_unit IS NULL OR p_stock_unit <> ALL(ARRAY[
       'piece','pair','pack','carton','bag','crate','tin','keg',
       'g','kg','mL','L','cm','m','yard','half-yard','bale','bundle','roll',
       'dozen','set','tablet','bottle','vial'])
     OR p_selling_price IS NULL OR p_selling_price < 0 OR p_selling_price > 9999999999.99
     OR p_quantity IS NULL OR p_quantity <= 0 OR p_unit_cost IS NULL
     OR p_unit_cost < 0 OR p_unit_cost > 9999999999.99 THEN
    RAISE EXCEPTION 'Enter a valid name, SKU, unit, selling price, quantity and buying cost';
  END IF;
  SELECT * INTO job FROM public.ai_jobs
    WHERE id = p_job_id AND organization_id = actor.organization_id
      AND user_id = actor.id AND kind = 'inventory' AND status = 'ready';
  IF job.id IS NULL OR pg_catalog.jsonb_typeof(job.result->'rows'->p_row_index) <> 'object' THEN
    RAISE EXCEPTION 'Ready source row not found in your stock proposal';
  END IF;
  product_details := pg_catalog.jsonb_build_object('name', normalized_name, 'sku', normalized_sku,
    'stock_unit', p_stock_unit, 'selling_price', p_selling_price);
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_job_id::text || ':' || p_row_index::text, 0));
  SELECT * INTO prior FROM public.ai_stock_receipts WHERE job_id = p_job_id AND row_index = p_row_index;
  IF prior.id IS NOT NULL THEN
    IF NOT prior.created_product OR prior.organization_id <> actor.organization_id
       OR prior.approved_by <> actor.id OR prior.approved_product IS DISTINCT FROM product_details
       OR prior.warehouse_id <> p_warehouse_id OR prior.quantity <> p_quantity
       OR prior.unit_cost <> p_unit_cost THEN
      RAISE EXCEPTION 'This proposal row was already applied with different changes';
    END IF;
    RETURN prior.product_id;
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(actor.organization_id::text || ':' || pg_catalog.lower(normalized_sku), 1));
  IF EXISTS (SELECT 1 FROM public.products WHERE organization_id = actor.organization_id
      AND (pg_catalog.lower(sku) = pg_catalog.lower(normalized_sku)
        OR pg_catalog.lower(name) = pg_catalog.lower(normalized_name))) THEN
    RAISE EXCEPTION 'A product with this name or SKU already exists; match it instead';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.warehouses WHERE id = p_warehouse_id
      AND organization_id = actor.organization_id) THEN
    RAISE EXCEPTION 'Choose a warehouse in your business';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(actor.organization_id::text || ':ai_product_limit', 2));
  SELECT CASE WHEN s.status = 'trial' THEN 2000 ELSE sp.max_products END
    INTO product_limit
    FROM public.subscriptions s
    JOIN public.subscription_plans sp ON sp.id = s.plan_id
    WHERE s.organization_id = actor.organization_id
    ORDER BY s.created_at DESC, s.id DESC LIMIT 1;
  SELECT pg_catalog.count(*) INTO current_products FROM public.products
    WHERE organization_id = actor.organization_id;
  IF product_limit IS NOT NULL AND product_limit <> -1
     AND current_products >= product_limit THEN
    RAISE EXCEPTION 'Your plan product limit has been reached';
  END IF;
  product_id := pg_catalog.md5(p_job_id::text || ':' || p_row_index::text || ':product')::uuid;
  INSERT INTO public.products
    (id, organization_id, name, sku, stock_unit, selling_price, cost_price, created_by)
  VALUES (product_id, actor.organization_id, normalized_name, normalized_sku,
    p_stock_unit, p_selling_price, 0, actor.id);
  PERFORM track_private.apply_ai_stock_receipt_base(p_job_id, p_row_index, product_id,
    p_warehouse_id, p_quantity, p_unit_cost);
  UPDATE public.ai_stock_receipts SET created_product = true, approved_product = product_details
    WHERE job_id = p_job_id AND row_index = p_row_index;
  INSERT INTO public.audit_logs
    (organization_id, user_id, action, resource_type, resource_id, new_values, correlation_id)
  VALUES (actor.organization_id, actor.id, 'AI_EXECUTED', 'products', product_id,
    product_details || pg_catalog.jsonb_build_object('job_id', p_job_id,
      'row_index', p_row_index), p_job_id);
  RETURN product_id;
END $$;

REVOKE ALL ON FUNCTION track_private.apply_ai_new_product_receipt_base(uuid, integer, text, text, text, numeric, uuid, integer, numeric)
  FROM PUBLIC, anon, authenticated;

-- 4. Raise hourly ai_jobs cap from 20 -> 120 so active shop setup / spreadsheet uploads
-- do not hit premature 429s while still enforcing server-side abuse throttling.
CREATE OR REPLACE FUNCTION public.reserve_ai_job(job_kind text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  org uuid;
  result uuid;
BEGIN
  org := track_private.assert_ai_access();
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(auth.uid()::text, 1));
  IF (SELECT pg_catalog.count(*) FROM public.ai_jobs
      WHERE user_id = auth.uid()
        AND created_at > pg_catalog.now() - interval '1 hour') >= 120 THEN
    RAISE EXCEPTION 'AI request limit reached. Try again later';
  END IF;
  INSERT INTO public.ai_jobs(organization_id, user_id, kind)
  VALUES (org, auth.uid(), job_kind)
  RETURNING id INTO result;
  INSERT INTO public.audit_logs(organization_id, user_id, action, resource_type, resource_id, reason)
  VALUES (org, auth.uid(), 'AI_REQUEST', 'ai_jobs', result, 'Trader requested assistance');
  RETURN result;
END $$;

GRANT EXECUTE ON FUNCTION public.reserve_ai_job(text) TO authenticated;

COMMIT;
