-- Wave 1.5 AI Co-Pilot scalability, Lagos analytics, pg_trgm search, and Business/Lifetime entitlement parity.
BEGIN;

CREATE EXTENSION IF NOT EXISTS pg_trgm;

DO $idx$
DECLARE
  v_trgm_schema text;
BEGIN
  SELECT n.nspname INTO v_trgm_schema
  FROM pg_extension e
  JOIN pg_namespace n ON n.oid = e.extnamespace
  WHERE e.extname = 'pg_trgm';

  IF v_trgm_schema IS NULL THEN
    RAISE EXCEPTION 'pg_trgm extension is required';
  END IF;

  IF to_regclass('public.products') IS NOT NULL THEN
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS products_name_trgm_idx ON public.products USING gin (lower(name) %I.gin_trgm_ops)',
      v_trgm_schema
    );
  END IF;
END $idx$;

-- ── 1. Updated track_private.assert_ai_access() ──────────────────────────────
-- Allows active trials, paid Growth/Business/Enterprise (b3/b4/b5), live Business
-- (c3d4e5f6-...), Custom agreement (b6000000-...), active lifetime purchases
-- with ai_monthly_cap > 0, and the approved Thrive-Well pioneer exception,
-- while keeping Starter/Small/Mini/Micro excluded.
CREATE OR REPLACE FUNCTION track_private.assert_ai_access() RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v jsonb;
  org uuid;
  v_has_lifetime boolean := false;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.users
    WHERE id = auth.uid() AND role = 'business_owner' AND status = 'active'
  ) THEN
    RAISE EXCEPTION 'Business owner required';
  END IF;

  v := public.verify_business_subscription();
  org := (v->>'organization_id')::uuid;

  IF pg_catalog.to_regclass('public.lifetime_purchases') IS NOT NULL
     AND pg_catalog.to_regclass('public.lifetime_offer_tiers') IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1
      FROM public.lifetime_purchases lp
      JOIN public.lifetime_offer_tiers lot
        ON lot.product_limit = lp.tier_product_limit
      WHERE lp.organization_id = org
        AND lp.status = 'active'
        AND COALESCE(lot.ai_monthly_cap, 0) > 0
    ) INTO v_has_lifetime;
  END IF;

  IF NOT COALESCE((v->>'active')::boolean, false) OR NOT (
    COALESCE((v->>'trial_ends_at')::timestamptz > pg_catalog.statement_timestamp(), false) OR
    COALESCE(v->>'plan_id' IN (
      'b3000000-0000-0000-0000-000000000003',
      'b4000000-0000-0000-0000-000000000004',
      'b5000000-0000-0000-0000-000000000005',
      'c3d4e5f6-a7b8-9012-cdef-123456789012',
      'b6000000-0000-0000-0000-000000000006'
    ), false) OR
    org = '461a56a3-86f0-4385-bc17-c2d0e3694ffa'::uuid OR
    v_has_lifetime
  ) THEN
    RAISE EXCEPTION 'AI requires the introductory period or Growth and above';
  END IF;

  RETURN org;
END $$;

REVOKE ALL ON FUNCTION track_private.assert_ai_access() FROM PUBLIC, anon, authenticated;

-- ── 2. Indexed pg_trgm + SKU/barcode catalog search RPC ──────────────────────
CREATE OR REPLACE FUNCTION public.search_ai_catalog(
  p_query text,
  p_limit integer DEFAULT 15
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, extensions AS $$
DECLARE
  v_org uuid;
  v_q_lower text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_query, '')));
  v_like text;
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 15), 1), 50);
  v_products jsonb := '[]'::jsonb;
BEGIN
  v_org := track_private.assert_ai_access();

  IF v_q_lower = '' THEN
    RETURN pg_catalog.jsonb_build_object('count', 0, 'products', '[]'::jsonb);
  END IF;

  v_like := pg_catalog.replace(
    pg_catalog.replace(
      pg_catalog.replace(v_q_lower, '\', '\\'),
      '%', '\%'
    ),
    '_', '\_'
  );

  WITH matched AS (
    SELECT
      p.id,
      p.name,
      p.sku,
      p.barcode,
      p.stock_unit,
      p.selling_price,
      p.cost_price,
      CASE
        WHEN pg_catalog.lower(COALESCE(p.barcode, '')) = v_q_lower
          OR pg_catalog.lower(p.sku) = v_q_lower THEN 0
        WHEN pg_catalog.lower(p.name) = v_q_lower THEN 1
        WHEN pg_catalog.lower(p.name) LIKE (v_like || '%') ESCAPE '\'
          OR pg_catalog.lower(p.sku) LIKE (v_like || '%') ESCAPE '\' THEN 2
        WHEN pg_catalog.lower(p.name) LIKE ('%' || v_like || '%') ESCAPE '\'
          OR pg_catalog.lower(p.sku) LIKE ('%' || v_like || '%') ESCAPE '\'
          OR pg_catalog.lower(COALESCE(p.barcode, '')) LIKE ('%' || v_like || '%') ESCAPE '\' THEN 3
        ELSE 4
      END AS match_rank,
      GREATEST(
        similarity(pg_catalog.lower(p.name), v_q_lower),
        similarity(pg_catalog.lower(p.sku), v_q_lower)
      ) AS sim_score
    FROM public.products p
    WHERE p.organization_id = v_org
      AND p.status = 'active'
      AND COALESCE(p.medical_stock_managed, false) = false
      AND (
        pg_catalog.lower(COALESCE(p.barcode, '')) = v_q_lower
        OR pg_catalog.lower(p.sku) = v_q_lower
        OR pg_catalog.lower(p.name) LIKE ('%' || v_like || '%') ESCAPE '\'
        OR pg_catalog.lower(p.sku) LIKE ('%' || v_like || '%') ESCAPE '\'
        OR pg_catalog.lower(COALESCE(p.barcode, '')) LIKE ('%' || v_like || '%') ESCAPE '\'
        OR pg_catalog.lower(p.name) % v_q_lower
        OR similarity(pg_catalog.lower(p.name), v_q_lower) >= 0.2
      )
    ORDER BY match_rank ASC, sim_score DESC, p.name ASC
    LIMIT v_limit
  )
  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', m.id,
        'name', m.name,
        'sku', m.sku,
        'barcode', m.barcode,
        'stockUnit', m.stock_unit,
        'sellingPriceNgn', m.selling_price,
        'costPriceNgn', m.cost_price,
        'similarity', pg_catalog.round(m.sim_score::numeric, 3),
        'warehouses', COALESCE((
          SELECT pg_catalog.jsonb_agg(
            pg_catalog.jsonb_build_object(
              'warehouseId', i.warehouse_id,
              'warehouseName', w.name,
              'quantity', i.quantity,
              'minStockLevel', COALESCE(i.min_stock_level, 5)
            )
            ORDER BY w.is_main DESC, w.name ASC
          )
          FROM public.inventory i
          JOIN public.warehouses w
            ON w.id = i.warehouse_id AND w.organization_id = v_org
          WHERE i.organization_id = v_org
            AND i.product_id = m.id
        ), '[]'::jsonb)
      )
      ORDER BY m.match_rank ASC, m.sim_score DESC, m.name ASC
    ),
    '[]'::jsonb
  )
  INTO v_products
  FROM matched m;

  RETURN pg_catalog.jsonb_build_object(
    'count', pg_catalog.jsonb_array_length(v_products),
    'products', v_products
  );
