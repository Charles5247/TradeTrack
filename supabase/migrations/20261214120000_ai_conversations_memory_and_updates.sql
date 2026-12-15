BEGIN;

ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS updated_at timestamptz DEFAULT now();

-- ── 1. ai_conversations ──────────────────────────────────────────────────────
CREATE TABLE public.ai_conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  title text NOT NULL DEFAULT 'New conversation'
    CHECK (length(btrim(title)) BETWEEN 1 AND 160),
  active_canvas jsonb NOT NULL DEFAULT '{"type":"empty"}'::jsonb
    CHECK (
      jsonb_typeof(active_canvas) = 'object'
      AND active_canvas->>'type' IN ('empty', 'stock_review', 'inventory_update', 'analytics', 'invoice_compare')
    ),
  summary text
    CHECK (summary IS NULL OR length(summary) <= 4000),
  archived_at timestamptz,
  last_message_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (id, organization_id, user_id)
);

CREATE INDEX ai_conversations_owner_recent_idx
  ON public.ai_conversations (organization_id, user_id, archived_at, last_message_at DESC);

-- ── 2. ai_messages (STRICTLY NO RAW AUDIO COLUMNS) ───────────────────────────
CREATE TABLE public.ai_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL,
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
  input_mode text NOT NULL DEFAULT 'text' CHECK (input_mode IN ('text', 'voice', 'file')),
  content text NOT NULL CHECK (length(content) <= 20000),
  structured_payload jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(structured_payload) = 'object'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (conversation_id, organization_id, user_id)
    REFERENCES public.ai_conversations(id, organization_id, user_id) ON DELETE CASCADE
);

CREATE INDEX ai_messages_conv_created_idx
  ON public.ai_messages (conversation_id, created_at ASC, id ASC);

-- ── 3. ai_merchant_memory (3-Tier Semantic Memory, Owner-Inspectable) ────────
CREATE TABLE public.ai_merchant_memory (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  category text NOT NULL CHECK (
    category IN ('warehouse_default', 'product_alias', 'language_pref', 'analytics_pref', 'workflow_note')
  ),
  memory_key text NOT NULL CHECK (length(btrim(memory_key)) BETWEEN 1 AND 120),
  memory_value text NOT NULL CHECK (length(btrim(memory_value)) BETWEEN 1 AND 500),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  source text NOT NULL DEFAULT 'user_explicit' CHECK (source IN ('user_explicit', 'agent_confirmed')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (organization_id, user_id, category, memory_key)
);

CREATE INDEX ai_merchant_memory_owner_idx
  ON public.ai_merchant_memory (organization_id, user_id, category, updated_at DESC);

-- ── 4. ai_agent_runs (Observability & Rate-Limiting Telemetry, Zero PII) ─────
CREATE TABLE public.ai_agent_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  conversation_id uuid REFERENCES public.ai_conversations(id) ON DELETE SET NULL,
  provider text NOT NULL CHECK (provider IN ('gemini', 'mock')),
  model text NOT NULL CHECK (length(btrim(model)) BETWEEN 1 AND 80),
  intent text NOT NULL CHECK (length(btrim(intent)) BETWEEN 1 AND 80),
  step_count integer NOT NULL DEFAULT 0 CHECK (step_count BETWEEN 0 AND 12),
  tools_called text[] NOT NULL DEFAULT '{}',
  input_tokens integer NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens integer NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  thought_tokens integer NOT NULL DEFAULT 0 CHECK (thought_tokens >= 0),
  estimated_cost_usd numeric(10,6) NOT NULL DEFAULT 0 CHECK (estimated_cost_usd >= 0),
  latency_ms integer NOT NULL DEFAULT 0 CHECK (latency_ms >= 0),
  outcome text NOT NULL CHECK (outcome IN ('completed', 'clarify', 'rate_limited', 'timeout', 'failed', 'aborted')),
  error_code text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX ai_agent_runs_owner_rate_idx
  ON public.ai_agent_runs (organization_id, user_id, created_at DESC);

-- ── 5. ai_inventory_operations (Preview -> Approve -> Execute Digest Ledger) ─
CREATE TABLE public.ai_inventory_operations (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  owner_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  conversation_id uuid REFERENCES public.ai_conversations(id) ON DELETE SET NULL,
  payload_hash text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  requested_items jsonb NOT NULL CHECK (jsonb_typeof(requested_items) = 'array' AND jsonb_array_length(requested_items) BETWEEN 1 AND 50),
  preview_items jsonb NOT NULL CHECK (jsonb_typeof(preview_items) = 'array' AND jsonb_array_length(preview_items) BETWEEN 1 AND 50),
  review_digest text NOT NULL CHECK (review_digest ~ '^[0-9a-f]{64}$'),
  status text NOT NULL DEFAULT 'previewed' CHECK (status IN ('previewed', 'approved', 'executed', 'conflict', 'expired')),
  result jsonb,
  expires_at timestamptz NOT NULL,
  approved_at timestamptz,
  executed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (status <> 'approved' OR approved_at IS NOT NULL),
  CHECK ((status = 'executed') = (executed_at IS NOT NULL AND result IS NOT NULL))
);

CREATE INDEX ai_inventory_ops_owner_created_idx
  ON public.ai_inventory_operations (organization_id, owner_id, created_at DESC);

-- ── 6. Row-Level Security & Table Grants ─────────────────────────────────────
ALTER TABLE public.ai_conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_merchant_memory ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_agent_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_inventory_operations ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.ai_conversations, public.ai_messages, public.ai_merchant_memory,
  public.ai_agent_runs, public.ai_inventory_operations FROM PUBLIC, anon, authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.ai_conversations, public.ai_messages, public.ai_merchant_memory TO authenticated;
GRANT SELECT ON public.ai_agent_runs, public.ai_inventory_operations TO authenticated;

CREATE POLICY ai_conversations_owner_all ON public.ai_conversations FOR ALL TO authenticated
  USING (
    user_id = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1 FROM public.users u
      WHERE u.id = (SELECT auth.uid())
        AND u.organization_id = ai_conversations.organization_id
        AND u.role = 'business_owner'
        AND u.status = 'active'
    )
  )
  WITH CHECK (
    user_id = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1 FROM public.users u
      WHERE u.id = (SELECT auth.uid())
        AND u.organization_id = ai_conversations.organization_id
        AND u.role = 'business_owner'
        AND u.status = 'active'
    )
  );

CREATE POLICY ai_messages_owner_all ON public.ai_messages FOR ALL TO authenticated
  USING (
    user_id = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1 FROM public.users u
      WHERE u.id = (SELECT auth.uid())
        AND u.organization_id = ai_messages.organization_id
        AND u.role = 'business_owner'
        AND u.status = 'active'
    )
  )
  WITH CHECK (
    user_id = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1 FROM public.users u
      WHERE u.id = (SELECT auth.uid())
        AND u.organization_id = ai_messages.organization_id
        AND u.role = 'business_owner'
        AND u.status = 'active'
    )
  );

