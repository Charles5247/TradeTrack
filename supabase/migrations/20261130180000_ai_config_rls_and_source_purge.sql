BEGIN;

-- 1. Align track_private.manage_ai_price_change with the 600-second default TTL fallback
-- when organizations.settings omits 'ai_stock_review_ttl_seconds', while keeping explicit
-- invalid values rejected with PRICE_NOT_CONFIGURED.
DO $migration$
BEGIN
  IF to_regclass('track_private.ai_product_price_operations') IS NOT NULL THEN
    EXECUTE $fn$
      CREATE OR REPLACE FUNCTION track_private.manage_ai_price_change(
        p_actor_id uuid, p_organization_id uuid, p_action text, p_operation_id uuid,
        p_job_id uuid, p_row_index integer, p_new_price_minor bigint, p_review_digest text,
        p_access_until timestamptz
      ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $body$
      DECLARE
        operation track_private.ai_product_price_operations;
        receipt public.ai_stock_receipts;
        product public.products;
        product_version text;
        old_price_minor bigint;
        reviewed_until timestamptz;
        digest text;
        ttl text;
        original_sub text;
        original_claims text;
        eligible_until timestamptz;
      BEGIN
        IF p_operation_id IS NULL OR p_action IS NULL OR p_action NOT IN ('prepare', 'approve', 'status') THEN
          RAISE EXCEPTION 'PRICE_INVALID';
        END IF;

        PERFORM 1 FROM public.users
          WHERE id = p_actor_id AND organization_id = p_organization_id
            AND role = 'business_owner' AND status = 'active'
          FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'PRICE_FORBIDDEN'; END IF;

        IF p_action <> 'status' THEN
          IF p_access_until IS NULL OR p_access_until <= clock_timestamp() THEN
            RAISE EXCEPTION 'PRICE_FORBIDDEN';
          END IF;

          original_sub := current_setting('request.jwt.claim.sub', true);
          original_claims := current_setting('request.jwt.claims', true);
          BEGIN
            PERFORM set_config('request.jwt.claim.sub', p_actor_id::text, true);
            PERFORM set_config('request.jwt.claims', jsonb_set(
              COALESCE(NULLIF(original_claims, '')::jsonb, '{}'::jsonb), '{sub}', to_jsonb(p_actor_id)
            )::text, true);
            PERFORM track_private.stock_review_actor(true);
            eligible_until := (public.verify_business_subscription()->>'valid_until')::timestamptz;
            PERFORM set_config('request.jwt.claim.sub', COALESCE(original_sub, ''), true);
            PERFORM set_config('request.jwt.claims', COALESCE(original_claims, ''), true);
          EXCEPTION WHEN raise_exception THEN
            IF SQLERRM LIKE 'STOCK_REVIEW_FORBIDDEN:%'
              OR SQLERRM IN ('AI requires the introductory period or Growth and above',
                'Business owner required', 'Authentication required', 'Business membership required') THEN
              RAISE EXCEPTION 'PRICE_FORBIDDEN';
            END IF;
            RAISE;
          END;
          IF eligible_until IS NULL OR eligible_until <= clock_timestamp() THEN
            RAISE EXCEPTION 'PRICE_FORBIDDEN';
          END IF;
        END IF;

        SELECT CASE WHEN settings ? 'ai_stock_review_ttl_seconds'
          THEN settings->>'ai_stock_review_ttl_seconds' ELSE '600' END
          INTO ttl FROM public.organizations
          WHERE id = p_organization_id AND currency = 'NGN' FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'PRICE_FORBIDDEN'; END IF;

        IF p_action = 'prepare' THEN
          IF p_job_id IS NULL OR p_row_index IS NULL OR p_row_index < 0
            OR p_new_price_minor IS NULL OR p_new_price_minor NOT BETWEEN 0 AND 999999999999 THEN
            RAISE EXCEPTION 'PRICE_INVALID';
          END IF;
        ELSIF p_action = 'approve' AND (p_review_digest IS NULL OR p_review_digest !~ '^[0-9a-f]{64}$') THEN
          RAISE EXCEPTION 'PRICE_INVALID';
        END IF;

        SELECT * INTO operation FROM track_private.ai_product_price_operations WHERE id = p_operation_id FOR UPDATE;
        IF FOUND AND (operation.organization_id IS DISTINCT FROM p_organization_id
            OR operation.owner_id IS DISTINCT FROM p_actor_id) THEN
          RAISE EXCEPTION 'PRICE_NOT_FOUND';
        END IF;

        IF p_action = 'prepare' THEN
          IF operation.id IS NULL THEN
            SELECT r.* INTO receipt FROM public.ai_stock_receipts r
              JOIN public.ai_jobs j ON j.id = r.job_id AND j.organization_id = r.organization_id
              WHERE r.job_id = p_job_id AND r.row_index = p_row_index
                AND r.organization_id = p_organization_id AND r.approved_by = p_actor_id
                AND j.user_id = p_actor_id AND j.kind = 'inventory' AND r.created_product = false
                AND r.approval_id IS NOT NULL AND r.operation_id IS NOT NULL AND r.review_digest IS NOT NULL;
            IF NOT FOUND THEN RAISE EXCEPTION 'PRICE_NOT_FOUND'; END IF;

            SELECT p.xmin::text INTO product_version FROM public.products p
              WHERE p.id = receipt.product_id AND p.organization_id = p_organization_id AND p.status = 'active'
              FOR UPDATE;
            IF NOT FOUND THEN RAISE EXCEPTION 'PRICE_NOT_FOUND'; END IF;
            IF LEAST(p_access_until, eligible_until) <= clock_timestamp() THEN RAISE EXCEPTION 'PRICE_FORBIDDEN'; END IF;
            SELECT * INTO STRICT product FROM public.products WHERE id = receipt.product_id;
            old_price_minor := (product.selling_price * 100)::bigint;
            IF old_price_minor = p_new_price_minor THEN RAISE EXCEPTION 'PRICE_UNCHANGED'; END IF;
            IF ttl IS NULL OR ttl !~ '^[0-9]{1,4}$' THEN RAISE EXCEPTION 'PRICE_NOT_CONFIGURED'; END IF;
            IF ttl::integer NOT BETWEEN 60 AND 3600 THEN RAISE EXCEPTION 'PRICE_NOT_CONFIGURED'; END IF;
            reviewed_until := clock_timestamp() + make_interval(secs => ttl::integer);
            digest := encode(sha256(convert_to(jsonb_build_array(
              p_operation_id, p_actor_id, p_organization_id, receipt.id, p_job_id, p_row_index,
              product.id, product_version, old_price_minor, p_new_price_minor, reviewed_until
            )::text, 'UTF8')), 'hex');

            INSERT INTO track_private.ai_product_price_operations (
              id, organization_id, owner_id, receipt_id, job_id, row_index,
              product_id, product_name, product_version, old_price_minor,
              new_price_minor, review_digest, expires_at
            ) VALUES (
              p_operation_id, p_organization_id, p_actor_id, receipt.id, p_job_id, p_row_index,
              product.id, product.name, product_version, old_price_minor,
              p_new_price_minor, digest, reviewed_until
            ) ON CONFLICT (id) DO NOTHING;
            SELECT * INTO STRICT operation FROM track_private.ai_product_price_operations
              WHERE id = p_operation_id FOR UPDATE;
            IF operation.organization_id IS DISTINCT FROM p_organization_id
              OR operation.owner_id IS DISTINCT FROM p_actor_id THEN
              RAISE EXCEPTION 'PRICE_NOT_FOUND';
            END IF;
          END IF;

          IF ROW(operation.job_id, operation.row_index, operation.new_price_minor)
             IS DISTINCT FROM ROW(p_job_id, p_row_index, p_new_price_minor) THEN
            RAISE EXCEPTION 'PRICE_PAYLOAD_CHANGED';
          END IF;
        ELSIF operation.id IS NULL THEN
          RAISE EXCEPTION 'PRICE_NOT_FOUND';
        ELSIF p_action = 'approve' THEN
          IF operation.review_digest IS DISTINCT FROM p_review_digest THEN
            RAISE EXCEPTION 'PRICE_PAYLOAD_CHANGED';
          END IF;
          IF operation.status = 'prepared' THEN
            SELECT p.xmin::text INTO product_version FROM public.products p
              WHERE p.id = operation.product_id AND p.organization_id = p_organization_id AND p.status = 'active'
              FOR UPDATE;

            IF LEAST(p_access_until, eligible_until) <= clock_timestamp() THEN RAISE EXCEPTION 'PRICE_FORBIDDEN'; END IF;
            IF operation.expires_at <= clock_timestamp() THEN
              UPDATE track_private.ai_product_price_operations SET status = 'expired'
                WHERE id = operation.id RETURNING * INTO operation;
            ELSIF product_version IS DISTINCT FROM operation.product_version THEN
              UPDATE track_private.ai_product_price_operations SET status = 'conflict'
                WHERE id = operation.id RETURNING * INTO operation;
            ELSE
              UPDATE public.products SET selling_price = operation.new_price_minor::numeric / 100,
                updated_at = clock_timestamp()
                WHERE id = operation.product_id AND organization_id = p_organization_id
                  AND selling_price = operation.old_price_minor::numeric / 100;
              IF NOT FOUND THEN
                UPDATE track_private.ai_product_price_operations SET status = 'conflict'
                  WHERE id = operation.id RETURNING * INTO operation;
              ELSE
                INSERT INTO public.audit_logs (
                  organization_id, user_id, action, resource_type, resource_id, old_values, new_values, reason, correlation_id
                ) VALUES (
                  p_organization_id, p_actor_id, 'AI_PRODUCT_PRICE_APPROVED', 'product', operation.product_id,
                  jsonb_build_object('selling_price_minor', operation.old_price_minor::text),
                  jsonb_build_object('selling_price_minor', operation.new_price_minor::text,
                    'job_id', operation.job_id, 'receipt_id', operation.receipt_id,
                    'review_digest', operation.review_digest),
                  'Business Owner approved the exact existing-product selling price', operation.id
                );
                UPDATE track_private.ai_product_price_operations SET status = 'completed', completed_at = clock_timestamp()
                  WHERE id = operation.id RETURNING * INTO operation;
              END IF;
            END IF;
          END IF;
        END IF;

        RETURN jsonb_build_object(
          'operationId', operation.id, 'job', operation.job_id, 'rowIndex', operation.row_index,
          'productId', operation.product_id, 'productName', operation.product_name,
          'oldPriceMinor', operation.old_price_minor::text, 'newPriceMinor', operation.new_price_minor::text,
          'reviewDigest', operation.review_digest,
          'status', CASE WHEN operation.status = 'prepared' AND operation.expires_at <= clock_timestamp()
            THEN 'expired' ELSE operation.status END,
          'expiresAt', operation.expires_at, 'completedAt', operation.completed_at
        );
      END $body$;
    $fn$;
    REVOKE ALL ON FUNCTION track_private.manage_ai_price_change(uuid, uuid, text, uuid, uuid, integer, bigint, text, timestamptz)
      FROM PUBLIC, anon, authenticated;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
      GRANT EXECUTE ON FUNCTION track_private.manage_ai_price_change(uuid, uuid, text, uuid, uuid, integer, bigint, text, timestamptz)
        TO service_role;
    END IF;
  END IF;
END $migration$;

-- 2. Align AI new-product trial limit with 20261101074300 (1500 -> 2000).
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
       'piece','pair','pack','carton','bag','g','kg','mL','L','cm','m',
       'yard','bale','bundle','roll','dozen','set','tablet','bottle','vial'])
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