END $$;

REVOKE ALL ON FUNCTION public.search_ai_catalog(text, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.search_ai_catalog(text, integer) TO authenticated;

-- ── 3. Lagos-timezone business analytics RPC ─────────────────────────────────
CREATE OR REPLACE FUNCTION public.get_ai_business_analytics(
  p_from date,
  p_to date,
  p_prev_from date DEFAULT NULL,
  p_prev_to date DEFAULT NULL,
  p_warehouse_id uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_org uuid;
  v_days integer;
  v_start_ts timestamptz;
  v_end_ts timestamptz;
  v_prev_start_ts timestamptz;
  v_prev_end_ts timestamptz;

  v_warehouses jsonb := '[]'::jsonb;
  v_net_revenue numeric := 0;
  v_gross_sales numeric := 0;
  v_discounts_total numeric := 0;
  v_tx_count integer := 0;
  v_avg_basket numeric := 0;
  v_collected numeric := 0;
  v_outstanding numeric := 0;
  v_costed_units numeric := 0;
  v_uncosted_units numeric := 0;
  v_costed_revenue numeric := 0;
  v_costed_profit numeric := 0;
  v_missing_item_sales integer := 0;
  v_gross_profit numeric := NULL;
  v_gross_margin_pct numeric := NULL;
  v_cost_coverage_pct numeric := 100;

  v_reversals_count integer := 0;
  v_reversals_total numeric := 0;

  v_cash_collected numeric := 0;
  v_transfer_collected numeric := 0;
  v_pos_collected numeric := 0;
  v_split_unallocated numeric := 0;

  v_prev_net_revenue numeric := 0;
  v_prev_tx_count integer := 0;
  v_prev_costed_units numeric := 0;
  v_prev_costed_profit numeric := 0;
  v_prev_gross_profit numeric := NULL;

  v_net_rev_delta numeric := NULL;
  v_tx_delta numeric := NULL;
  v_gp_delta numeric := NULL;

  v_expenses_by_cat jsonb := '[]'::jsonb;
  v_total_expenses numeric := 0;
  v_expense_count integer := 0;
  v_net_operating_profit numeric := NULL;
  v_void_filter text := '';

  v_daily_series jsonb := '[]'::jsonb;
  v_payment_mix jsonb := '[]'::jsonb;
  v_top_products jsonb := '[]'::jsonb;
  v_slow_products jsonb := '[]'::jsonb;
  v_low_stock jsonb := '[]'::jsonb;
  v_low_stock_count integer := 0;
  v_has_days_left boolean := false;
  v_transfer_suggestions jsonb := '[]'::jsonb;
  v_limitations text[] := ARRAY['Cancelled, refunded, and reversed sales are excluded from revenue and profit totals.'];
BEGIN
  v_org := track_private.assert_ai_access();

  IF p_from IS NULL OR p_to IS NULL OR p_from > p_to OR (p_to - p_from + 1) > 366 THEN
    RAISE EXCEPTION 'INVALID_REQUEST: Check the selected date range.';
  END IF;
  IF (p_prev_from IS NULL) <> (p_prev_to IS NULL) THEN
    RAISE EXCEPTION 'INVALID_REQUEST: Provide both comparison start and end dates.';
  END IF;
  IF p_prev_from IS NOT NULL AND p_prev_from > p_prev_to THEN
    RAISE EXCEPTION 'INVALID_REQUEST: Invalid comparison date range.';
  END IF;

  IF p_warehouse_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.warehouses WHERE id = p_warehouse_id AND organization_id = v_org
  ) THEN
    RAISE EXCEPTION 'INVALID_REQUEST: Selected warehouse was not found in this business.';
  END IF;

  v_days := (p_to - p_from + 1);
  v_start_ts := (p_from::timestamp AT TIME ZONE 'Africa/Lagos');
  v_end_ts := ((p_to + 1)::timestamp AT TIME ZONE 'Africa/Lagos');

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', w.id,
        'name', w.name,
        'isMain', COALESCE(w.is_main, false)
      )
      ORDER BY COALESCE(w.is_main, false) DESC, w.name ASC
    ),
    '[]'::jsonb
  )
  INTO v_warehouses
  FROM public.warehouses w
  WHERE w.organization_id = v_org;

  -- Current period sales summary + split payment breakdown (handles schemas without payment_breakdown via to_jsonb)
  WITH period_sales AS (
    SELECT
      s.id,
      s.total,
      COALESCE(s.subtotal, s.total + COALESCE(s.discount, 0) - COALESCE(s.tax, 0)) AS subtotal_eff,
      COALESCE(s.discount, 0) AS discount_eff,
      LEAST(s.total, GREATEST(0, COALESCE(s.amount_paid, 0) - COALESCE(s.change_amount, 0))) AS collected_eff,
      s.payment_method,
      pg_catalog.to_jsonb(s)->'payment_breakdown' AS payment_breakdown,
      (s.created_at AT TIME ZONE 'Africa/Lagos')::date AS lagos_day
    FROM public.sales s
    WHERE s.organization_id = v_org
      AND s.status = 'completed'
      AND s.created_at >= v_start_ts
      AND s.created_at < v_end_ts
      AND (p_warehouse_id IS NULL OR s.warehouse_id = p_warehouse_id)
      AND NOT EXISTS (
        SELECT 1 FROM public.financial_reversals fr
        WHERE fr.organization_id = v_org
          AND fr.sale_id = s.id
          AND fr.kind <> 'vendor_payment_correction'
      )
  ),
  item_metrics AS (
    SELECT
      ps.id AS sale_id,
      COALESCE(sum(
        CASE WHEN COALESCE(NULLIF(si.cost_price, 0), NULLIF(p.cost_price, 0)) IS NOT NULL
          THEN si.quantity ELSE 0 END
      ), 0) AS costed_units,
      COALESCE(sum(
        CASE WHEN COALESCE(NULLIF(si.cost_price, 0), NULLIF(p.cost_price, 0)) IS NULL
          THEN si.quantity ELSE 0 END
      ), 0) AS uncosted_units,
      COALESCE(sum(
        CASE WHEN COALESCE(NULLIF(si.cost_price, 0), NULLIF(p.cost_price, 0)) IS NOT NULL
          THEN COALESCE(si.total, si.unit_price * si.quantity - COALESCE(si.discount, 0)) ELSE 0 END
      ), 0) AS costed_revenue,
      COALESCE(sum(
        CASE WHEN COALESCE(NULLIF(si.cost_price, 0), NULLIF(p.cost_price, 0)) IS NOT NULL
          THEN COALESCE(si.total, si.unit_price * si.quantity - COALESCE(si.discount, 0))
               - COALESCE(NULLIF(si.cost_price, 0), NULLIF(p.cost_price, 0)) * si.quantity
          ELSE 0 END
      ), 0) AS costed_profit,
      count(si.id) AS item_count
    FROM period_sales ps
    LEFT JOIN public.sale_items si ON si.sale_id = ps.id
    LEFT JOIN public.products p ON p.id = si.product_id AND p.organization_id = v_org
    GROUP BY ps.id
  )
  SELECT
    COALESCE(pg_catalog.round(sum(ps.total), 2), 0),
    COALESCE(pg_catalog.round(sum(ps.subtotal_eff), 2), 0),
    COALESCE(pg_catalog.round(sum(ps.discount_eff), 2), 0),
    count(*)::integer,
    COALESCE(pg_catalog.round(sum(ps.collected_eff), 2), 0),
    COALESCE(pg_catalog.round(sum(GREATEST(0, ps.total - ps.collected_eff)), 2), 0),
    COALESCE(sum(im.costed_units), 0),
    COALESCE(sum(im.uncosted_units), 0),
    COALESCE(sum(im.costed_revenue), 0),
    COALESCE(sum(im.costed_profit), 0),
    COALESCE(sum(CASE WHEN im.item_count = 0 THEN 1 ELSE 0 END), 0)::integer,
    COALESCE(pg_catalog.round(sum(
      CASE
        WHEN ps.payment_method = 'cash' THEN ps.collected_eff
        WHEN ps.payment_method = 'split' AND pg_catalog.jsonb_typeof(ps.payment_breakdown) = 'object'
          THEN COALESCE((ps.payment_breakdown->>'cash')::numeric, 0)
        ELSE 0
      END
    ), 2), 0),
    COALESCE(pg_catalog.round(sum(
      CASE
        WHEN ps.payment_method = 'transfer' THEN ps.collected_eff
        WHEN ps.payment_method = 'split' AND pg_catalog.jsonb_typeof(ps.payment_breakdown) = 'object'
          THEN COALESCE((ps.payment_breakdown->>'transfer')::numeric, 0)
        ELSE 0
      END
    ), 2), 0),
    COALESCE(pg_catalog.round(sum(
      CASE
        WHEN ps.payment_method = 'pos_terminal' THEN ps.collected_eff
        WHEN ps.payment_method = 'split' AND pg_catalog.jsonb_typeof(ps.payment_breakdown) = 'object'
          THEN COALESCE((ps.payment_breakdown->>'pos_terminal')::numeric, 0)
        ELSE 0
      END
    ), 2), 0),
    COALESCE(pg_catalog.round(sum(
      CASE
        WHEN ps.payment_method = 'partial' THEN ps.collected_eff
        WHEN ps.payment_method = 'split' AND (ps.payment_breakdown IS NULL OR pg_catalog.jsonb_typeof(ps.payment_breakdown) <> 'object')
          THEN ps.collected_eff
        ELSE 0
      END
    ), 2), 0)
  INTO
    v_net_revenue, v_gross_sales, v_discounts_total, v_tx_count,
    v_collected, v_outstanding, v_costed_units, v_uncosted_units,
    v_costed_revenue, v_costed_profit, v_missing_item_sales,
    v_cash_collected, v_transfer_collected, v_pos_collected, v_split_unallocated
  FROM period_sales ps
  JOIN item_metrics im ON im.sale_id = ps.id;

  v_avg_basket := CASE WHEN v_tx_count > 0 THEN pg_catalog.round(v_net_revenue / v_tx_count, 2) ELSE 0 END;
  v_gross_profit := CASE WHEN v_costed_units > 0 THEN pg_catalog.round(v_costed_profit, 2) ELSE NULL END;
  v_gross_margin_pct := CASE
    WHEN v_costed_revenue > 0 AND v_gross_profit IS NOT NULL
      THEN pg_catalog.round((v_costed_profit / v_costed_revenue) * 100, 1)
    ELSE NULL
  END;
  v_cost_coverage_pct := CASE
    WHEN (v_costed_units + v_uncosted_units) > 0
      THEN pg_catalog.round((v_costed_units::numeric / (v_costed_units + v_uncosted_units)) * 100, 1)
    ELSE 100
  END;

  -- Reversals count & amount in period (excluding vendor_payment_correction)
  SELECT
    count(*)::integer,
    COALESCE(pg_catalog.round(sum(pg_catalog.abs(fr.amount)), 2), 0)
  INTO v_reversals_count, v_reversals_total
  FROM public.financial_reversals fr
  JOIN public.sales s ON s.id = fr.sale_id AND s.organization_id = v_org
  WHERE fr.organization_id = v_org
    AND fr.kind <> 'vendor_payment_correction'
    AND (p_warehouse_id IS NULL OR s.warehouse_id = p_warehouse_id)
    AND COALESCE(fr.created_at, s.created_at) >= v_start_ts
    AND COALESCE(fr.created_at, s.created_at) < v_end_ts;

  -- Comparison period
  IF p_prev_from IS NOT NULL AND p_prev_to IS NOT NULL THEN
    v_prev_start_ts := (p_prev_from::timestamp AT TIME ZONE 'Africa/Lagos');
    v_prev_end_ts := ((p_prev_to + 1)::timestamp AT TIME ZONE 'Africa/Lagos');

    WITH prev_sales AS (
      SELECT s.id, s.total
      FROM public.sales s
      WHERE s.organization_id = v_org
        AND s.status = 'completed'
        AND s.created_at >= v_prev_start_ts
        AND s.created_at < v_prev_end_ts
        AND (p_warehouse_id IS NULL OR s.warehouse_id = p_warehouse_id)
        AND NOT EXISTS (
          SELECT 1 FROM public.financial_reversals fr
          WHERE fr.organization_id = v_org
            AND fr.sale_id = s.id
            AND fr.kind <> 'vendor_payment_correction'
        )
    ),
    prev_items AS (
      SELECT
        ps.id AS sale_id,
        COALESCE(sum(
          CASE WHEN COALESCE(NULLIF(si.cost_price, 0), NULLIF(p.cost_price, 0)) IS NOT NULL
            THEN si.quantity ELSE 0 END
        ), 0) AS costed_units,
        COALESCE(sum(
          CASE WHEN COALESCE(NULLIF(si.cost_price, 0), NULLIF(p.cost_price, 0)) IS NOT NULL
            THEN COALESCE(si.total, si.unit_price * si.quantity - COALESCE(si.discount, 0))
                 - COALESCE(NULLIF(si.cost_price, 0), NULLIF(p.cost_price, 0)) * si.quantity
            ELSE 0 END
        ), 0) AS costed_profit
      FROM prev_sales ps
      LEFT JOIN public.sale_items si ON si.sale_id = ps.id
      LEFT JOIN public.products p ON p.id = si.product_id AND p.organization_id = v_org
      GROUP BY ps.id
    )
    SELECT
      COALESCE(pg_catalog.round(sum(ps.total), 2), 0),
      count(*)::integer,
      COALESCE(sum(pi.costed_units), 0),
      COALESCE(sum(pi.costed_profit), 0)
    INTO v_prev_net_revenue, v_prev_tx_count, v_prev_costed_units, v_prev_costed_profit
    FROM prev_sales ps
    JOIN prev_items pi ON pi.sale_id = ps.id;

    v_prev_gross_profit := CASE WHEN v_prev_costed_units > 0 THEN v_prev_costed_profit ELSE NULL END;

    IF v_prev_net_revenue > 0 THEN
      v_net_rev_delta := pg_catalog.round(((v_net_revenue - v_prev_net_revenue) / v_prev_net_revenue) * 100, 1);
    END IF;
    IF v_prev_tx_count > 0 THEN
      v_tx_delta := pg_catalog.round(((v_tx_count - v_prev_tx_count)::numeric / v_prev_tx_count) * 100, 1);
    END IF;
    IF v_gross_profit IS NOT NULL AND v_prev_gross_profit IS NOT NULL AND v_prev_gross_profit > 0 THEN
      v_gp_delta := pg_catalog.round(((v_costed_profit - v_prev_gross_profit) / v_prev_gross_profit) * 100, 1);
    END IF;
  END IF;

  -- Business expenses (graceful when table absent on older schemas)
  IF pg_catalog.to_regclass('public.business_expenses') IS NOT NULL THEN
    v_void_filter := CASE
      WHEN pg_catalog.to_regclass('public.business_expense_voids') IS NOT NULL
      THEN 'AND NOT EXISTS (SELECT 1 FROM public.business_expense_voids v WHERE v.organization_id = $1 AND v.expense_id = e.id)'
      ELSE ''
    END;
    EXECUTE pg_catalog.format(
      'WITH cat AS (
         SELECT e.category, pg_catalog.round(sum(e.amount), 2) AS amount, count(*)::integer AS cnt
         FROM public.business_expenses e
         WHERE e.organization_id = $1
           AND e.incurred_at >= $2
           AND e.incurred_at < $3
           %s
         GROUP BY e.category
       )
       SELECT
         COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(''category'', category, ''amount'', amount, ''count'', cnt) ORDER BY amount DESC, category ASC), ''[]''::jsonb),
         COALESCE(sum(amount), 0),
         COALESCE(sum(cnt), 0)::integer
       FROM cat',
      v_void_filter
    ) INTO v_expenses_by_cat, v_total_expenses, v_expense_count USING v_org, v_start_ts, v_end_ts;
  END IF;

  v_total_expenses := pg_catalog.round(COALESCE(v_total_expenses, 0), 2);
  IF v_gross_profit IS NOT NULL THEN
    v_net_operating_profit := pg_catalog.round(v_gross_profit - v_total_expenses, 2);
  END IF;

  -- Daily series (zero-filled in Africa/Lagos)
  WITH period_sales AS (
    SELECT
      s.id,
      s.total,
      (s.created_at AT TIME ZONE 'Africa/Lagos')::date AS lagos_day
    FROM public.sales s
    WHERE s.organization_id = v_org
      AND s.status = 'completed'
      AND s.created_at >= v_start_ts
      AND s.created_at < v_end_ts
      AND (p_warehouse_id IS NULL OR s.warehouse_id = p_warehouse_id)
      AND NOT EXISTS (
        SELECT 1 FROM public.financial_reversals fr
        WHERE fr.organization_id = v_org
          AND fr.sale_id = s.id
          AND fr.kind <> 'vendor_payment_correction'
      )
  ),
  sale_profit AS (
    SELECT
      ps.id,
      ps.lagos_day,
      ps.total,
      COALESCE(sum(
        CASE WHEN COALESCE(NULLIF(si.cost_price, 0), NULLIF(p.cost_price, 0)) IS NOT NULL
          THEN si.quantity ELSE 0 END
      ), 0) AS costed_units,
      COALESCE(sum(
        CASE WHEN COALESCE(NULLIF(si.cost_price, 0), NULLIF(p.cost_price, 0)) IS NOT NULL
          THEN COALESCE(si.total, si.unit_price * si.quantity - COALESCE(si.discount, 0))
               - COALESCE(NULLIF(si.cost_price, 0), NULLIF(p.cost_price, 0)) * si.quantity
          ELSE 0 END
      ), 0) AS costed_profit
    FROM period_sales ps
    LEFT JOIN public.sale_items si ON si.sale_id = ps.id
    LEFT JOIN public.products p ON p.id = si.product_id AND p.organization_id = v_org
    GROUP BY ps.id, ps.lagos_day, ps.total
  ),
  daily_agg AS (
    SELECT
      lagos_day,
      pg_catalog.round(sum(total), 2) AS net_revenue,
      count(*)::integer AS tx_count,
      sum(costed_units) AS costed_units,
      sum(costed_profit) AS costed_profit
    FROM sale_profit
    GROUP BY lagos_day
  )
  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'date', d.day::text,
        'label', pg_catalog.btrim(pg_catalog.to_char(d.day, 'Mon')) || ' ' || pg_catalog.date_part('day', d.day)::integer::text,
        'netRevenue', COALESCE(da.net_revenue, 0),
        'transactions', COALESCE(da.tx_count, 0),
        'grossProfit', CASE
          WHEN COALESCE(da.tx_count, 0) = 0 THEN 0
          WHEN COALESCE(da.costed_units, 0) > 0 THEN pg_catalog.round(da.costed_profit, 2)
          ELSE NULL
        END
      )
      ORDER BY d.day ASC
    ),
    '[]'::jsonb
  )
  INTO v_daily_series
  FROM pg_catalog.generate_series(p_from, p_to, interval '1 day') AS g(ts)
  CROSS JOIN LATERAL (SELECT g.ts::date AS day) d
  LEFT JOIN daily_agg da ON da.lagos_day = d.day;

  -- Payment mix
  WITH pm AS (
    SELECT
      s.payment_method AS method,
      pg_catalog.round(sum(s.total), 2) AS amount,
      count(*)::integer AS cnt
    FROM public.sales s
    WHERE s.organization_id = v_org
      AND s.status = 'completed'
      AND s.created_at >= v_start_ts
      AND s.created_at < v_end_ts
      AND (p_warehouse_id IS NULL OR s.warehouse_id = p_warehouse_id)
      AND NOT EXISTS (
        SELECT 1 FROM public.financial_reversals fr
        WHERE fr.organization_id = v_org
          AND fr.sale_id = s.id
          AND fr.kind <> 'vendor_payment_correction'
      )
    GROUP BY s.payment_method
  )
  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'method', pm.method,
        'amount', pm.amount,
        'count', pm.cnt,
        'sharePercent', CASE WHEN v_net_revenue > 0 THEN pg_catalog.round((pm.amount / v_net_revenue) * 100, 1) ELSE 0 END
      )
      ORDER BY pm.amount DESC, pm.cnt DESC
    ),
    '[]'::jsonb
  )
  INTO v_payment_mix
  FROM pm;

  -- Top products (top 15)
  WITH prod_sales AS (
    SELECT
      si.product_id,
      COALESCE(p.name, 'Unknown product') AS name,
      COALESCE(p.sku, '') AS sku,
      sum(si.quantity) AS units_sold,
      pg_catalog.round(sum(COALESCE(si.total, si.unit_price * si.quantity - COALESCE(si.discount, 0))), 2) AS revenue,
      sum(CASE WHEN COALESCE(NULLIF(si.cost_price, 0), NULLIF(p.cost_price, 0)) IS NOT NULL THEN si.quantity ELSE 0 END) AS costed_units,
      sum(CASE WHEN COALESCE(NULLIF(si.cost_price, 0), NULLIF(p.cost_price, 0)) IS NOT NULL
        THEN COALESCE(si.total, si.unit_price * si.quantity - COALESCE(si.discount, 0))
             - COALESCE(NULLIF(si.cost_price, 0), NULLIF(p.cost_price, 0)) * si.quantity
        ELSE 0 END) AS costed_profit
    FROM public.sales s
    JOIN public.sale_items si ON si.sale_id = s.id
    LEFT JOIN public.products p ON p.id = si.product_id AND p.organization_id = v_org
    WHERE s.organization_id = v_org
      AND s.status = 'completed'
      AND s.created_at >= v_start_ts
      AND s.created_at < v_end_ts
      AND (p_warehouse_id IS NULL OR s.warehouse_id = p_warehouse_id)
      AND NOT EXISTS (
        SELECT 1 FROM public.financial_reversals fr
        WHERE fr.organization_id = v_org
          AND fr.sale_id = s.id
          AND fr.kind <> 'vendor_payment_correction'
      )
    GROUP BY si.product_id, p.name, p.sku
    ORDER BY revenue DESC, units_sold DESC
    LIMIT 15
  )
  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'productId', ps.product_id,
        'name', ps.name,
        'sku', ps.sku,
        'unitsSold', ps.units_sold,
        'revenue', ps.revenue,
        'grossProfit', CASE WHEN ps.costed_units > 0 THEN pg_catalog.round(ps.costed_profit, 2) ELSE NULL END
      )
      ORDER BY ps.revenue DESC, ps.units_sold DESC
    ),
    '[]'::jsonb
  )
  INTO v_top_products
  FROM prod_sales ps;

  -- Slow products (active, stock > 0 in warehouse scope, top 15 lowest unitsSold)
  WITH stock_scope AS (
    SELECT inv.product_id, sum(inv.quantity) AS stock
    FROM public.inventory inv
    WHERE inv.organization_id = v_org
      AND (p_warehouse_id IS NULL OR inv.warehouse_id = p_warehouse_id)
    GROUP BY inv.product_id
    HAVING sum(inv.quantity) > 0
  ),
  period_units AS (
    SELECT si.product_id, sum(si.quantity) AS units_sold
    FROM public.sales s
    JOIN public.sale_items si ON si.sale_id = s.id
    WHERE s.organization_id = v_org
      AND s.status = 'completed'
      AND s.created_at >= v_start_ts
      AND s.created_at < v_end_ts
      AND (p_warehouse_id IS NULL OR s.warehouse_id = p_warehouse_id)
      AND NOT EXISTS (
        SELECT 1 FROM public.financial_reversals fr
        WHERE fr.organization_id = v_org
          AND fr.sale_id = s.id
          AND fr.kind <> 'vendor_payment_correction'
      )
    GROUP BY si.product_id
  ),
  last_sold AS (
    SELECT si.product_id, max(s.created_at) AS last_sold_at
    FROM public.sales s
    JOIN public.sale_items si ON si.sale_id = s.id
    WHERE s.organization_id = v_org
      AND s.status = 'completed'
      AND (p_warehouse_id IS NULL OR s.warehouse_id = p_warehouse_id)
      AND NOT EXISTS (
        SELECT 1 FROM public.financial_reversals fr
        WHERE fr.organization_id = v_org
          AND fr.sale_id = s.id
          AND fr.kind <> 'vendor_payment_correction'
      )
    GROUP BY si.product_id
  ),
  slow_rows AS (
    SELECT
      p.id AS product_id,
      p.name,
      COALESCE(p.sku, '') AS sku,
      ss.stock,
      COALESCE(pu.units_sold, 0) AS units_sold,
      ls.last_sold_at
    FROM stock_scope ss
    JOIN public.products p ON p.id = ss.product_id AND p.organization_id = v_org
    LEFT JOIN period_units pu ON pu.product_id = p.id
    LEFT JOIN last_sold ls ON ls.product_id = p.id
    WHERE p.status = 'active'
    ORDER BY COALESCE(pu.units_sold, 0) ASC, ss.stock DESC, p.name ASC
    LIMIT 15
  )
  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'productId', sr.product_id,
        'name', sr.name,
        'sku', sr.sku,
        'stock', sr.stock,
        'unitsSold', sr.units_sold,
        'lastSoldAt', sr.last_sold_at
      )
      ORDER BY sr.units_sold ASC, sr.stock DESC, sr.name ASC
    ),
    '[]'::jsonb
  )
  INTO v_slow_products
  FROM slow_rows sr;

  -- Low stock items & cross-warehouse transfer suggestions (surplus > 2 * min_stock_level)
  WITH period_units AS (
    SELECT si.product_id, sum(si.quantity) AS units_sold
    FROM public.sales s
    JOIN public.sale_items si ON si.sale_id = s.id
    WHERE s.organization_id = v_org
      AND s.status = 'completed'
      AND s.created_at >= v_start_ts
      AND s.created_at < v_end_ts
      AND (p_warehouse_id IS NULL OR s.warehouse_id = p_warehouse_id)
      AND NOT EXISTS (
        SELECT 1 FROM public.financial_reversals fr
        WHERE fr.organization_id = v_org
          AND fr.sale_id = s.id
          AND fr.kind <> 'vendor_payment_correction'
      )
    GROUP BY si.product_id
  ),
  low_rows AS (
    SELECT
      inv.product_id,
      inv.warehouse_id,
      COALESCE(w.name, 'Warehouse') AS warehouse_name,
      p.name,
      COALESCE(p.sku, '') AS sku,
      inv.quantity AS stock,
      COALESCE(inv.min_stock_level, 5) AS min_stock_level,
      pg_catalog.round(COALESCE(pu.units_sold, 0)::numeric / v_days, 2) AS daily_units,
      CASE
        WHEN v_days >= 7 AND pg_catalog.round(COALESCE(pu.units_sold, 0)::numeric / v_days, 2) > 0
          THEN pg_catalog.round(inv.quantity::numeric / pg_catalog.round(COALESCE(pu.units_sold, 0)::numeric / v_days, 2), 1)
        ELSE NULL
      END AS estimated_days_left
    FROM public.inventory inv
    JOIN public.products p ON p.id = inv.product_id AND p.organization_id = v_org
    LEFT JOIN public.warehouses w ON w.id = inv.warehouse_id AND w.organization_id = v_org
    LEFT JOIN period_units pu ON pu.product_id = inv.product_id
    WHERE inv.organization_id = v_org
      AND p.status = 'active'
      AND (p_warehouse_id IS NULL OR inv.warehouse_id = p_warehouse_id)
      AND inv.quantity <= COALESCE(inv.min_stock_level, 5)
  )
  SELECT
    COALESCE(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'productId', lr.product_id,
          'warehouseId', lr.warehouse_id,
          'warehouseName', lr.warehouse_name,
          'name', lr.name,
          'sku', lr.sku,
          'stock', lr.stock,
          'minStockLevel', lr.min_stock_level,
          'dailyUnits', lr.daily_units,
          'estimatedDaysLeft', lr.estimated_days_left
        )
        ORDER BY lr.estimated_days_left ASC NULLS LAST, lr.stock ASC
      ),
      '[]'::jsonb
    ),
    count(*)::integer,
    COALESCE(bool_or(lr.estimated_days_left IS NOT NULL), false)
  INTO v_low_stock, v_low_stock_count, v_has_days_left
  FROM low_rows lr;

  WITH low_targets AS (
    SELECT
      inv.product_id,
      inv.warehouse_id AS to_warehouse_id,
      COALESCE(w.name, 'Warehouse') AS to_warehouse_name,
      p.name AS product_name,
      COALESCE(p.sku, '') AS sku,
      inv.quantity AS stock,
      COALESCE(inv.min_stock_level, 5) AS min_stock_level
    FROM public.inventory inv
    JOIN public.products p ON p.id = inv.product_id AND p.organization_id = v_org
    LEFT JOIN public.warehouses w ON w.id = inv.warehouse_id AND w.organization_id = v_org
    WHERE inv.organization_id = v_org
      AND p.status = 'active'
      AND (p_warehouse_id IS NULL OR inv.warehouse_id = p_warehouse_id)
      AND inv.quantity <= COALESCE(inv.min_stock_level, 5)
  ),
  best_surplus AS (
    SELECT DISTINCT ON (lt.product_id, lt.to_warehouse_id)
      lt.product_id,
      lt.product_name,
      lt.sku,
      src.warehouse_id AS from_warehouse_id,
      COALESCE(fw.name, 'Warehouse') AS from_warehouse_name,
      lt.to_warehouse_id,
      lt.to_warehouse_name,
      (src.quantity - 2 * COALESCE(src.min_stock_level, 5))::integer AS available_surplus,
      LEAST(
        (src.quantity - 2 * COALESCE(src.min_stock_level, 5))::integer,
        GREATEST(1, (lt.min_stock_level * 2 - lt.stock)::integer)
      ) AS suggested_transfer_qty
    FROM low_targets lt
    JOIN public.inventory src
      ON src.organization_id = v_org
      AND src.product_id = lt.product_id
      AND src.warehouse_id <> lt.to_warehouse_id
      AND src.quantity > 2 * COALESCE(src.min_stock_level, 5)
    LEFT JOIN public.warehouses fw
      ON fw.id = src.warehouse_id AND fw.organization_id = v_org
    ORDER BY lt.product_id, lt.to_warehouse_id, (src.quantity - 2 * COALESCE(src.min_stock_level, 5)) DESC, src.warehouse_id ASC
  ),
  ranked_transfers AS (
    SELECT * FROM best_surplus
    ORDER BY suggested_transfer_qty DESC, product_name ASC
    LIMIT 25
  )
  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'productId', rt.product_id,
        'productName', rt.product_name,
        'sku', rt.sku,
        'fromWarehouseId', rt.from_warehouse_id,
        'fromWarehouseName', rt.from_warehouse_name,
        'toWarehouseId', rt.to_warehouse_id,
        'toWarehouseName', rt.to_warehouse_name,
        'availableSurplus', rt.available_surplus,
        'suggestedTransferQty', rt.suggested_transfer_qty
      )
      ORDER BY rt.suggested_transfer_qty DESC, rt.product_name ASC
    ),
    '[]'::jsonb
  )
  INTO v_transfer_suggestions
  FROM ranked_transfers rt;

  IF v_uncosted_units > 0 THEN
    v_limitations := array_append(
      v_limitations,
      pg_catalog.format(
        '%s sold unit(s) had no recorded cost price and are excluded from gross profit and margin (%s%% cost coverage).',
        v_uncosted_units, v_cost_coverage_pct
      )
    );
  END IF;
  IF v_missing_item_sales > 0 THEN
    v_limitations := array_append(
      v_limitations,
      pg_catalog.format(
        '%s completed sale(s) had no itemized product lines, so product rankings reflect itemized sales only.',
        v_missing_item_sales
      )
    );
  END IF;
  IF v_has_days_left THEN
    v_limitations := array_append(
      v_limitations,
      'Days-of-stock estimates assume the observed daily sales pace continues and are not a guarantee.'
    );
  END IF;
  IF p_warehouse_id IS NOT NULL AND v_expense_count > 0 THEN
    v_limitations := array_append(
      v_limitations,
      'Shop expenses are recorded at the business level and are not filtered by warehouse.'
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'period', pg_catalog.jsonb_build_object(
      'from', p_from::text,
      'to', p_to::text,
      'label', p_from::text || ' to ' || p_to::text,
      'days', v_days
    ),
    'comparisonPeriod', CASE
      WHEN p_prev_from IS NOT NULL AND p_prev_to IS NOT NULL
        THEN pg_catalog.jsonb_build_object('from', p_prev_from::text, 'to', p_prev_to::text)
      ELSE NULL
    END,
    'timezone', 'Africa/Lagos',
    'warehouses', v_warehouses,
    'selectedWarehouseId', COALESCE(p_warehouse_id::text, 'all'),
    'kpis', pg_catalog.jsonb_build_object(
      'netRevenue', v_net_revenue,
      'grossSales', v_gross_sales,
      'discountsTotal', v_discounts_total,
      'reversalsCount', v_reversals_count,
      'reversalsTotal', v_reversals_total,
      'transactionCount', v_tx_count,
      'averageBasket', v_avg_basket,
      'collectedAmount', v_collected,
      'outstandingBalance', v_outstanding,
      'grossProfit', v_gross_profit,
      'grossMarginPercent', v_gross_margin_pct,
      'costedUnits', v_costed_units,
      'uncostedUnits', v_uncosted_units,
      'costCoveragePercent', v_cost_coverage_pct,
      'lowStockCount', v_low_stock_count,
      'totalExpenses', v_total_expenses,
      'expenseCount', v_expense_count,
      'netOperatingProfit', v_net_operating_profit,
      'cashCollected', v_cash_collected,
      'transferCollected', v_transfer_collected,
      'posTerminalCollected', v_pos_collected,
      'splitUnallocated', v_split_unallocated,
      'deltas', pg_catalog.jsonb_build_object(
        'netRevenuePercent', v_net_rev_delta,
        'transactionCountPercent', v_tx_delta,
        'grossProfitPercent', v_gp_delta
      )
    ),
    'dailySeries', v_daily_series,
    'paymentMix', v_payment_mix,
    'topProducts', v_top_products,
    'slowProducts', v_slow_products,
    'lowStockItems', v_low_stock,
    'expensesByCategory', v_expenses_by_cat,
    'transferSuggestions', v_transfer_suggestions,
    'limitations', pg_catalog.to_jsonb(v_limitations)
  );