CREATE POLICY ai_merchant_memory_owner_all ON public.ai_merchant_memory FOR ALL TO authenticated
  USING (
    user_id = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1 FROM public.users u
      WHERE u.id = (SELECT auth.uid())
        AND u.organization_id = ai_merchant_memory.organization_id
        AND u.role = 'business_owner'
        AND u.status = 'active'
    )
  )
  WITH CHECK (
    user_id = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1 FROM public.users u
      WHERE u.id = (SELECT auth.uid())
        AND u.organization_id = ai_merchant_memory.organization_id
        AND u.role = 'business_owner'
        AND u.status = 'active'
    )
  );

CREATE POLICY ai_agent_runs_owner_select ON public.ai_agent_runs FOR SELECT TO authenticated
  USING (
    user_id = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1 FROM public.users u
      WHERE u.id = (SELECT auth.uid())
        AND u.organization_id = ai_agent_runs.organization_id
        AND u.role = 'business_owner'
        AND u.status = 'active'
    )
  );

CREATE POLICY ai_inventory_operations_owner_select ON public.ai_inventory_operations FOR SELECT TO authenticated
  USING (
    owner_id = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1 FROM public.users u
      WHERE u.id = (SELECT auth.uid())
        AND u.organization_id = ai_inventory_operations.organization_id
        AND u.role = 'business_owner'
        AND u.status = 'active'
    )
  );

-- ── 7. Serialization Helper ──────────────────────────────────────────────────
CREATE FUNCTION track_private.serialize_ai_inventory_op(
  op public.ai_inventory_operations,
  p_computed_status text DEFAULT NULL
) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT pg_catalog.jsonb_build_object(
    'operationId', op.id,
    'organizationId', op.organization_id,
    'ownerId', op.owner_id,
    'conversationId', op.conversation_id,
    'status', COALESCE(p_computed_status, op.status),
    'reviewDigest', op.review_digest,
    'requestedItems', op.requested_items,
    'previewItems', op.preview_items,
    'result', op.result,
    'expiresAt', op.expires_at,
    'approvedAt', op.approved_at,
    'executedAt', op.executed_at,
    'createdAt', op.created_at
  )
$$;
REVOKE ALL ON FUNCTION track_private.serialize_ai_inventory_op(public.ai_inventory_operations, text) FROM PUBLIC, anon, authenticated;