-- 3. Tighten ai_preferences and ai_deliveries SELECT RLS to active business owners.
DO $rls$
BEGIN
  IF to_regclass('public.ai_preferences') IS NOT NULL THEN
    DROP POLICY IF EXISTS ai_read ON public.ai_preferences;
    CREATE POLICY ai_read ON public.ai_preferences FOR SELECT TO authenticated USING (
      user_id = (SELECT auth.uid()) AND EXISTS (
        SELECT 1 FROM public.users u
        WHERE u.id = (SELECT auth.uid())
          AND u.organization_id = ai_preferences.organization_id
          AND u.role = 'business_owner'
          AND u.status = 'active'
      )
    );
  END IF;
  IF to_regclass('public.ai_deliveries') IS NOT NULL THEN
    DROP POLICY IF EXISTS ai_read ON public.ai_deliveries;
    CREATE POLICY ai_read ON public.ai_deliveries FOR SELECT TO authenticated USING (
      user_id = (SELECT auth.uid()) AND EXISTS (
        SELECT 1 FROM public.users u
        WHERE u.id = (SELECT auth.uid())
          AND u.organization_id = ai_deliveries.organization_id
          AND u.role = 'business_owner'
          AND u.status = 'active'
      )
    );
  END IF;
END $rls$;

-- 4. Server-only N-day post-close source_text purge keeping source_hash, receipts, and ai_no_delete.
CREATE TABLE track_private.ai_source_purge_context (
  transaction_id xid8 NOT NULL,
  job_id uuid NOT NULL,
  PRIMARY KEY (transaction_id, job_id)
);
ALTER TABLE track_private.ai_source_purge_context ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON track_private.ai_source_purge_context FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION track_private.guard_stock_source() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF OLD.source_hash IS NOT NULL AND ROW(NEW.source_kind,NEW.source_text,NEW.source_hash,NEW.source_byte_length,NEW.source_metadata)
    IS DISTINCT FROM ROW(OLD.source_kind,OLD.source_text,OLD.source_hash,OLD.source_byte_length,OLD.source_metadata) THEN
    IF OLD.source_text IS NOT NULL
      AND NEW.source_text IS NULL
      AND OLD.review_closed_at IS NOT NULL
      AND NEW.review_closed_at IS NOT DISTINCT FROM OLD.review_closed_at
      AND ROW(NEW.source_kind,NEW.source_hash,NEW.source_byte_length,NEW.source_metadata)
        IS NOT DISTINCT FROM ROW(OLD.source_kind,OLD.source_hash,OLD.source_byte_length,OLD.source_metadata)
      AND EXISTS (
        SELECT 1 FROM track_private.ai_source_purge_context AS context
        WHERE context.transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
          AND context.job_id = OLD.id
      ) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Source evidence is immutable';
  END IF;
  RETURN NEW;
