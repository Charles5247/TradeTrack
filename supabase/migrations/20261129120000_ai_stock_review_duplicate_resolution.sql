BEGIN;

-- Optional dispositions stay with the immutable source-indexed revision.
-- A resolved donor is deliberately ineligible for an independent receipt.
CREATE OR REPLACE FUNCTION track_private.stock_review_validate_rows(p_rows jsonb,p_count integer) RETURNS void
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE row_value jsonb; target jsonb; resolution jsonb; target_index integer;
  position integer := 0; field text; combined record;
BEGIN
  IF jsonb_typeof(p_rows) IS DISTINCT FROM 'array' OR jsonb_array_length(p_rows) <> p_count OR p_count < 1 THEN
    RAISE EXCEPTION 'STOCK_REVIEW_INVALID: Keep every original source row';
  END IF;
  FOR row_value IN SELECT value FROM jsonb_array_elements(p_rows) LOOP
    IF jsonb_typeof(row_value) IS DISTINCT FROM 'object' OR row_value->'row_index' IS DISTINCT FROM to_jsonb(position)
      OR row_value->>'mode' IS NULL OR row_value->>'mode' <> ALL(ARRAY['existing','new'])
      OR jsonb_typeof(row_value->'zero_confirmed') IS DISTINCT FROM 'boolean'
      OR EXISTS(SELECT 1 FROM jsonb_object_keys(row_value) k WHERE k <> ALL(ARRAY[
        'row_index','mode','product_id','warehouse_id','quantity','unit_cost','zero_confirmed','name','sku','stock_unit','selling_price','resolution'])) THEN
      RAISE EXCEPTION 'STOCK_REVIEW_INVALID: Invalid review row';
    END IF;
    FOREACH field IN ARRAY ARRAY['product_id','warehouse_id','quantity','unit_cost','selling_price'] LOOP
      IF jsonb_typeof(row_value->field) IS NULL OR jsonb_typeof(row_value->field) <> ALL(ARRAY['null','string']) THEN
        RAISE EXCEPTION 'STOCK_REVIEW_INVALID: Draft values must be strings or unresolved';
      END IF;
    END LOOP;
    FOREACH field IN ARRAY ARRAY['name','sku','stock_unit'] LOOP
      IF jsonb_typeof(row_value->field) IS DISTINCT FROM 'string' THEN RAISE EXCEPTION 'STOCK_REVIEW_INVALID: Invalid product draft'; END IF;
    END LOOP;
    resolution := row_value->'resolution';
    IF resolution IS NOT NULL THEN
      IF jsonb_typeof(resolution) IS DISTINCT FROM 'object'
        OR NOT resolution ?& ARRAY['kind','target_row_index','original_mode','original_product_id']
        OR (SELECT count(*) FROM jsonb_object_keys(resolution)) <> 4
        OR resolution->>'kind' IS NULL OR resolution->>'kind' <> ALL(ARRAY['excluded_duplicate','combined_duplicate'])
        OR resolution->>'original_mode' IS NULL OR resolution->>'original_mode' <> ALL(ARRAY['existing','new'])
        OR row_value->>'mode' <> 'existing' OR row_value->>'product_id' IS NOT NULL
        OR jsonb_typeof(resolution->'target_row_index') IS DISTINCT FROM 'number'
        OR COALESCE(resolution->>'target_row_index','') !~ '^[0-9]{1,9}$' THEN
        RAISE EXCEPTION 'STOCK_REVIEW_INVALID: Invalid duplicate resolution';
      END IF;
      target_index := (resolution->>'target_row_index')::integer;
      target := p_rows->target_index;
      IF target_index = position OR target IS NULL OR target ? 'resolution'
        OR target->>'mode' IS DISTINCT FROM resolution->>'original_mode'
        OR (resolution->>'original_mode' = 'existing' AND (
          COALESCE(resolution->>'original_product_id','') !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
          OR target->>'product_id' IS DISTINCT FROM resolution->>'original_product_id'))
        OR (resolution->>'original_mode' = 'new' AND (
          resolution->'original_product_id' IS DISTINCT FROM 'null'::jsonb
          OR lower(btrim(target->>'name')) IS DISTINCT FROM lower(btrim(row_value->>'name'))
          OR lower(btrim(target->>'sku')) IS DISTINCT FROM lower(btrim(row_value->>'sku'))
          OR target->>'stock_unit' IS DISTINCT FROM row_value->>'stock_unit'))
        OR target->>'warehouse_id' IS NULL OR target->>'warehouse_id' IS DISTINCT FROM row_value->>'warehouse_id'
        OR COALESCE(row_value->>'quantity','') !~ '^[0-9]{1,10}$'
        OR COALESCE(target->>'quantity','') !~ '^[0-9]{1,10}$'
        OR COALESCE(row_value->>'unit_cost','') !~ '^[0-9]{1,10}(\.[0-9]{1,2})?$'
        OR COALESCE(target->>'unit_cost','') !~ '^[0-9]{1,10}(\.[0-9]{1,2})?$' THEN
        RAISE EXCEPTION 'STOCK_REVIEW_INVALID: Resolve rows for the same product, receiving location and buying cost';
      END IF;
      IF (row_value->>'quantity')::numeric NOT BETWEEN 1 AND 2147483647
        OR (target->>'quantity')::numeric NOT BETWEEN 1 AND 2147483647
        OR (target->>'unit_cost')::numeric <> (row_value->>'unit_cost')::numeric
        OR ((row_value->>'unit_cost')::numeric = 0 AND (row_value->'zero_confirmed' IS DISTINCT FROM 'true'::jsonb
          OR target->'zero_confirmed' IS DISTINCT FROM 'true'::jsonb)) THEN
        RAISE EXCEPTION 'STOCK_REVIEW_INVALID: Check duplicate quantities and unit costs';
      END IF;
    END IF;
    position := position + 1;
  END LOOP;
  FOR combined IN SELECT (value->'resolution'->>'target_row_index')::integer AS target_index,
      sum((value->>'quantity')::numeric) AS donor_quantity
    FROM jsonb_array_elements(p_rows) WHERE value->'resolution'->>'kind' = 'combined_duplicate' GROUP BY 1 LOOP
    IF (p_rows->combined.target_index->>'quantity')::numeric <= combined.donor_quantity THEN
      RAISE EXCEPTION 'STOCK_REVIEW_INVALID: Include the primary quantity when combining stock';
    END IF;
  END LOOP;