-- ── 8. preview_ai_inventory_update ───────────────────────────────────────────
CREATE FUNCTION public.preview_ai_inventory_update(
  p_operation_id uuid,
  p_items jsonb,
  p_conversation_id uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  actor public.users;
  op public.ai_inventory_operations;
  v_elem jsonb;
  v_idx integer;
  v_count integer;
  v_kind text;
  v_product_id_text text;
  v_warehouse_id_text text;
  v_product_id uuid;
  v_warehouse_id uuid;
  v_reason_code text;
  v_note text;
  v_has_delta boolean;
  v_has_counted boolean;
  v_delta_raw jsonb;
  v_counted_raw jsonb;
  v_req_delta integer;
  v_req_counted integer;
  v_min_raw jsonb;
  v_new_min integer;
  v_price_raw jsonb;
  v_new_price_minor bigint;
  v_canon_item jsonb;
  v_canonical_items jsonb := '[]'::jsonb;
  v_seen_keys text[] := ARRAY[]::text[];
  v_dedupe_key text;
  v_payload_hash text;
  v_product_ids uuid[] := ARRAY[]::uuid[];
  v_warehouse_ids uuid[] := ARRAY[]::uuid[];
  v_lock_id uuid;
  v_product public.products;
  v_warehouse public.warehouses;
  v_inv record;
  v_old_qty integer;
  v_qty_delta integer;
  v_new_qty integer;
  v_inv_id uuid;
  v_inv_version text;
  v_old_min integer;
  v_old_price_minor bigint;
  v_prod_version text;
  v_preview_items jsonb := '[]'::jsonb;
  v_ttl text;
  v_expires_at timestamptz;
  v_review_digest text;
  v_uuid_re constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
BEGIN
  actor := track_private.stock_review_actor(true);

  IF p_operation_id IS NULL OR p_items IS NULL OR pg_catalog.jsonb_typeof(p_items) <> 'array' THEN
    RAISE EXCEPTION 'INVENTORY_UPDATE_INVALID: Provide an operation ID and an array of updates';
  END IF;
  v_count := pg_catalog.jsonb_array_length(p_items);
  IF v_count < 1 OR v_count > 50 THEN
    RAISE EXCEPTION 'INVENTORY_UPDATE_INVALID: Provide between 1 and 50 inventory updates';
  END IF;

  IF p_conversation_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.ai_conversations
      WHERE id = p_conversation_id AND organization_id = actor.organization_id AND user_id = actor.id
    ) THEN
      RAISE EXCEPTION 'INVENTORY_UPDATE_INVALID: Invalid conversation reference';
    END IF;
  END IF;

  -- Validate and canonicalize every item deterministically before idempotency check
  FOR v_idx IN 0..(v_count - 1) LOOP
    v_elem := p_items->v_idx;
    IF pg_catalog.jsonb_typeof(v_elem) <> 'object' THEN
      RAISE EXCEPTION 'INVENTORY_UPDATE_INVALID: Each update item must be an object';
    END IF;

    v_kind := v_elem->>'kind';
    v_product_id_text := COALESCE(v_elem->>'product_id', v_elem->>'productId', '');
    IF v_product_id_text !~* v_uuid_re THEN
      RAISE EXCEPTION 'INVENTORY_UPDATE_INVALID: Valid product_id is required';
    END IF;
    v_product_id := v_product_id_text::uuid;

    IF v_kind = 'stock_adjustment' THEN
      v_warehouse_id_text := COALESCE(v_elem->>'warehouse_id', v_elem->>'warehouseId', '');
      IF v_warehouse_id_text !~* v_uuid_re THEN
        RAISE EXCEPTION 'INVENTORY_UPDATE_INVALID: Valid warehouse_id is required for stock adjustments';
      END IF;
      v_warehouse_id := v_warehouse_id_text::uuid;

      v_reason_code := COALESCE(v_elem->>'reason_code', v_elem->>'reasonCode', '');
      IF v_reason_code <> ALL(ARRAY['damage', 'expired', 'stock_count', 'shrinkage', 'return', 'other']) THEN
        RAISE EXCEPTION 'REASON_REQUIRED: Choose a valid adjustment reason code';
      END IF;
      v_note := pg_catalog.btrim(COALESCE(v_elem->>'note', ''));
      IF pg_catalog.length(v_note) NOT BETWEEN 3 AND 300 THEN
        RAISE EXCEPTION 'REASON_REQUIRED: Enter an adjustment note between 3 and 300 characters';
      END IF;

      v_delta_raw := CASE
        WHEN v_elem ? 'quantity_delta' AND pg_catalog.jsonb_typeof(v_elem->'quantity_delta') <> 'null'
          THEN v_elem->'quantity_delta'
        ELSE v_elem->'quantityDelta'
      END;
      v_counted_raw := CASE
        WHEN v_elem ? 'counted_quantity' AND pg_catalog.jsonb_typeof(v_elem->'counted_quantity') <> 'null'
          THEN v_elem->'counted_quantity'
        ELSE v_elem->'countedQuantity'
      END;
      v_has_delta := v_delta_raw IS NOT NULL AND pg_catalog.jsonb_typeof(v_delta_raw) <> 'null';
      v_has_counted := v_counted_raw IS NOT NULL AND pg_catalog.jsonb_typeof(v_counted_raw) <> 'null';

      IF v_has_delta = v_has_counted THEN
        RAISE EXCEPTION 'INVENTORY_UPDATE_INVALID: Provide either quantityDelta or countedQuantity';
      END IF;

      v_req_delta := NULL;
      v_req_counted := NULL;
      IF v_has_delta THEN
        IF pg_catalog.jsonb_typeof(v_delta_raw) <> 'number'
           OR (v_delta_raw::text) !~ '^-?[0-9]+$'
           OR (v_delta_raw::text)::bigint NOT BETWEEN -2147483647 AND 2147483647
           OR (v_delta_raw::text)::integer = 0 THEN
          RAISE EXCEPTION 'INVENTORY_UPDATE_INVALID: quantityDelta must be a non-zero integer';
        END IF;
        v_req_delta := (v_delta_raw::text)::integer;
        v_canon_item := pg_catalog.jsonb_build_object(
          'kind', 'stock_adjustment',
          'productId', v_product_id,
          'warehouseId', v_warehouse_id,
          'quantityDelta', v_req_delta,
          'reasonCode', v_reason_code,
          'note', v_note
        );
      ELSE
        IF pg_catalog.jsonb_typeof(v_counted_raw) <> 'number'
           OR (v_counted_raw::text) !~ '^[0-9]+$'
           OR (v_counted_raw::text)::bigint NOT BETWEEN 0 AND 2147483647 THEN
          RAISE EXCEPTION 'INVENTORY_UPDATE_INVALID: countedQuantity must be an integer >= 0';
        END IF;
        v_req_counted := (v_counted_raw::text)::integer;
        v_canon_item := pg_catalog.jsonb_build_object(
          'kind', 'stock_adjustment',
          'productId', v_product_id,
          'warehouseId', v_warehouse_id,
          'countedQuantity', v_req_counted,
          'reasonCode', v_reason_code,
          'note', v_note
        );
      END IF;

    ELSIF v_kind = 'reorder_level_update' THEN
      v_warehouse_id_text := COALESCE(v_elem->>'warehouse_id', v_elem->>'warehouseId', '');
      IF v_warehouse_id_text !~* v_uuid_re THEN
        RAISE EXCEPTION 'INVENTORY_UPDATE_INVALID: Valid warehouse_id is required for reorder level updates';
      END IF;
      v_warehouse_id := v_warehouse_id_text::uuid;

      v_min_raw := CASE
        WHEN v_elem ? 'new_min_stock_level' AND pg_catalog.jsonb_typeof(v_elem->'new_min_stock_level') <> 'null'
          THEN v_elem->'new_min_stock_level'
        ELSE v_elem->'newMinStockLevel'
      END;
      IF v_min_raw IS NULL OR pg_catalog.jsonb_typeof(v_min_raw) <> 'number'
         OR (v_min_raw::text) !~ '^[0-9]+$'
         OR (v_min_raw::text)::bigint NOT BETWEEN 0 AND 1000000 THEN
        RAISE EXCEPTION 'INVENTORY_UPDATE_INVALID: newMinStockLevel must be between 0 and 1000000';
      END IF;
      v_new_min := (v_min_raw::text)::integer;
      v_canon_item := pg_catalog.jsonb_build_object(
        'kind', 'reorder_level_update',
        'productId', v_product_id,
        'warehouseId', v_warehouse_id,
        'newMinStockLevel', v_new_min
      );

    ELSIF v_kind = 'selling_price_update' THEN
      v_warehouse_id := NULL;
      v_price_raw := CASE
        WHEN v_elem ? 'new_selling_price_minor' AND pg_catalog.jsonb_typeof(v_elem->'new_selling_price_minor') <> 'null'
          THEN v_elem->'new_selling_price_minor'
        ELSE v_elem->'newSellingPriceMinor'
      END;
      IF v_price_raw IS NULL OR pg_catalog.jsonb_typeof(v_price_raw) <> 'number'
         OR (v_price_raw::text) !~ '^[0-9]+$'
         OR (v_price_raw::text)::bigint NOT BETWEEN 1 AND 999999999999 THEN
        RAISE EXCEPTION 'INVENTORY_UPDATE_INVALID: newSellingPriceMinor must be a positive integer';
      END IF;
      v_new_price_minor := (v_price_raw::text)::bigint;
      v_canon_item := pg_catalog.jsonb_build_object(
        'kind', 'selling_price_update',
        'productId', v_product_id,
        'newSellingPriceMinor', v_new_price_minor
      );

    ELSE
      RAISE EXCEPTION 'INVENTORY_UPDATE_INVALID: Unknown inventory update kind';
    END IF;

    v_dedupe_key := v_kind || ':' || v_product_id::text || ':' || COALESCE(v_warehouse_id, '00000000-0000-0000-0000-000000000000'::uuid)::text;
    IF v_dedupe_key = ANY(v_seen_keys) THEN
      RAISE EXCEPTION 'INVENTORY_UPDATE_INVALID: Duplicate update for the same product and warehouse';
    END IF;
    v_seen_keys := array_append(v_seen_keys, v_dedupe_key);
    v_canonical_items := v_canonical_items || pg_catalog.jsonb_build_array(v_canon_item);

    IF NOT (v_product_id = ANY(v_product_ids)) THEN
      v_product_ids := array_append(v_product_ids, v_product_id);
    END IF;
    IF v_warehouse_id IS NOT NULL AND NOT (v_warehouse_id = ANY(v_warehouse_ids)) THEN
      v_warehouse_ids := array_append(v_warehouse_ids, v_warehouse_id);
    END IF;
  END LOOP;

  v_payload_hash := pg_catalog.encode(
    pg_catalog.sha256(pg_catalog.convert_to(v_canonical_items::text, 'UTF8')),
    'hex'
  );

  -- Idempotency / conflict check on p_operation_id
  SELECT * INTO op FROM public.ai_inventory_operations WHERE id = p_operation_id FOR UPDATE;
  IF FOUND THEN
    IF op.organization_id <> actor.organization_id OR op.owner_id <> actor.id THEN
      RAISE EXCEPTION 'INVENTORY_UPDATE_NOT_FOUND: Inventory operation not found';
    END IF;
    IF op.payload_hash IS DISTINCT FROM v_payload_hash THEN
      RAISE EXCEPTION 'PAYLOAD_CHANGED: This operation ID was already used with different update details';
    END IF;
    RETURN track_private.serialize_ai_inventory_op(
      op,
      CASE WHEN op.status = 'previewed' AND op.expires_at <= pg_catalog.clock_timestamp()
        THEN 'expired' ELSE op.status END
    );
  END IF;

  -- Lock referenced products in deterministic UUID order
  FOR v_lock_id IN SELECT unnest(v_product_ids) AS id ORDER BY 1 LOOP
    SELECT * INTO v_product
    FROM public.products
    WHERE id = v_lock_id
      AND organization_id = actor.organization_id
      AND status = 'active'
      AND COALESCE(medical_stock_managed, false) = false
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'INVENTORY_UPDATE_INVALID: Product not found or not eligible for assistant updates';
    END IF;
  END LOOP;

  -- Lock referenced warehouses in deterministic UUID order
  IF array_length(v_warehouse_ids, 1) IS NOT NULL THEN
    FOR v_lock_id IN SELECT unnest(v_warehouse_ids) AS id ORDER BY 1 LOOP
      SELECT * INTO v_warehouse
      FROM public.warehouses
      WHERE id = v_lock_id AND organization_id = actor.organization_id
      FOR SHARE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'INVENTORY_UPDATE_INVALID: Warehouse not found in this business';
      END IF;
    END LOOP;
  END IF;

  -- Lock existing inventory rows for referenced (product_id, warehouse_id) in deterministic order
  FOR v_inv IN
    SELECT id FROM public.inventory
    WHERE organization_id = actor.organization_id
      AND product_id = ANY(v_product_ids)
      AND (array_length(v_warehouse_ids, 1) IS NULL OR warehouse_id = ANY(v_warehouse_ids))
    ORDER BY product_id, warehouse_id, id
    FOR UPDATE
  LOOP
    NULL;
  END LOOP;

  -- Resolve preview items in canonical item order
  FOR v_idx IN 0..(v_count - 1) LOOP
    v_canon_item := v_canonical_items->v_idx;
    v_kind := v_canon_item->>'kind';
    v_product_id := (v_canon_item->>'productId')::uuid;

    SELECT * INTO v_product
    FROM public.products
    WHERE id = v_product_id AND organization_id = actor.organization_id;

    SELECT p.xmin::text INTO v_prod_version
    FROM public.products p
    WHERE p.id = v_product_id AND p.organization_id = actor.organization_id;

    IF v_kind = 'stock_adjustment' THEN
      v_warehouse_id := (v_canon_item->>'warehouseId')::uuid;
      SELECT * INTO STRICT v_warehouse FROM public.warehouses WHERE id = v_warehouse_id AND organization_id = actor.organization_id;

      SELECT i.id, i.quantity, i.xmin::text AS row_version INTO v_inv
      FROM public.inventory i
      WHERE i.organization_id = actor.organization_id AND i.product_id = v_product_id AND i.warehouse_id = v_warehouse_id;

      IF FOUND THEN
        v_inv_id := v_inv.id;
        v_inv_version := v_inv.row_version;
        v_old_qty := v_inv.quantity;
      ELSE
        v_inv_id := NULL;
        v_inv_version := 'absent';
        v_old_qty := 0;
      END IF;

      IF v_canon_item ? 'quantityDelta' THEN
        v_qty_delta := (v_canon_item->>'quantityDelta')::integer;
      ELSE
        v_qty_delta := (v_canon_item->>'countedQuantity')::integer - v_old_qty;
      END IF;

      IF v_qty_delta = 0 THEN
        RAISE EXCEPTION 'INVENTORY_UPDATE_UNCHANGED: New stock quantity equals current quantity';
      END IF;
      IF v_old_qty::bigint + v_qty_delta::bigint < 0 THEN
        RAISE EXCEPTION 'NEGATIVE_STOCK_NOT_ALLOWED: Stock cannot be reduced below zero';
      END IF;
      IF v_old_qty::bigint + v_qty_delta::bigint > 2147483647 THEN
        RAISE EXCEPTION 'INVENTORY_UPDATE_INVALID: Stock quantity exceeds supported range';
      END IF;
      v_new_qty := v_old_qty + v_qty_delta;

      v_preview_items := v_preview_items || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
        'kind', 'stock_adjustment',
        'productId', v_product.id,
        'productName', v_product.name,
        'sku', v_product.sku,
        'stockUnit', v_product.stock_unit,
        'warehouseId', v_warehouse.id,
        'warehouseName', v_warehouse.name,
        'inventoryId', v_inv_id,
        'inventoryVersion', v_inv_version,
        'oldQuantity', v_old_qty,
        'quantityDelta', v_qty_delta,
        'newQuantity', v_new_qty,
        'reasonCode', v_canon_item->>'reasonCode',
        'note', v_canon_item->>'note'
      ));

    ELSIF v_kind = 'reorder_level_update' THEN
      v_warehouse_id := (v_canon_item->>'warehouseId')::uuid;
      SELECT * INTO STRICT v_warehouse FROM public.warehouses WHERE id = v_warehouse_id AND organization_id = actor.organization_id;

      SELECT i.id, i.min_stock_level, i.xmin::text AS row_version INTO v_inv
      FROM public.inventory i
      WHERE i.organization_id = actor.organization_id AND i.product_id = v_product_id AND i.warehouse_id = v_warehouse_id;

      IF FOUND THEN
        v_inv_id := v_inv.id;
        v_inv_version := v_inv.row_version;
        v_old_min := v_inv.min_stock_level;
      ELSE
        v_inv_id := NULL;
        v_inv_version := 'absent';
        v_old_min := NULL;
      END IF;

      v_new_min := (v_canon_item->>'newMinStockLevel')::integer;
      IF v_old_min IS NOT DISTINCT FROM v_new_min THEN
        RAISE EXCEPTION 'INVENTORY_UPDATE_UNCHANGED: Reorder level is already set to this value';
      END IF;

      v_preview_items := v_preview_items || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
        'kind', 'reorder_level_update',
        'productId', v_product.id,
        'productName', v_product.name,
        'sku', v_product.sku,
        'stockUnit', v_product.stock_unit,
        'warehouseId', v_warehouse.id,
        'warehouseName', v_warehouse.name,
        'inventoryId', v_inv_id,
        'inventoryVersion', v_inv_version,
        'oldMinStockLevel', v_old_min,
        'newMinStockLevel', v_new_min
      ));

    ELSIF v_kind = 'selling_price_update' THEN
      v_old_price_minor := pg_catalog.round(v_product.selling_price * 100)::bigint;
      v_new_price_minor := (v_canon_item->>'newSellingPriceMinor')::bigint;
      IF v_old_price_minor = v_new_price_minor THEN
        RAISE EXCEPTION 'INVENTORY_UPDATE_UNCHANGED: Selling price is already set to this value';
      END IF;

      v_preview_items := v_preview_items || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
        'kind', 'selling_price_update',
        'productId', v_product.id,
        'productName', v_product.name,
        'sku', v_product.sku,
        'stockUnit', v_product.stock_unit,
        'productVersion', v_prod_version,
        'oldSellingPriceMinor', v_old_price_minor,
        'newSellingPriceMinor', v_new_price_minor
      ));
    END IF;
  END LOOP;

  SELECT CASE WHEN settings ? 'ai_stock_review_ttl_seconds'
    THEN settings->>'ai_stock_review_ttl_seconds' ELSE '600' END
  INTO v_ttl FROM public.organizations WHERE id = actor.organization_id;

  IF v_ttl IS NULL OR v_ttl !~ '^[0-9]{1,4}$' OR v_ttl::integer NOT BETWEEN 60 AND 3600 THEN
    v_ttl := '600';
  END IF;

  v_expires_at := pg_catalog.clock_timestamp() + pg_catalog.make_interval(secs => v_ttl::integer);
  v_review_digest := pg_catalog.encode(
    pg_catalog.sha256(
      pg_catalog.convert_to(
        pg_catalog.jsonb_build_object(
          'v', 1,
          'operation_id', p_operation_id,
          'org', actor.organization_id,
          'owner', actor.id,
          'expires_at', v_expires_at,
          'preview_items', v_preview_items
        )::text,
        'UTF8'
      )
    ),
    'hex'
  );

  INSERT INTO public.ai_inventory_operations (
    id, organization_id, owner_id, conversation_id, payload_hash,
    requested_items, preview_items, review_digest, status, expires_at
  ) VALUES (
    p_operation_id, actor.organization_id, actor.id, p_conversation_id, v_payload_hash,
    v_canonical_items, v_preview_items, v_review_digest, 'previewed', v_expires_at
  )
  RETURNING * INTO op;

  RETURN track_private.serialize_ai_inventory_op(op);