END $$;

CREATE INDEX ai_jobs_purgeable_source_idx
  ON public.ai_jobs (review_closed_at)
  WHERE review_closed_at IS NOT NULL AND source_text IS NOT NULL;

CREATE FUNCTION track_private.purge_closed_ai_stock_sources(p_retention_days integer DEFAULT 30)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  cutoff timestamptz;
  purged_count integer := 0;
  target_ids uuid[];
BEGIN
  IF p_retention_days IS NULL OR p_retention_days NOT BETWEEN 1 AND 3650 THEN
    RAISE EXCEPTION 'INVALID_RETENTION_DAYS: Retention days must be between 1 and 3650';
  END IF;
  cutoff := pg_catalog.clock_timestamp() - pg_catalog.make_interval(days => p_retention_days);
  target_ids := ARRAY(
    SELECT id
    FROM public.ai_jobs
    WHERE review_closed_at IS NOT NULL
      AND review_closed_at <= cutoff
      AND source_text IS NOT NULL
    ORDER BY review_closed_at, id
    FOR UPDATE SKIP LOCKED
  );
  IF target_ids IS NULL OR pg_catalog.cardinality(target_ids) = 0 THEN
    RETURN 0;
  END IF;

  INSERT INTO track_private.ai_source_purge_context (transaction_id, job_id)
  SELECT pg_catalog.pg_current_xact_id(), id
  FROM unnest(target_ids) AS id
  ON CONFLICT DO NOTHING;

  UPDATE public.ai_jobs
  SET source_text = NULL
  WHERE id = ANY(target_ids);
  GET DIAGNOSTICS purged_count = ROW_COUNT;

  DELETE FROM track_private.ai_source_purge_context
  WHERE transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
    AND job_id = ANY(target_ids);

  RETURN purged_count;
END $$;

CREATE FUNCTION public.purge_closed_ai_stock_sources(p_retention_days integer DEFAULT 30)
RETURNS integer LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  SELECT track_private.purge_closed_ai_stock_sources(p_retention_days)
$$;

REVOKE ALL ON FUNCTION track_private.purge_closed_ai_stock_sources(integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.purge_closed_ai_stock_sources(integer) FROM PUBLIC, anon, authenticated;
DO $grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT USAGE ON SCHEMA track_private TO service_role;
    GRANT EXECUTE ON FUNCTION track_private.purge_closed_ai_stock_sources(integer) TO service_role;
    GRANT EXECUTE ON FUNCTION public.purge_closed_ai_stock_sources(integer) TO service_role;
  END IF;
END $grants$;

COMMIT;