END $$;

CREATE FUNCTION track_private.keep_completed_stock_duplicate_resolution() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE previous_rows jsonb; change record;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.ai_stock_receipts WHERE job_id=NEW.job_id) THEN RETURN NEW; END IF;
  SELECT rows INTO previous_rows FROM public.ai_stock_review_revisions
    WHERE job_id=NEW.job_id AND revision=NEW.revision-1;
  FOR change IN SELECT value, ordinality::integer - 1 AS row_index FROM jsonb_array_elements(NEW.rows) WITH ORDINALITY LOOP
    IF (change.value IS DISTINCT FROM previous_rows->change.row_index)
      AND EXISTS (SELECT 1 FROM public.ai_stock_receipts r WHERE r.job_id=NEW.job_id AND r.row_index IN (
        (change.value->'resolution'->>'target_row_index')::integer,
        (previous_rows->change.row_index->'resolution'->>'target_row_index')::integer)) THEN
      RAISE EXCEPTION 'COMPLETED_ROW_IMMUTABLE: Keep the original resolved rows for a saved receipt';
    END IF;
  END LOOP;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION track_private.keep_completed_stock_duplicate_resolution() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER ai_stock_review_resolved_rows_immutable
  BEFORE INSERT ON public.ai_stock_review_revisions FOR EACH ROW
  EXECUTE FUNCTION track_private.keep_completed_stock_duplicate_resolution();

COMMIT;