END $$;

REVOKE ALL ON FUNCTION public.preview_ai_inventory_update(uuid, jsonb, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.preview_ai_inventory_update(uuid, jsonb, uuid) TO authenticated;

-- ── 9. approve_ai_inventory_update ───────────────────────────────────────────
CREATE FUNCTION public.approve_ai_inventory_update(
  p_operation_id uuid,
  p_review_digest text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  actor public.users;
  op public.ai_inventory_operations;
BEGIN
  actor := track_private.stock_review_actor(true);

  IF p_operation_id IS NULL OR p_review_digest IS NULL OR p_review_digest !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVENTORY_UPDATE_INVALID: Provide a valid operation ID and review digest';
  END IF;

  SELECT * INTO op FROM public.ai_inventory_operations WHERE id = p_operation_id FOR UPDATE;
  IF NOT FOUND OR op.organization_id <> actor.organization_id OR op.owner_id <> actor.id THEN
    RAISE EXCEPTION 'INVENTORY_UPDATE_NOT_FOUND: Inventory operation not found';
  END IF;

  IF op.review_digest IS DISTINCT FROM p_review_digest THEN
    RAISE EXCEPTION 'PAYLOAD_CHANGED: Review digest does not match this operation';
  END IF;

  IF op.status IN ('approved', 'executed', 'conflict') THEN
    RETURN track_private.serialize_ai_inventory_op(op);
  END IF;

  IF op.status = 'expired' OR op.expires_at <= pg_catalog.clock_timestamp() THEN
    IF op.status <> 'expired' THEN
      UPDATE public.ai_inventory_operations
      SET status = 'expired'
      WHERE id = op.id
      RETURNING * INTO op;
    END IF;
    RETURN track_private.serialize_ai_inventory_op(op);
  END IF;

  UPDATE public.ai_inventory_operations
  SET status = 'approved', approved_at = pg_catalog.clock_timestamp()
  WHERE id = op.id
  RETURNING * INTO op;

  RETURN track_private.serialize_ai_inventory_op(op);
END $$;

REVOKE ALL ON FUNCTION public.approve_ai_inventory_update(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.approve_ai_inventory_update(uuid, text) TO authenticated;

-- ── 10. execute_ai_inventory_update ──────────────────────────────────────────
CREATE FUNCTION public.execute_ai_inventory_update(
  p_operation_id uuid,
  p_review_digest text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  actor public.users;
  op public.ai_inventory_operations;
  v_eligibility jsonb;
  v_product_ids uuid[] := ARRAY[]::uuid[];
  v_warehouse_ids uuid[] := ARRAY[]::uuid[];
  v_item jsonb;
  v_idx integer;
  v_count integer;
  v_kind text;
  v_product_id uuid;
  v_warehouse_id uuid;
  v_lock_id uuid;
  v_product public.products;
  v_prod_version text;
  v_inv record;
  v_inv_version text;
  v_conflicts jsonb := '[]'::jsonb;
  v_applied jsonb := '[]'::jsonb;
  v_new_qty integer;
  v_qty_delta integer;
  v_old_qty integer;
  v_new_min integer;
  v_old_min integer;
  v_old_price_minor bigint;
  v_new_price_minor bigint;
  v_reason text;
BEGIN
  actor := track_private.stock_review_actor(false);

  IF p_operation_id IS NULL OR p_review_digest IS NULL OR p_review_digest !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVENTORY_UPDATE_INVALID: Provide a valid operation ID and review digest';
  END IF;

  SELECT * INTO op FROM public.ai_inventory_operations WHERE id = p_operation_id FOR UPDATE;
  IF NOT FOUND OR op.organization_id <> actor.organization_id OR op.owner_id <> actor.id THEN
    RAISE EXCEPTION 'INVENTORY_UPDATE_NOT_FOUND: Inventory operation not found';
  END IF;

  IF op.review_digest IS DISTINCT FROM p_review_digest THEN
    RAISE EXCEPTION 'PAYLOAD_CHANGED: Review digest does not match this operation';
  END IF;

  -- Idempotent replay for already executed operations
  IF op.status = 'executed' THEN
    RETURN track_private.serialize_ai_inventory_op(op);
  END IF;

  IF op.status = 'previewed' THEN
    RAISE EXCEPTION 'APPROVAL_REQUIRED: Approve the reviewed changes before applying';
  END IF;

  IF op.status = 'conflict' THEN
    RETURN track_private.serialize_ai_inventory_op(op);
  END IF;

  IF op.status = 'expired' OR op.expires_at <= pg_catalog.clock_timestamp() THEN
    IF op.status <> 'expired' THEN
      UPDATE public.ai_inventory_operations
      SET status = 'expired'
      WHERE id = op.id
      RETURNING * INTO op;
    END IF;
    RETURN track_private.serialize_ai_inventory_op(op);
  END IF;

  -- Entitlement re-verification without re-acquiring organizations FOR UPDATE
  IF track_private.assert_ai_access() IS DISTINCT FROM actor.organization_id THEN
    RAISE EXCEPTION 'STOCK_REVIEW_FORBIDDEN: AI is not available for this business';
  END IF;
  v_eligibility := public.verify_business_subscription();
  IF v_eligibility->>'valid_until' IS NULL
     OR (v_eligibility->>'valid_until')::timestamptz <= pg_catalog.clock_timestamp() THEN
    RAISE EXCEPTION 'STOCK_REVIEW_FORBIDDEN: AI access expired before this operation';
  END IF;

  v_count := pg_catalog.jsonb_array_length(op.preview_items);
  FOR v_idx IN 0..(v_count - 1) LOOP
    v_item := op.preview_items->v_idx;
    v_product_id := (v_item->>'productId')::uuid;
    IF NOT (v_product_id = ANY(v_product_ids)) THEN
      v_product_ids := array_append(v_product_ids, v_product_id);
    END IF;
    IF v_item ? 'warehouseId' AND NULLIF(v_item->>'warehouseId', '') IS NOT NULL THEN
      v_warehouse_id := (v_item->>'warehouseId')::uuid;
      IF NOT (v_warehouse_id = ANY(v_warehouse_ids)) THEN
        v_warehouse_ids := array_append(v_warehouse_ids, v_warehouse_id);
      END IF;
    END IF;
  END LOOP;

  -- Lock referenced products in deterministic UUID order
  FOR v_lock_id IN SELECT unnest(v_product_ids) AS id ORDER BY 1 LOOP
    PERFORM 1 FROM public.products
    WHERE id = v_lock_id AND organization_id = actor.organization_id
    FOR UPDATE;
  END LOOP;

  -- Lock referenced inventory rows in deterministic order
  FOR v_inv IN
    SELECT id FROM public.inventory
    WHERE organization_id = actor.organization_id
      AND product_id = ANY(v_product_ids)
      AND (array_length(v_warehouse_ids, 1) IS NULL OR warehouse_id = ANY(v_warehouse_ids))
    ORDER BY product_id, warehouse_id, id
    FOR UPDATE
  LOOP
    NULL;
  END LOOP;

  -- Revalidate every item against live state
  FOR v_idx IN 0..(v_count - 1) LOOP
    v_item := op.preview_items->v_idx;
    v_kind := v_item->>'kind';
    v_product_id := (v_item->>'productId')::uuid;

    SELECT * INTO v_product FROM public.products
    WHERE id = v_product_id AND organization_id = actor.organization_id;

    SELECT p.xmin::text INTO v_prod_version FROM public.products p
    WHERE p.id = v_product_id AND p.organization_id = actor.organization_id;

    IF v_product.id IS NULL OR v_product.status IS DISTINCT FROM 'active' OR COALESCE(v_product.medical_stock_managed, false) THEN
      v_conflicts := v_conflicts || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
        'kind', v_kind,
        'productId', v_product_id,
        'productName', v_item->>'productName',
        'warehouseId', v_item->>'warehouseId',
        'reason', 'Product is no longer active or eligible'
      ));
      CONTINUE;
    END IF;

    IF v_kind = 'selling_price_update' THEN
      v_old_price_minor := pg_catalog.round(v_product.selling_price * 100)::bigint;
      IF v_prod_version IS DISTINCT FROM (v_item->>'productVersion')
         OR v_old_price_minor IS DISTINCT FROM (v_item->>'oldSellingPriceMinor')::bigint THEN
        v_conflicts := v_conflicts || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
          'kind', v_kind,
          'productId', v_product_id,
          'productName', v_item->>'productName',
          'reason', 'Selling price changed since preview',
          'expected', (v_item->>'oldSellingPriceMinor')::bigint,
          'current', v_old_price_minor
        ));
      END IF;

    ELSIF v_kind = 'stock_adjustment' THEN
      v_warehouse_id := (v_item->>'warehouseId')::uuid;
      SELECT i.id, i.quantity, i.xmin::text AS row_version INTO v_inv
      FROM public.inventory i
      WHERE i.organization_id = actor.organization_id
        AND i.product_id = v_product_id
        AND i.warehouse_id = v_warehouse_id;

      IF FOUND THEN
        v_inv_version := v_inv.row_version;
        v_old_qty := v_inv.quantity;
      ELSE
        v_inv_version := 'absent';
        v_old_qty := 0;
      END IF;

      v_qty_delta := (v_item->>'quantityDelta')::integer;
      IF v_inv_version IS DISTINCT FROM (v_item->>'inventoryVersion')
         OR v_old_qty IS DISTINCT FROM (v_item->>'oldQuantity')::integer
         OR (v_old_qty::bigint + v_qty_delta::bigint) < 0 THEN
        v_conflicts := v_conflicts || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
          'kind', v_kind,
          'productId', v_product_id,
          'productName', v_item->>'productName',
          'warehouseId', v_warehouse_id,
          'reason', CASE WHEN (v_old_qty::bigint + v_qty_delta::bigint) < 0
            THEN 'Stock would drop below zero' ELSE 'Stock quantity changed since preview' END,
          'expected', (v_item->>'oldQuantity')::integer,
          'current', v_old_qty
        ));
      END IF;

    ELSIF v_kind = 'reorder_level_update' THEN
      v_warehouse_id := (v_item->>'warehouseId')::uuid;
      SELECT i.id, i.min_stock_level, i.xmin::text AS row_version INTO v_inv
      FROM public.inventory i
      WHERE i.organization_id = actor.organization_id
        AND i.product_id = v_product_id
        AND i.warehouse_id = v_warehouse_id;

      IF FOUND THEN
        v_inv_version := v_inv.row_version;
        v_old_min := v_inv.min_stock_level;
      ELSE
        v_inv_version := 'absent';
        v_old_min := NULL;
      END IF;

      IF v_inv_version IS DISTINCT FROM (v_item->>'inventoryVersion')
         OR v_old_min IS DISTINCT FROM NULLIF(v_item->>'oldMinStockLevel', '')::integer THEN
        v_conflicts := v_conflicts || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
          'kind', v_kind,
          'productId', v_product_id,
          'productName', v_item->>'productName',
          'warehouseId', v_warehouse_id,
          'reason', 'Reorder level changed since preview',
          'expected', NULLIF(v_item->>'oldMinStockLevel', '')::integer,
          'current', v_old_min
        ));
      END IF;
    END IF;
  END LOOP;

  IF pg_catalog.jsonb_array_length(v_conflicts) > 0 THEN
    UPDATE public.ai_inventory_operations
    SET status = 'conflict',
        result = pg_catalog.jsonb_build_object('conflicts', v_conflicts)
    WHERE id = op.id
    RETURNING * INTO op;
    RETURN track_private.serialize_ai_inventory_op(op);
  END IF;

  -- Atomic execution of all approved items
  FOR v_idx IN 0..(v_count - 1) LOOP
    v_item := op.preview_items->v_idx;
    v_kind := v_item->>'kind';
    v_product_id := (v_item->>'productId')::uuid;

    IF v_kind = 'stock_adjustment' THEN
      v_warehouse_id := (v_item->>'warehouseId')::uuid;
      v_old_qty := (v_item->>'oldQuantity')::integer;
      v_qty_delta := (v_item->>'quantityDelta')::integer;
      v_new_qty := (v_item->>'newQuantity')::integer;
      v_reason := pg_catalog.format('AI %s: %s', v_item->>'reasonCode', v_item->>'note');

      PERFORM pg_catalog.set_config('track.reason', v_reason, true);
      IF (v_item->>'inventoryVersion') = 'absent' THEN
        INSERT INTO public.inventory (
          organization_id, product_id, warehouse_id, quantity, min_stock_level, updated_at
        ) VALUES (
          actor.organization_id, v_product_id, v_warehouse_id, v_new_qty, 5, pg_catalog.clock_timestamp()
        );
      ELSE
        UPDATE public.inventory
        SET quantity = v_new_qty, updated_at = pg_catalog.clock_timestamp()
        WHERE id = (v_item->>'inventoryId')::uuid
          AND organization_id = actor.organization_id;
      END IF;
      PERFORM pg_catalog.set_config('track.reason', '', true);

      INSERT INTO public.audit_logs (
        organization_id, user_id, action, resource_type, resource_id,
        old_values, new_values, reason, correlation_id
      ) VALUES (
        actor.organization_id, actor.id, 'AI_STOCK_ADJUSTED', 'inventory', v_product_id,
        pg_catalog.jsonb_build_object(
          'warehouse_id', v_warehouse_id,
          'quantity', v_old_qty
        ),
        pg_catalog.jsonb_build_object(
          'operation_id', op.id,
          'review_digest', op.review_digest,
          'warehouse_id', v_warehouse_id,
          'quantity', v_new_qty,
          'quantity_delta', v_qty_delta,
          'reason_code', v_item->>'reasonCode'
        ),
        v_reason, op.id
      );

      v_applied := v_applied || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
        'kind', v_kind,
        'productId', v_product_id,
        'warehouseId', v_warehouse_id
      ));

    ELSIF v_kind = 'reorder_level_update' THEN
      v_warehouse_id := (v_item->>'warehouseId')::uuid;
      v_old_min := NULLIF(v_item->>'oldMinStockLevel', '')::integer;
      v_new_min := (v_item->>'newMinStockLevel')::integer;

      IF (v_item->>'inventoryVersion') = 'absent' THEN
        INSERT INTO public.inventory (
          organization_id, product_id, warehouse_id, quantity, min_stock_level, updated_at
        ) VALUES (
          actor.organization_id, v_product_id, v_warehouse_id, 0, v_new_min, pg_catalog.clock_timestamp()
        );
      ELSE
        UPDATE public.inventory
        SET min_stock_level = v_new_min, updated_at = pg_catalog.clock_timestamp()
        WHERE id = (v_item->>'inventoryId')::uuid
          AND organization_id = actor.organization_id;
      END IF;

      INSERT INTO public.audit_logs (
        organization_id, user_id, action, resource_type, resource_id,
        old_values, new_values, reason, correlation_id
      ) VALUES (
        actor.organization_id, actor.id, 'AI_REORDER_LEVEL_UPDATED', 'inventory', v_product_id,
        pg_catalog.jsonb_build_object(
          'warehouse_id', v_warehouse_id,
          'min_stock_level', v_old_min
        ),
        pg_catalog.jsonb_build_object(
          'operation_id', op.id,
          'review_digest', op.review_digest,
          'warehouse_id', v_warehouse_id,
          'min_stock_level', v_new_min
        ),
        'AI reorder level update', op.id
      );

      v_applied := v_applied || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
        'kind', v_kind,
        'productId', v_product_id,
        'warehouseId', v_warehouse_id
      ));

    ELSIF v_kind = 'selling_price_update' THEN
      v_old_price_minor := (v_item->>'oldSellingPriceMinor')::bigint;
      v_new_price_minor := (v_item->>'newSellingPriceMinor')::bigint;

      UPDATE public.products
      SET selling_price = (v_new_price_minor::numeric / 100),
          updated_at = pg_catalog.clock_timestamp()
      WHERE id = v_product_id AND organization_id = actor.organization_id;

      INSERT INTO public.audit_logs (
        organization_id, user_id, action, resource_type, resource_id,
        old_values, new_values, reason, correlation_id
      ) VALUES (
        actor.organization_id, actor.id, 'AI_SELLING_PRICE_UPDATED', 'product', v_product_id,
        pg_catalog.jsonb_build_object('selling_price_minor', v_old_price_minor),
        pg_catalog.jsonb_build_object(
          'operation_id', op.id,
          'review_digest', op.review_digest,
          'selling_price_minor', v_new_price_minor
        ),
        'AI selling price update', op.id
      );

      v_applied := v_applied || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
        'kind', v_kind,
        'productId', v_product_id
      ));
    END IF;
  END LOOP;

  UPDATE public.ai_inventory_operations
  SET status = 'executed',
      executed_at = pg_catalog.clock_timestamp(),
      result = pg_catalog.jsonb_build_object(
        'appliedCount', pg_catalog.jsonb_array_length(v_applied),
        'applied', v_applied
      )
  WHERE id = op.id
  RETURNING * INTO op;

  RETURN track_private.serialize_ai_inventory_op(op);
