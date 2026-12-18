-- Permit a merchant with any current product count to choose a fitting lifetime tier.
BEGIN;
DO $$
DECLARE target oid := to_regprocedure('public.create_lifetime_purchase(uuid,uuid,integer,integer,text)');
BEGIN
  IF target IS NULL OR NOT EXISTS (
    SELECT 1 FROM pg_proc WHERE oid = target AND NOT prosecdef
  ) OR position('IF item_count<101 OR item_count>p_product_limit THEN' IN pg_get_functiondef(target)) = 0 THEN
    RAISE EXCEPTION 'Expected lifetime purchase function is absent or has changed; inspect it before applying this migration';
  END IF;
END $$;
CREATE OR REPLACE FUNCTION public.create_lifetime_purchase(
  p_organization_id uuid,p_actor uuid,p_product_limit integer,p_instalments integer,p_terms_version text)
RETURNS uuid LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE cfg public.lifetime_offer_settings; tier public.lifetime_offer_tiers;
  deal public.lifetime_custom_deals; quoted_price bigint; quoted_care bigint;
  state_name text; item_count integer; purchase_id uuid; accepted timestamptz:=statement_timestamp();
  n integer; regular bigint;
BEGIN
  IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=p_actor AND organization_id=p_organization_id
    AND role='business_owner' AND status='active') THEN RAISE EXCEPTION 'Business owner required'; END IF;
  SELECT * INTO cfg FROM public.lifetime_offer_settings WHERE id=true FOR UPDATE;
  IF accepted>=cfg.closes_at THEN RAISE EXCEPTION 'Lifetime offer closed'; END IF;
  IF (SELECT count(*) FROM public.lifetime_purchases WHERE status IN ('pending','active'))>=cfg.slot_cap THEN
    RAISE EXCEPTION 'Lifetime offer full'; END IF;
  SELECT * INTO deal FROM public.lifetime_custom_deals WHERE organization_id=p_organization_id AND is_active;
  IF NOT FOUND AND (EXISTS(SELECT 1 FROM public.private_subscription_offers
      WHERE organization_id=p_organization_id AND is_active)
    OR EXISTS(SELECT 1 FROM public.merchants WHERE organization_id=p_organization_id AND custom_pricing))
    THEN RAISE EXCEPTION 'Custom pricing requires owner assistance'; END IF;
  IF EXISTS(SELECT 1 FROM public.organizations o JOIN public.subscription_plans sp
    ON sp.id=o.subscription_plan_id WHERE o.id=p_organization_id AND lower(sp.name)='enterprise')
    THEN RAISE EXCEPTION 'Enterprise is not eligible for self-serve lifetime offers'; END IF;
  PERFORM 1 FROM public.organizations WHERE id=p_organization_id FOR UPDATE;
  IF EXISTS(SELECT 1 FROM public.subscription_checkouts WHERE organization_id=p_organization_id
    AND status='pending' AND mode='live') THEN
    RAISE EXCEPTION 'Resolve existing subscription checkout before reserving lifetime'; END IF;
  SELECT lower(regexp_replace(btrim(state),'\s+',' ','g')) INTO state_name
  FROM public.merchants WHERE organization_id=p_organization_id ORDER BY created_at DESC,id DESC LIMIT 1;
  IF state_name NOT IN ('kano','kaduna') OR state_name IS NULL THEN RAISE EXCEPTION 'Eligible state required'; END IF;
  IF p_instalments<>1 AND NOT (state_name='kano' AND p_instalments=2)
    AND NOT (state_name='kaduna' AND p_instalments=4) THEN RAISE EXCEPTION 'Invalid instalment option'; END IF;
  SELECT count(*) INTO item_count FROM public.products WHERE organization_id=p_organization_id;
  IF item_count>p_product_limit THEN RAISE EXCEPTION 'Product count outside tier'; END IF;
  SELECT * INTO tier FROM public.lifetime_offer_tiers WHERE product_limit=p_product_limit;
  IF NOT FOUND THEN RAISE EXCEPTION 'Unknown lifetime tier'; END IF;
  IF deal.organization_id IS NOT NULL AND (deal.product_limit<>p_product_limit OR deal.instalment_count<>p_instalments)
    THEN RAISE EXCEPTION 'Choose the offered custom deal'; END IF;
  quoted_price:=COALESCE(deal.price_kobo,tier.price_kobo);
  quoted_care:=COALESCE(deal.care_fee_kobo,tier.care_fee_kobo);
  IF p_terms_version<>'2026-12-16' THEN RAISE EXCEPTION 'Accept the current terms'; END IF;
  INSERT INTO public.lifetime_purchases(organization_id,tier_product_limit,plan_id,state,total_kobo,
    care_fee_kobo,instalment_count,terms_version,accepted_at,accepted_by,custom_deal)
  VALUES(p_organization_id,tier.product_limit,tier.plan_id,state_name,quoted_price,
    quoted_care,p_instalments,p_terms_version,accepted,p_actor,deal.organization_id IS NOT NULL) RETURNING id INTO purchase_id;
  regular:=quoted_price/p_instalments;
  FOR n IN 1..p_instalments LOOP
    INSERT INTO public.lifetime_instalments(purchase_id,sequence,amount_kobo,due_at)
    VALUES(purchase_id,n,CASE WHEN n=p_instalments THEN quoted_price-regular*(n-1) ELSE regular END,
      accepted+make_interval(months=>n-1));
  END LOOP;
  RETURN purchase_id;
END $$;
REVOKE ALL ON FUNCTION public.create_lifetime_purchase(uuid,uuid,integer,integer,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.create_lifetime_purchase(uuid,uuid,integer,integer,text) TO service_role;

COMMIT;