END $$;

REVOKE ALL ON FUNCTION public.get_ai_business_analytics(date, date, date, date, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_ai_business_analytics(date, date, date, date, uuid) TO authenticated;

-- ── 4. Hourly & monthly AI usage quota RPC (replaces silent HEAD checks) ─────
CREATE OR REPLACE FUNCTION public.check_ai_usage_quota(
  p_bucket text,
  p_hourly_limit integer
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_org uuid;
  v_uid uuid := auth.uid();
  v_hourly_count integer := 0;
  v_monthly_count integer := 0;
  v_monthly_cap integer := NULL;
  v_month_start timestamptz;
  v_allowed boolean;
  v_reason text := NULL;
BEGIN
  v_org := track_private.assert_ai_access();

  IF p_bucket IS NULL OR p_bucket NOT IN ('chat', 'transcribe', 'market_price') THEN
    RAISE EXCEPTION 'INVALID_REQUEST: Unsupported AI quota bucket';
  END IF;
  IF p_hourly_limit IS NULL OR p_hourly_limit < 1 OR p_hourly_limit > 1000 THEN
    RAISE EXCEPTION 'INVALID_REQUEST: Invalid hourly quota limit';
  END IF;

  SELECT pg_catalog.count(*)::integer INTO v_hourly_count
  FROM public.ai_agent_runs r
  WHERE r.organization_id = v_org
    AND r.user_id = v_uid
    AND r.created_at >= pg_catalog.clock_timestamp() - interval '1 hour'
    AND r.outcome <> 'rate_limited'
    AND (
      (p_bucket = 'transcribe' AND r.intent = 'transcribe')
      OR (p_bucket = 'market_price' AND r.intent = 'market_price')
      OR (p_bucket = 'chat' AND r.intent NOT IN ('transcribe', 'market_price'))
    );

  v_month_start := pg_catalog.date_trunc('month', pg_catalog.clock_timestamp() AT TIME ZONE 'Africa/Lagos') AT TIME ZONE 'Africa/Lagos';

  SELECT pg_catalog.count(*)::integer INTO v_monthly_count
  FROM public.ai_agent_runs r
  WHERE r.organization_id = v_org
    AND r.user_id = v_uid
    AND r.created_at >= v_month_start
    AND r.outcome <> 'rate_limited';

  IF pg_catalog.to_regclass('public.lifetime_purchases') IS NOT NULL
     AND pg_catalog.to_regclass('public.lifetime_offer_tiers') IS NOT NULL THEN
    SELECT lot.ai_monthly_cap INTO v_monthly_cap
    FROM public.lifetime_purchases lp
    JOIN public.lifetime_offer_tiers lot
      ON lot.product_limit = lp.tier_product_limit
    WHERE lp.organization_id = v_org
      AND lp.status = 'active'
      AND COALESCE(lot.ai_monthly_cap, 0) > 0
    LIMIT 1;
  END IF;

  v_allowed := (v_hourly_count < p_hourly_limit)
    AND (v_monthly_cap IS NULL OR v_monthly_count < v_monthly_cap);

  IF NOT v_allowed THEN
    IF v_monthly_cap IS NOT NULL AND v_monthly_count >= v_monthly_cap THEN
      v_reason := 'monthly_cap';
    ELSE
      v_reason := 'hourly_limit';
    END IF;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'allowed', v_allowed,
    'hourlyCount', v_hourly_count,
    'hourlyLimit', p_hourly_limit,
    'monthlyCount', v_monthly_count,
    'monthlyCap', v_monthly_cap,
    'reason', v_reason
  );
END $$;

REVOKE ALL ON FUNCTION public.check_ai_usage_quota(text, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.check_ai_usage_quota(text, integer) TO authenticated;

COMMIT;