END $$;

REVOKE ALL ON FUNCTION public.execute_ai_inventory_update(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.execute_ai_inventory_update(uuid, text) TO authenticated;

-- ── 11. get_ai_inventory_operation ───────────────────────────────────────────
CREATE FUNCTION public.get_ai_inventory_operation(
  p_operation_id uuid
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  actor public.users;
  op public.ai_inventory_operations;
BEGIN
  actor := track_private.stock_review_actor(false);

  IF p_operation_id IS NULL THEN
    RAISE EXCEPTION 'INVENTORY_UPDATE_INVALID: Operation ID is required';
  END IF;

  SELECT * INTO op
  FROM public.ai_inventory_operations
  WHERE id = p_operation_id
    AND organization_id = actor.organization_id
    AND owner_id = actor.id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'INVENTORY_UPDATE_NOT_FOUND: Inventory operation not found';
  END IF;

  RETURN track_private.serialize_ai_inventory_op(
    op,
    CASE WHEN op.status = 'previewed' AND op.expires_at <= pg_catalog.clock_timestamp()
      THEN 'expired' ELSE op.status END
  );
END $$;

REVOKE ALL ON FUNCTION public.get_ai_inventory_operation(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_ai_inventory_operation(uuid) TO authenticated;

-- ── 12. record_ai_agent_run ──────────────────────────────────────────────────
CREATE FUNCTION public.record_ai_agent_run(
  p_conversation_id uuid DEFAULT NULL,
  p_provider text DEFAULT 'mock',
  p_model text DEFAULT 'mock',
  p_intent text DEFAULT 'chat',
  p_step_count integer DEFAULT 0,
  p_tools_called text[] DEFAULT '{}'::text[],
  p_input_tokens integer DEFAULT 0,
  p_output_tokens integer DEFAULT 0,
  p_thought_tokens integer DEFAULT 0,
  p_estimated_cost_usd numeric DEFAULT 0,
  p_latency_ms integer DEFAULT 0,
  p_outcome text DEFAULT 'completed',
  p_error_code text DEFAULT NULL
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  actor public.users;
  v_run_id uuid;
  v_model text := pg_catalog.btrim(COALESCE(p_model, ''));
  v_intent text := pg_catalog.btrim(COALESCE(p_intent, ''));
BEGIN
  SELECT * INTO actor
  FROM public.users
  WHERE id = (SELECT auth.uid())
    AND role = 'business_owner'
    AND status = 'active'
    AND organization_id IS NOT NULL
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'AI_RUN_FORBIDDEN: An active business owner is required';
  END IF;

  IF p_conversation_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.ai_conversations
      WHERE id = p_conversation_id AND organization_id = actor.organization_id AND user_id = actor.id
    ) THEN
      RAISE EXCEPTION 'AI_RUN_INVALID: Invalid conversation reference';
    END IF;
  END IF;

  IF p_provider IS NULL OR p_provider NOT IN ('gemini', 'mock') THEN
    RAISE EXCEPTION 'AI_RUN_INVALID: Invalid provider';
  END IF;
  IF pg_catalog.length(v_model) NOT BETWEEN 1 AND 80 OR pg_catalog.length(v_intent) NOT BETWEEN 1 AND 80 THEN
    RAISE EXCEPTION 'AI_RUN_INVALID: Invalid model or intent';
  END IF;
  IF p_step_count IS NULL OR p_step_count NOT BETWEEN 0 AND 12 THEN
    RAISE EXCEPTION 'AI_RUN_INVALID: Invalid step count';
  END IF;
  IF COALESCE(p_input_tokens, -1) < 0
     OR COALESCE(p_output_tokens, -1) < 0
     OR COALESCE(p_thought_tokens, -1) < 0
     OR COALESCE(p_estimated_cost_usd, -1) < 0
     OR COALESCE(p_latency_ms, -1) < 0 THEN
    RAISE EXCEPTION 'AI_RUN_INVALID: Telemetry metrics must be non-negative';
  END IF;
  IF p_outcome IS NULL OR p_outcome NOT IN ('completed', 'clarify', 'rate_limited', 'timeout', 'failed', 'aborted') THEN
    RAISE EXCEPTION 'AI_RUN_INVALID: Invalid run outcome';
  END IF;

  INSERT INTO public.ai_agent_runs (
    organization_id, user_id, conversation_id, provider, model, intent,
    step_count, tools_called, input_tokens, output_tokens, thought_tokens,
    estimated_cost_usd, latency_ms, outcome, error_code
  ) VALUES (
    actor.organization_id, actor.id, p_conversation_id, p_provider, v_model, v_intent,
    p_step_count, COALESCE(p_tools_called, '{}'::text[]), p_input_tokens, p_output_tokens,
    p_thought_tokens, p_estimated_cost_usd, p_latency_ms, p_outcome,
    NULLIF(pg_catalog.left(pg_catalog.btrim(COALESCE(p_error_code, '')), 80), '')
  )
  RETURNING id INTO v_run_id;

  RETURN v_run_id;
END $$;

REVOKE ALL ON FUNCTION public.record_ai_agent_run(uuid, text, text, text, integer, text[], integer, integer, integer, numeric, integer, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_ai_agent_run(uuid, text, text, text, integer, text[], integer, integer, integer, numeric, integer, text, text) TO authenticated;

-- ── 13. purge_expired_ai_conversations ─────────────────────────────────────
CREATE FUNCTION track_private.purge_expired_ai_conversations(
  p_days integer DEFAULT 90
) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_cutoff timestamptz;
  v_deleted integer := 0;
BEGIN
  IF p_days IS NULL OR p_days NOT BETWEEN 1 AND 3650 THEN
    RAISE EXCEPTION 'INVALID_RETENTION_DAYS: Retention days must be between 1 and 3650';
  END IF;
  v_cutoff := pg_catalog.clock_timestamp() - pg_catalog.make_interval(days => p_days);

  DELETE FROM public.ai_conversations
  WHERE COALESCE(archived_at, last_message_at) <= v_cutoff;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;

  RETURN v_deleted;
END $$;

CREATE FUNCTION public.purge_expired_ai_conversations(
  p_days integer DEFAULT 90
) RETURNS integer
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  SELECT track_private.purge_expired_ai_conversations(p_days)
$$;

REVOKE ALL ON FUNCTION track_private.purge_expired_ai_conversations(integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.purge_expired_ai_conversations(integer) FROM PUBLIC, anon, authenticated;
DO $grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT USAGE ON SCHEMA track_private TO service_role;
    GRANT EXECUTE ON FUNCTION track_private.purge_expired_ai_conversations(integer) TO service_role;
    GRANT EXECUTE ON FUNCTION public.purge_expired_ai_conversations(integer) TO service_role;
  END IF;
END $grants$;

COMMIT;
