-- Lifetime founding offer. Deployment alone does not enable self-serve checkout.
BEGIN;

ALTER TABLE public.merchants ADD COLUMN custom_pricing boolean NOT NULL DEFAULT false;
UPDATE public.merchants m SET custom_pricing=true
WHERE EXISTS (SELECT 1 FROM public.private_subscription_offers o
  WHERE o.organization_id=m.organization_id AND o.is_active);

CREATE TABLE public.lifetime_offer_settings (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  closes_at timestamptz NOT NULL DEFAULT '2027-01-12 00:00:00+01',
  slot_cap integer NOT NULL DEFAULT 20 CHECK (slot_cap > 0)
);
INSERT INTO public.lifetime_offer_settings(id) VALUES (true);

CREATE TABLE public.lifetime_offer_tiers (
  product_limit integer PRIMARY KEY CHECK (product_limit IN (300,500,1500,3000,5000)),
  cashier_limit integer NOT NULL CHECK (cashier_limit > 0),
  price_kobo bigint NOT NULL CHECK (price_kobo > 0),
  care_fee_kobo bigint NOT NULL CHECK (care_fee_kobo > 0),
  ai_monthly_cap integer,
  plan_id uuid NOT NULL REFERENCES public.subscription_plans(id)
);
-- Use the existing plan rows for entitlement features. Fail rather than silently
-- attaching a lifetime tier to an unexpected or duplicate plan.
DO $$
DECLARE t record; matched uuid; matches integer;
BEGIN
  FOR t IN SELECT * FROM (VALUES
    (300,2,10000000::bigint,1000000::bigint,'Small'),
    (500,2,20000000::bigint,4000000::bigint,'Starter'),
    (1500,3,35000000::bigint,4000000::bigint,'Standard'),
    (3000,5,45000000::bigint,6000000::bigint,'Growth'),
    (5000,10,70000000::bigint,6000000::bigint,'Business')
  ) AS x(product_limit,cashier_limit,price_kobo,care_fee_kobo,plan_name) LOOP
    SELECT count(*) INTO matches
    FROM public.subscription_plans
    WHERE (name=t.plan_name OR (t.product_limit=300 AND name='Mini'))
      AND max_products=t.product_limit AND max_cashiers >= t.cashier_limit
      AND currency='NGN' AND is_active=true;
    IF matches <> 1 THEN
      RAISE EXCEPTION 'Lifetime tier % requires one matching active plan, found %',t.product_limit,matches;
    END IF;
    SELECT id INTO matched FROM public.subscription_plans
    WHERE (name=t.plan_name OR (t.product_limit=300 AND name='Mini'))
      AND max_products=t.product_limit AND max_cashiers >= t.cashier_limit
      AND currency='NGN' AND is_active=true;
    INSERT INTO public.lifetime_offer_tiers(product_limit,cashier_limit,price_kobo,care_fee_kobo,ai_monthly_cap,plan_id)
    VALUES(t.product_limit,t.cashier_limit,t.price_kobo,t.care_fee_kobo,
      CASE t.product_limit WHEN 1500 THEN 100 WHEN 3000 THEN 200 WHEN 5000 THEN 400 ELSE 0 END,matched);
  END LOOP;
END $$;

CREATE TABLE public.lifetime_custom_deals (
  organization_id uuid PRIMARY KEY REFERENCES public.organizations(id),
  product_limit integer NOT NULL REFERENCES public.lifetime_offer_tiers(product_limit),
  price_kobo bigint NOT NULL CHECK (price_kobo > 0),
  care_fee_kobo bigint NOT NULL CHECK (care_fee_kobo > 0),
  instalment_count integer NOT NULL CHECK (instalment_count IN (1,2,4)),
  is_active boolean NOT NULL DEFAULT true,
  set_by uuid NOT NULL REFERENCES public.users(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.lifetime_purchases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id),
  tier_product_limit integer NOT NULL REFERENCES public.lifetime_offer_tiers(product_limit),
  plan_id uuid NOT NULL REFERENCES public.subscription_plans(id),
  state text NOT NULL CHECK (state IN ('kano','kaduna')),
  total_kobo bigint NOT NULL CHECK (total_kobo > 0),
  care_fee_kobo bigint NOT NULL CHECK (care_fee_kobo > 0),
  instalment_count integer NOT NULL CHECK (instalment_count IN (1,2,4)),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','lapsed','cancelled')),
  care_status text NOT NULL DEFAULT 'not_due' CHECK (care_status IN ('not_due','due','paid','overdue')),
  care_due_at timestamptz,
  terms_version text NOT NULL,
  accepted_at timestamptz NOT NULL,
  accepted_by uuid NOT NULL REFERENCES public.users(id),
  custom_deal boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  activated_at timestamptz,
  subscription_id uuid REFERENCES public.subscriptions(id),
  CHECK (status<>'active' OR activated_at IS NOT NULL)
);
CREATE UNIQUE INDEX lifetime_one_live_purchase_per_org ON public.lifetime_purchases(organization_id)
  WHERE status IN ('pending','active');
CREATE INDEX lifetime_purchases_status_idx ON public.lifetime_purchases(status,created_at);

CREATE TABLE public.lifetime_upgrade_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  purchase_id uuid NOT NULL REFERENCES public.lifetime_purchases(id),
  target_product_limit integer NOT NULL REFERENCES public.lifetime_offer_tiers(product_limit),
  target_plan_id uuid NOT NULL REFERENCES public.subscription_plans(id),
  amount_kobo bigint NOT NULL CHECK (amount_kobo > 0),
  new_care_fee_kobo bigint NOT NULL CHECK (new_care_fee_kobo > 0),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','cancelled')),
  terms_version text NOT NULL,
  accepted_at timestamptz NOT NULL,
  accepted_by uuid NOT NULL REFERENCES public.users(id),
  paid_at timestamptz
);
CREATE UNIQUE INDEX lifetime_one_pending_upgrade ON public.lifetime_upgrade_orders(purchase_id) WHERE status='pending';

CREATE TABLE public.lifetime_instalments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  purchase_id uuid NOT NULL REFERENCES public.lifetime_purchases(id),
  sequence integer NOT NULL CHECK (sequence > 0),
  amount_kobo bigint NOT NULL CHECK (amount_kobo > 0),
  due_at timestamptz NOT NULL,
  paid_at timestamptz,
  payment_reference text UNIQUE,
  payment_method text CHECK (payment_method IN ('zainpay','bank_transfer')),
  recorded_by uuid REFERENCES public.users(id),
  UNIQUE (purchase_id,sequence),
  CHECK ((paid_at IS NULL) = (payment_method IS NULL))
);
CREATE INDEX lifetime_instalments_due_idx ON public.lifetime_instalments(due_at) WHERE paid_at IS NULL;

CREATE TABLE public.lifetime_payment_checkouts (
  reference text PRIMARY KEY,
  instalment_id uuid REFERENCES public.lifetime_instalments(id),
  upgrade_id uuid REFERENCES public.lifetime_upgrade_orders(id),
  amount_kobo bigint NOT NULL CHECK (amount_kobo > 0),
  mode text NOT NULL CHECK (mode IN ('test','live')),
  zainbox_code text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid')),
  created_at timestamptz NOT NULL DEFAULT now(),
  paid_at timestamptz,
  CHECK ((instalment_id IS NULL) <> (upgrade_id IS NULL))
);
CREATE UNIQUE INDEX lifetime_one_pending_checkout ON public.lifetime_payment_checkouts(instalment_id) WHERE status='pending';
CREATE UNIQUE INDEX lifetime_one_pending_upgrade_checkout ON public.lifetime_payment_checkouts(upgrade_id) WHERE status='pending';

-- Serialize ordinary checkouts with lifetime reservations on the same shop.
-- This leaves existing recurring checkout behavior unchanged for shops with no
-- lifetime purchase.
CREATE FUNCTION track_private.prevent_overlapping_lifetime_checkout() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  PERFORM 1 FROM public.organizations WHERE id=NEW.organization_id FOR UPDATE;
  IF EXISTS(SELECT 1 FROM public.lifetime_purchases
    WHERE organization_id=NEW.organization_id AND status IN ('pending','active')) THEN
    RAISE EXCEPTION 'Resolve the lifetime offer before starting a recurring checkout';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION track_private.prevent_overlapping_lifetime_checkout() FROM PUBLIC;
CREATE TRIGGER prevent_overlapping_lifetime_checkout BEFORE INSERT ON public.subscription_checkouts
  FOR EACH ROW EXECUTE FUNCTION track_private.prevent_overlapping_lifetime_checkout();

ALTER TABLE public.subscriptions ALTER COLUMN expires_at DROP NOT NULL;
-- Older production databases did not receive the named cycle constraint.
-- Refuse an unexpected alternative CHECK rather than silently leaving it in
-- place to reject lifetime subscriptions later.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint c
    WHERE c.conrelid='public.subscriptions'::regclass AND c.contype='c'
      AND c.conname<>'subscriptions_billing_cycle_check'
      AND pg_get_constraintdef(c.oid) ~* 'billing_cycle'
  ) THEN RAISE EXCEPTION 'Inspect existing subscriptions billing_cycle constraints before lifetime migration'; END IF;
  IF EXISTS (SELECT 1 FROM public.subscriptions WHERE billing_cycle IS NULL) THEN
    RAISE EXCEPTION 'Existing subscriptions have a NULL billing cycle';
  END IF;
END $$;
ALTER TABLE public.subscriptions DROP CONSTRAINT IF EXISTS subscriptions_billing_cycle_check;
ALTER TABLE public.subscriptions ALTER COLUMN billing_cycle SET NOT NULL;
ALTER TABLE public.subscriptions ADD CONSTRAINT subscriptions_billing_cycle_check
  CHECK (billing_cycle IN ('monthly','quarterly','biannual','yearly','lifetime'));
ALTER TABLE public.subscriptions ADD CONSTRAINT lifetime_subscription_expiry_check
  CHECK ((billing_cycle='lifetime' AND expires_at IS NULL) OR (billing_cycle<>'lifetime' AND expires_at IS NOT NULL));

-- The existing subscription trigger must preserve a NULL expiry on verified
-- lifetime activation. Other billing cycles retain their current behavior.
CREATE OR REPLACE FUNCTION track_private.activate_intro() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE org public.organizations; start_time timestamptz;
BEGIN
  IF COALESCE(auth.jwt()->>'role', '') <> 'service_role' AND session_user <> 'postgres' THEN
    RAISE EXCEPTION 'Subscription activation requires server-confirmed payment';
  END IF;
  SELECT * INTO org FROM public.organizations WHERE id=NEW.organization_id FOR UPDATE;
  IF NEW.billing_cycle<>'lifetime' AND NEW.status='active' AND EXISTS (
    SELECT 1 FROM public.lifetime_purchases WHERE organization_id=NEW.organization_id AND status='active'
  ) THEN RAISE EXCEPTION 'Active lifetime access cannot be replaced by a recurring plan'; END IF;
  IF NEW.billing_cycle='lifetime' THEN
    IF NEW.status='active' AND (TG_OP='INSERT' OR OLD.status IS DISTINCT FROM 'active') AND NOT EXISTS (
      SELECT 1 FROM public.lifetime_purchases p WHERE p.organization_id=NEW.organization_id
      AND p.plan_id=NEW.plan_id AND p.status='pending'
      AND (SELECT count(*) FROM public.lifetime_instalments i WHERE i.purchase_id=p.id AND i.paid_at IS NULL)=0
    ) THEN RAISE EXCEPTION 'Lifetime activation requires all confirmed instalments'; END IF;
    NEW.starts_at:=statement_timestamp(); NEW.expires_at:=NULL;
    RETURN NEW;
  END IF;
  IF NEW.status='active' AND org.intro_eligible AND org.trial_started_at IS NULL THEN
    IF NOT EXISTS (SELECT 1 FROM public.payment_transactions WHERE organization_id=NEW.organization_id AND status='success') THEN
      RAISE EXCEPTION 'Payment confirmation is required before activation';
    END IF;
    start_time:=statement_timestamp();
    UPDATE public.organizations SET trial_started_at=start_time,
      trial_ends_at=start_time+interval '30 days',subscription_period_start=start_time+interval '30 days' WHERE id=org.id;
    NEW.starts_at:=start_time+interval '30 days';
    NEW.expires_at:=NEW.starts_at+CASE NEW.billing_cycle
      WHEN 'quarterly' THEN make_interval(months=>3) WHEN 'biannual' THEN make_interval(months=>6)
      WHEN 'yearly' THEN make_interval(months=>12) ELSE make_interval(months=>1) END;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION track_private.activate_intro() FROM PUBLIC;

CREATE OR REPLACE FUNCTION track_private.assert_active_transaction_access(target_organization_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE org public.organizations;
BEGIN
  SELECT * INTO org FROM public.organizations WHERE id=target_organization_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Business not found'; END IF;
  IF org.subscription_status='suspended' THEN
    RAISE EXCEPTION 'Business verification or an active subscription is required before creating transactions';
  END IF;
  IF NOT COALESCE(org.trial_started_at<=statement_timestamp() AND org.trial_ends_at>statement_timestamp(),false)
    AND NOT EXISTS(SELECT 1 FROM public.subscriptions WHERE organization_id=org.id
      AND status IN ('active','trial') AND starts_at<=statement_timestamp()
      AND (expires_at>statement_timestamp() OR (billing_cycle='lifetime' AND expires_at IS NULL))) THEN
    RAISE EXCEPTION 'Trial ended: choose a plan before creating transactions';
  END IF;
END $$;
REVOKE ALL ON FUNCTION track_private.assert_active_transaction_access(uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.verify_business_subscription() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE org public.organizations; sub public.subscriptions; active boolean; trial_active boolean;
  valid_until timestamptz; business_verification_status text;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Authentication required'; END IF;
  SELECT o.* INTO org FROM public.organizations o JOIN public.users u ON u.organization_id=o.id
    WHERE u.id=auth.uid() AND u.status='active';
  IF org.id IS NULL THEN RAISE EXCEPTION 'Business membership required'; END IF;
  SELECT m.verification_status INTO business_verification_status FROM public.merchants m
    WHERE m.organization_id=org.id ORDER BY m.created_at DESC,m.id DESC LIMIT 1;
  SELECT * INTO sub FROM public.subscriptions WHERE organization_id=org.id
    ORDER BY created_at DESC,id DESC LIMIT 1;
  trial_active:=COALESCE(org.trial_started_at<=statement_timestamp() AND org.trial_ends_at>statement_timestamp(),false);
  active:=org.subscription_status<>'suspended' AND (trial_active OR COALESCE(
    sub.status='active' AND sub.starts_at<=statement_timestamp()
    AND (sub.expires_at>statement_timestamp() OR (sub.billing_cycle='lifetime' AND sub.expires_at IS NULL)),false));
  valid_until:=CASE WHEN trial_active THEN org.trial_ends_at ELSE sub.expires_at END;
  IF trial_active AND sub.status='active' AND sub.expires_at>valid_until THEN valid_until:=sub.expires_at; END IF;
  -- The existing offline verification client treats a missing valid_until as
  -- an expired trial after trial end. PostgreSQL infinity signals no expiry
  -- without changing the offline client or storing an expiry date on the row.
  IF active AND sub.billing_cycle='lifetime' AND sub.status='active'
    AND sub.starts_at<=statement_timestamp() AND org.subscription_status<>'suspended'
    THEN valid_until:='infinity'::timestamptz; END IF;
  RETURN jsonb_build_object('organization_id',org.id,'active',active,'server_time',statement_timestamp(),
    'trial_ends_at',org.trial_ends_at,'subscription_period_start',org.subscription_period_start,
    'valid_until',valid_until,'plan_id',sub.plan_id,'billing_cycle',sub.billing_cycle,
    'business_verification_status',COALESCE(business_verification_status,'unverified'));
END $$;
REVOKE ALL ON FUNCTION public.verify_business_subscription() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.verify_business_subscription() TO authenticated;

-- Row changes are copied into the established audit trail. No browser role can
-- write these financial tables directly.
CREATE FUNCTION track_private.audit_lifetime_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE org_id uuid; actor uuid;
BEGIN
  IF TG_TABLE_NAME='lifetime_purchases' THEN org_id:=COALESCE(NEW.organization_id,OLD.organization_id);
  ELSIF TG_TABLE_NAME='lifetime_payment_checkouts' THEN
    SELECT p.organization_id INTO org_id FROM public.lifetime_purchases p
      WHERE p.id=COALESCE(
        (SELECT i.purchase_id FROM public.lifetime_instalments i WHERE i.id=COALESCE(NEW.instalment_id,OLD.instalment_id)),
        (SELECT u.purchase_id FROM public.lifetime_upgrade_orders u WHERE u.id=COALESCE(NEW.upgrade_id,OLD.upgrade_id)));
  ELSE SELECT organization_id INTO org_id FROM public.lifetime_purchases WHERE id=COALESCE(NEW.purchase_id,OLD.purchase_id); END IF;
  actor:=auth.uid();
  INSERT INTO public.audit_logs(organization_id,user_id,action,resource_type,resource_id,old_values,new_values)
  VALUES(org_id,actor,TG_OP,'lifetime_offer',
    CASE WHEN TG_TABLE_NAME='lifetime_payment_checkouts' THEN
      COALESCE((SELECT i.purchase_id FROM public.lifetime_instalments i
          WHERE i.id=COALESCE((to_jsonb(NEW)->>'instalment_id')::uuid,(to_jsonb(OLD)->>'instalment_id')::uuid)),
        (SELECT u.purchase_id FROM public.lifetime_upgrade_orders u
          WHERE u.id=COALESCE((to_jsonb(NEW)->>'upgrade_id')::uuid,(to_jsonb(OLD)->>'upgrade_id')::uuid)))
    ELSE COALESCE((to_jsonb(NEW)->>'id')::uuid,(to_jsonb(OLD)->>'id')::uuid) END,
    CASE WHEN TG_OP='INSERT' THEN NULL ELSE to_jsonb(OLD) END,
    CASE WHEN TG_OP='DELETE' THEN NULL ELSE to_jsonb(NEW) END);
  RETURN COALESCE(NEW,OLD);
END $$;
REVOKE ALL ON FUNCTION track_private.audit_lifetime_change() FROM PUBLIC;
CREATE TRIGGER lifetime_purchase_audit AFTER INSERT OR UPDATE ON public.lifetime_purchases
  FOR EACH ROW EXECUTE FUNCTION track_private.audit_lifetime_change();
CREATE TRIGGER lifetime_instalment_audit AFTER INSERT OR UPDATE ON public.lifetime_instalments
  FOR EACH ROW EXECUTE FUNCTION track_private.audit_lifetime_change();
CREATE TRIGGER lifetime_upgrade_audit AFTER INSERT OR UPDATE ON public.lifetime_upgrade_orders
  FOR EACH ROW EXECUTE FUNCTION track_private.audit_lifetime_change();
CREATE TRIGGER lifetime_checkout_audit AFTER INSERT OR UPDATE ON public.lifetime_payment_checkouts
  FOR EACH ROW EXECUTE FUNCTION track_private.audit_lifetime_change();

ALTER TABLE public.lifetime_offer_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lifetime_offer_tiers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lifetime_custom_deals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lifetime_purchases ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lifetime_upgrade_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lifetime_instalments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lifetime_payment_checkouts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.lifetime_offer_settings,public.lifetime_offer_tiers,public.lifetime_purchases,
  public.lifetime_custom_deals,public.lifetime_upgrade_orders,public.lifetime_instalments,public.lifetime_payment_checkouts FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT,UPDATE ON public.lifetime_offer_settings,public.lifetime_offer_tiers,
  public.lifetime_custom_deals,public.lifetime_purchases,public.lifetime_upgrade_orders,public.lifetime_instalments,public.lifetime_payment_checkouts TO service_role;

CREATE FUNCTION public.create_lifetime_purchase(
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
  IF item_count<101 OR item_count>p_product_limit THEN RAISE EXCEPTION 'Product count outside tier'; END IF;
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

CREATE FUNCTION public.set_lifetime_merchant_state(p_organization_id uuid,p_actor uuid,p_state text)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE merchant public.merchants;
BEGIN
  IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=p_actor AND organization_id=p_organization_id
    AND role='business_owner' AND status='active') THEN RAISE EXCEPTION 'Business owner required'; END IF;
  IF nullif(btrim(p_state),'') IS NULL OR length(p_state)>80 THEN RAISE EXCEPTION 'State required'; END IF;
  SELECT * INTO merchant FROM public.merchants WHERE organization_id=p_organization_id
    ORDER BY created_at DESC,id DESC LIMIT 1 FOR UPDATE;
  IF NOT FOUND OR nullif(btrim(merchant.state),'') IS NOT NULL THEN RAISE EXCEPTION 'Existing state cannot be changed here'; END IF;
  UPDATE public.merchants SET state=btrim(p_state) WHERE id=merchant.id;
  INSERT INTO public.audit_logs(organization_id,user_id,action,resource_type,resource_id,old_values,new_values)
  VALUES(p_organization_id,p_actor,'SET_BUSINESS_STATE','merchant',merchant.id,
    jsonb_build_object('state',merchant.state),jsonb_build_object('state',btrim(p_state)));
END $$;
REVOKE ALL ON FUNCTION public.set_lifetime_merchant_state(uuid,uuid,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.set_lifetime_merchant_state(uuid,uuid,text) TO service_role;

CREATE FUNCTION public.reserve_lifetime_checkout(p_purchase_id uuid,p_reference text,p_mode text,p_zainbox text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE purchase public.lifetime_purchases; instalment public.lifetime_instalments;
BEGIN
  SELECT * INTO purchase FROM public.lifetime_purchases WHERE id=p_purchase_id FOR UPDATE;
  IF purchase.status<>'pending' THEN RAISE EXCEPTION 'Purchase is not pending'; END IF;
  SELECT * INTO instalment FROM public.lifetime_instalments WHERE purchase_id=p_purchase_id AND paid_at IS NULL
    ORDER BY sequence LIMIT 1 FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'No instalment due'; END IF;
  INSERT INTO public.lifetime_payment_checkouts(reference,instalment_id,amount_kobo,mode,zainbox_code)
  VALUES(p_reference,instalment.id,instalment.amount_kobo,p_mode,p_zainbox);
  RETURN jsonb_build_object('reference',p_reference,'amount_kobo',instalment.amount_kobo);
END $$;
REVOKE ALL ON FUNCTION public.reserve_lifetime_checkout(uuid,text,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_lifetime_checkout(uuid,text,text,text) TO service_role;

CREATE FUNCTION public.create_lifetime_upgrade(p_purchase_id uuid,p_actor uuid,p_target_limit integer,p_terms_version text)
RETURNS uuid LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE purchase public.lifetime_purchases; current_tier public.lifetime_offer_tiers;
  target_tier public.lifetime_offer_tiers; upgrade_id uuid; item_count integer;
BEGIN
  SELECT * INTO purchase FROM public.lifetime_purchases WHERE id=p_purchase_id FOR UPDATE;
  IF NOT FOUND OR purchase.status<>'active' OR purchase.custom_deal THEN
    RAISE EXCEPTION 'Self-serve upgrade unavailable'; END IF;
  IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=p_actor AND organization_id=purchase.organization_id
    AND role='business_owner' AND status='active') THEN RAISE EXCEPTION 'Business owner required'; END IF;
  IF p_terms_version<>'2026-12-16' THEN RAISE EXCEPTION 'Accept current terms'; END IF;
  SELECT * INTO current_tier FROM public.lifetime_offer_tiers WHERE product_limit=purchase.tier_product_limit;
  SELECT * INTO target_tier FROM public.lifetime_offer_tiers WHERE product_limit=p_target_limit;
  IF target_tier.product_limit IS NULL OR target_tier.product_limit<=current_tier.product_limit
    THEN RAISE EXCEPTION 'Choose a higher tier'; END IF;
  SELECT count(*) INTO item_count FROM public.products WHERE organization_id=purchase.organization_id;
  IF item_count>target_tier.product_limit THEN RAISE EXCEPTION 'Target tier below product count'; END IF;
  INSERT INTO public.lifetime_upgrade_orders(purchase_id,target_product_limit,target_plan_id,amount_kobo,
    new_care_fee_kobo,terms_version,accepted_at,accepted_by)
  VALUES(p_purchase_id,target_tier.product_limit,target_tier.plan_id,target_tier.price_kobo-current_tier.price_kobo,
    target_tier.care_fee_kobo,p_terms_version,statement_timestamp(),p_actor)
  RETURNING id INTO upgrade_id;
  RETURN upgrade_id;
END $$;
REVOKE ALL ON FUNCTION public.create_lifetime_upgrade(uuid,uuid,integer,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.create_lifetime_upgrade(uuid,uuid,integer,text) TO service_role;

CREATE FUNCTION public.reserve_lifetime_upgrade_checkout(p_upgrade_id uuid,p_reference text,p_mode text,p_zainbox text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE upgrade public.lifetime_upgrade_orders;
  purchase public.lifetime_purchases;
BEGIN
  SELECT * INTO upgrade FROM public.lifetime_upgrade_orders WHERE id=p_upgrade_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Upgrade not found'; END IF;
  SELECT * INTO purchase FROM public.lifetime_purchases WHERE id=upgrade.purchase_id FOR UPDATE;
  SELECT * INTO upgrade FROM public.lifetime_upgrade_orders WHERE id=p_upgrade_id FOR UPDATE;
  IF NOT FOUND OR upgrade.status<>'pending' THEN RAISE EXCEPTION 'Upgrade not pending'; END IF;
  INSERT INTO public.lifetime_payment_checkouts(reference,upgrade_id,amount_kobo,mode,zainbox_code)
  VALUES(p_reference,p_upgrade_id,upgrade.amount_kobo,p_mode,p_zainbox);
  RETURN jsonb_build_object('reference',p_reference,'amount_kobo',upgrade.amount_kobo);
END $$;
REVOKE ALL ON FUNCTION public.reserve_lifetime_upgrade_checkout(uuid,text,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_lifetime_upgrade_checkout(uuid,text,text,text) TO service_role;

CREATE FUNCTION track_private.activate_paid_lifetime(p_purchase_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE purchase public.lifetime_purchases; new_subscription uuid; started timestamptz:=statement_timestamp();
BEGIN
  SELECT * INTO purchase FROM public.lifetime_purchases WHERE id=p_purchase_id FOR UPDATE;
  IF purchase.status<>'pending' OR EXISTS(SELECT 1 FROM public.lifetime_instalments
    WHERE purchase_id=p_purchase_id AND paid_at IS NULL) THEN RETURN; END IF;
  PERFORM 1 FROM public.organizations WHERE id=purchase.organization_id FOR UPDATE;
  UPDATE public.subscriptions SET status='expired' WHERE organization_id=purchase.organization_id AND status IN ('active','trial');
  INSERT INTO public.subscriptions(organization_id,plan_id,status,starts_at,expires_at,created_by,billing_cycle)
  VALUES(purchase.organization_id,purchase.plan_id,'active',started,NULL,purchase.accepted_by,'lifetime')
  RETURNING id INTO new_subscription;
  UPDATE public.lifetime_purchases SET status='active',activated_at=started,care_due_at=started+interval '1 year',
    subscription_id=new_subscription WHERE id=p_purchase_id;
  UPDATE public.organizations SET subscription_status='active',subscription_plan_id=purchase.plan_id,
    subscription_expires_at=NULL WHERE id=purchase.organization_id;
END $$;
REVOKE ALL ON FUNCTION track_private.activate_paid_lifetime(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION track_private.activate_paid_lifetime(uuid) TO service_role;

CREATE FUNCTION public.finalize_lifetime_checkout(p_reference text,p_amount_kobo bigint,p_provider_response jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE checkout public.lifetime_payment_checkouts; instalment public.lifetime_instalments;
  purchase public.lifetime_purchases; upgrade_order public.lifetime_upgrade_orders;
  payment_uuid uuid; paid timestamptz:=statement_timestamp();
BEGIN
  -- Read identifiers first, then lock purchase -> instalment/upgrade -> checkout
  -- consistently with reservation and manual payment paths.
  SELECT * INTO checkout FROM public.lifetime_payment_checkouts WHERE reference=p_reference;
  IF NOT FOUND THEN RAISE EXCEPTION 'Checkout not found'; END IF;
  IF checkout.upgrade_id IS NOT NULL THEN
    SELECT * INTO upgrade_order FROM public.lifetime_upgrade_orders WHERE id=checkout.upgrade_id;
    SELECT * INTO purchase FROM public.lifetime_purchases WHERE id=upgrade_order.purchase_id FOR UPDATE;
    SELECT * INTO upgrade_order FROM public.lifetime_upgrade_orders WHERE id=checkout.upgrade_id FOR UPDATE;
    SELECT * INTO checkout FROM public.lifetime_payment_checkouts WHERE reference=p_reference FOR UPDATE;
    IF checkout.upgrade_id IS DISTINCT FROM upgrade_order.id OR checkout.amount_kobo<>p_amount_kobo
      OR checkout.mode<>'live' THEN RAISE EXCEPTION 'Payment mismatch'; END IF;
    IF checkout.status='paid' THEN RETURN jsonb_build_object('already_processed',true,'purchase_id',purchase.id); END IF;
    IF upgrade_order.status<>'pending' OR purchase.status<>'active' THEN RAISE EXCEPTION 'Upgrade no longer payable'; END IF;
    INSERT INTO public.payment_transactions(organization_id,amount,currency,status,payment_method,reference,
      provider_reference,provider,plan_id,initiated_by,metadata,provider_response)
    VALUES(purchase.organization_id,p_amount_kobo/100.0,'NGN','success','zainpay',p_reference,p_reference,
      'zainpay',upgrade_order.target_plan_id,upgrade_order.accepted_by,
      jsonb_build_object('lifetime_upgrade_id',upgrade_order.id),p_provider_response) RETURNING id INTO payment_uuid;
    INSERT INTO public.invoices(organization_id,subscription_id,payment_transaction_id,invoice_number,amount,currency,status,paid_at)
    VALUES(purchase.organization_id,purchase.subscription_id,payment_uuid,'INV-'||p_reference,
      p_amount_kobo/100.0,'NGN','paid',paid);
    UPDATE public.lifetime_upgrade_orders SET status='paid',paid_at=paid WHERE id=upgrade_order.id;
    UPDATE public.lifetime_purchases SET plan_id=upgrade_order.target_plan_id,
      tier_product_limit=upgrade_order.target_product_limit,care_fee_kobo=upgrade_order.new_care_fee_kobo
      WHERE id=purchase.id;
    UPDATE public.subscriptions SET plan_id=upgrade_order.target_plan_id WHERE id=purchase.subscription_id;
    UPDATE public.organizations SET subscription_plan_id=upgrade_order.target_plan_id WHERE id=purchase.organization_id;
    UPDATE public.lifetime_payment_checkouts SET status='paid',paid_at=paid WHERE reference=p_reference;
    RETURN jsonb_build_object('already_processed',false,'purchase_id',purchase.id,'payment_id',payment_uuid);
  END IF;
  SELECT * INTO instalment FROM public.lifetime_instalments WHERE id=checkout.instalment_id;
  SELECT * INTO purchase FROM public.lifetime_purchases WHERE id=instalment.purchase_id FOR UPDATE;
  SELECT * INTO instalment FROM public.lifetime_instalments WHERE id=checkout.instalment_id FOR UPDATE;
  SELECT * INTO checkout FROM public.lifetime_payment_checkouts WHERE reference=p_reference FOR UPDATE;
  IF checkout.instalment_id IS DISTINCT FROM instalment.id OR checkout.amount_kobo<>p_amount_kobo
    OR checkout.mode<>'live' THEN RAISE EXCEPTION 'Payment mismatch'; END IF;
  IF checkout.status='paid' THEN RETURN jsonb_build_object('already_processed',true,'purchase_id',purchase.id); END IF;
  IF purchase.status<>'pending' OR instalment.paid_at IS NOT NULL THEN RAISE EXCEPTION 'Instalment no longer payable'; END IF;
  INSERT INTO public.payment_transactions(organization_id,amount,currency,status,payment_method,reference,
    provider_reference,provider,plan_id,initiated_by,metadata,provider_response)
  VALUES(purchase.organization_id,p_amount_kobo/100.0,'NGN','success','zainpay',p_reference,p_reference,
    'zainpay',purchase.plan_id,purchase.accepted_by,jsonb_build_object('lifetime_purchase_id',purchase.id,
    'instalment',instalment.sequence),p_provider_response) RETURNING id INTO payment_uuid;
  INSERT INTO public.invoices(organization_id,payment_transaction_id,invoice_number,amount,currency,status,paid_at)
  VALUES(purchase.organization_id,payment_uuid,'INV-'||p_reference,p_amount_kobo/100.0,'NGN','paid',paid);
  UPDATE public.lifetime_instalments SET paid_at=paid,payment_reference=p_reference,payment_method='zainpay'
    WHERE id=instalment.id;
  UPDATE public.lifetime_payment_checkouts SET status='paid',paid_at=paid WHERE reference=p_reference;
  PERFORM track_private.activate_paid_lifetime(purchase.id);
  RETURN jsonb_build_object('already_processed',false,'purchase_id',purchase.id,'payment_id',payment_uuid);
END $$;
REVOKE ALL ON FUNCTION public.finalize_lifetime_checkout(text,bigint,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.finalize_lifetime_checkout(text,bigint,jsonb) TO service_role;

CREATE FUNCTION public.record_lifetime_bank_transfer(p_instalment_id uuid,p_actor uuid,p_reference text,p_amount_kobo bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE instalment public.lifetime_instalments; purchase public.lifetime_purchases; payment_uuid uuid;
BEGIN
  IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=p_actor AND role='platform_owner' AND status='active')
    THEN RAISE EXCEPTION 'Platform owner required'; END IF;
  IF nullif(btrim(p_reference),'') IS NULL THEN RAISE EXCEPTION 'Bank reference required'; END IF;
  SELECT * INTO instalment FROM public.lifetime_instalments WHERE id=p_instalment_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Instalment not found'; END IF;
  SELECT * INTO purchase FROM public.lifetime_purchases WHERE id=instalment.purchase_id FOR UPDATE;
  SELECT * INTO instalment FROM public.lifetime_instalments WHERE id=p_instalment_id FOR UPDATE;
  IF instalment.paid_at IS NOT NULL OR purchase.status<>'pending' OR instalment.amount_kobo<>p_amount_kobo
    THEN RAISE EXCEPTION 'Instalment cannot be recorded'; END IF;
  IF EXISTS(SELECT 1 FROM public.lifetime_payment_checkouts WHERE instalment_id=p_instalment_id
    AND status='pending' AND mode='live') THEN
    RAISE EXCEPTION 'Verify pending Zainpay checkout before recording bank transfer'; END IF;
  INSERT INTO public.payment_transactions(organization_id,amount,currency,status,payment_method,reference,
    provider_reference,provider,plan_id,initiated_by,metadata)
  VALUES(purchase.organization_id,p_amount_kobo/100.0,'NGN','success','bank_transfer',p_reference,p_reference,
    'manual',purchase.plan_id,p_actor,jsonb_build_object('lifetime_purchase_id',purchase.id,'instalment',instalment.sequence))
  RETURNING id INTO payment_uuid;
  INSERT INTO public.invoices(organization_id,payment_transaction_id,invoice_number,amount,currency,status,paid_at)
  VALUES(purchase.organization_id,payment_uuid,'INV-'||p_reference,p_amount_kobo/100.0,'NGN','paid',statement_timestamp());
  UPDATE public.lifetime_instalments SET paid_at=statement_timestamp(),payment_reference=p_reference,
    payment_method='bank_transfer',recorded_by=p_actor WHERE id=p_instalment_id;
  PERFORM track_private.activate_paid_lifetime(purchase.id);
  RETURN jsonb_build_object('purchase_id',purchase.id);
END $$;
REVOKE ALL ON FUNCTION public.record_lifetime_bank_transfer(uuid,uuid,text,bigint) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.record_lifetime_bank_transfer(uuid,uuid,text,bigint) TO service_role;

CREATE FUNCTION public.admin_lifetime_purchase_status(p_purchase_id uuid,p_actor uuid,p_action text,p_reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE purchase public.lifetime_purchases; cfg public.lifetime_offer_settings;
BEGIN
  IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=p_actor AND role='platform_owner' AND status='active')
    THEN RAISE EXCEPTION 'Platform owner required'; END IF;
  IF nullif(btrim(p_reason),'') IS NULL THEN RAISE EXCEPTION 'Reason required'; END IF;
  SELECT * INTO cfg FROM public.lifetime_offer_settings WHERE id=true FOR UPDATE;
  SELECT * INTO purchase FROM public.lifetime_purchases WHERE id=p_purchase_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Purchase not found'; END IF;
  IF p_action='lapse' AND purchase.status='pending' THEN
    IF EXISTS(SELECT 1 FROM public.lifetime_instalments i JOIN public.lifetime_payment_checkouts c
      ON c.instalment_id=i.id WHERE i.purchase_id=p_purchase_id AND c.status='pending' AND c.mode='live')
      THEN RAISE EXCEPTION 'Verify pending Zainpay checkout before changing purchase status'; END IF;
    UPDATE public.lifetime_purchases SET status='lapsed' WHERE id=p_purchase_id;
  ELSIF p_action='cancel' AND purchase.status='pending' THEN
    IF EXISTS(SELECT 1 FROM public.lifetime_instalments i JOIN public.lifetime_payment_checkouts c
      ON c.instalment_id=i.id WHERE i.purchase_id=p_purchase_id AND c.status='pending' AND c.mode='live')
      THEN RAISE EXCEPTION 'Verify pending Zainpay checkout before changing purchase status'; END IF;
    UPDATE public.lifetime_purchases SET status='cancelled' WHERE id=p_purchase_id;
  ELSIF p_action='restore' AND purchase.status='lapsed' THEN
    IF (SELECT count(*) FROM public.lifetime_purchases WHERE status IN ('pending','active'))>=cfg.slot_cap
      THEN RAISE EXCEPTION 'Slot cap reached'; END IF;
    UPDATE public.lifetime_purchases SET status='pending' WHERE id=p_purchase_id;
  ELSE RAISE EXCEPTION 'Invalid status transition'; END IF;
  INSERT INTO public.audit_logs(organization_id,user_id,action,resource_type,resource_id,reason)
  VALUES(purchase.organization_id,p_actor,'ADMIN_OVERRIDE','lifetime_offer',purchase.id,p_reason);
  RETURN jsonb_build_object('purchase_id',purchase.id,'action',p_action);
END $$;
REVOKE ALL ON FUNCTION public.admin_lifetime_purchase_status(uuid,uuid,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.admin_lifetime_purchase_status(uuid,uuid,text,text) TO service_role;

CREATE FUNCTION public.set_lifetime_custom_deal(p_organization_id uuid,p_actor uuid,p_product_limit integer,
  p_price_kobo bigint,p_care_fee_kobo bigint,p_instalments integer,p_reason text)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE previous public.lifetime_custom_deals;
  merchant_state text;
BEGIN
  IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=p_actor AND role='platform_owner' AND status='active')
    THEN RAISE EXCEPTION 'Platform owner required'; END IF;
  IF nullif(btrim(p_reason),'') IS NULL THEN RAISE EXCEPTION 'Reason required'; END IF;
  IF NOT EXISTS(SELECT 1 FROM public.lifetime_offer_tiers WHERE product_limit=p_product_limit)
    OR p_price_kobo<=0 OR p_care_fee_kobo<=0 OR p_instalments NOT IN (1,2,4)
    THEN RAISE EXCEPTION 'Invalid custom deal'; END IF;
  SELECT lower(btrim(state)) INTO merchant_state FROM public.merchants WHERE organization_id=p_organization_id
    ORDER BY created_at DESC,id DESC LIMIT 1;
  IF merchant_state NOT IN ('kano','kaduna') OR merchant_state IS NULL
    OR (merchant_state='kano' AND p_instalments NOT IN (1,2))
    OR (merchant_state='kaduna' AND p_instalments NOT IN (1,4))
    THEN RAISE EXCEPTION 'Custom deal state or schedule is not eligible'; END IF;
  IF EXISTS(SELECT 1 FROM public.lifetime_purchases WHERE organization_id=p_organization_id AND status IN ('pending','active'))
    THEN RAISE EXCEPTION 'Existing purchase must be resolved first'; END IF;
  SELECT * INTO previous FROM public.lifetime_custom_deals WHERE organization_id=p_organization_id FOR UPDATE;
  INSERT INTO public.lifetime_custom_deals(organization_id,product_limit,price_kobo,care_fee_kobo,instalment_count,set_by)
  VALUES(p_organization_id,p_product_limit,p_price_kobo,p_care_fee_kobo,p_instalments,p_actor)
  ON CONFLICT (organization_id) DO UPDATE SET product_limit=EXCLUDED.product_limit,
    price_kobo=EXCLUDED.price_kobo,care_fee_kobo=EXCLUDED.care_fee_kobo,
    instalment_count=EXCLUDED.instalment_count,is_active=true,set_by=EXCLUDED.set_by,updated_at=now();
  INSERT INTO public.audit_logs(organization_id,user_id,action,resource_type,old_values,new_values,reason)
  VALUES(p_organization_id,p_actor,'SET_LIFETIME_CUSTOM_DEAL','lifetime_offer',
    CASE WHEN previous.organization_id IS NULL THEN NULL ELSE to_jsonb(previous) END,
    jsonb_build_object('product_limit',p_product_limit,'price_kobo',p_price_kobo,
      'care_fee_kobo',p_care_fee_kobo,'instalments',p_instalments),p_reason);
END $$;
REVOKE ALL ON FUNCTION public.set_lifetime_custom_deal(uuid,uuid,integer,bigint,bigint,integer,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.set_lifetime_custom_deal(uuid,uuid,integer,bigint,bigint,integer,text) TO service_role;

-- The existing notification cron calls this service-only generator. It records
-- overdue care but does not suspend any access or AI entitlement.
CREATE FUNCTION public.generate_lifetime_care_reminders() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE generated integer;
BEGIN
  UPDATE public.lifetime_purchases SET care_status=CASE
    WHEN care_due_at<=statement_timestamp() THEN 'overdue' ELSE 'due' END
  WHERE status='active' AND care_status IN ('not_due','due','overdue')
    AND care_due_at<=statement_timestamp()+interval '30 days'
    AND care_status IS DISTINCT FROM CASE WHEN care_due_at<=statement_timestamp() THEN 'overdue' ELSE 'due' END;
  WITH candidates AS (
    SELECT p.id,p.organization_id,p.care_due_at,p.care_fee_kobo,u.id AS user_id,
      CASE WHEN p.care_due_at<=statement_timestamp() THEN 'overdue'
        WHEN p.care_due_at<=statement_timestamp()+interval '1 day' THEN 'one_day'
        WHEN p.care_due_at<=statement_timestamp()+interval '7 days' THEN 'seven_days'
        ELSE 'thirty_days' END AS milestone
    FROM public.lifetime_purchases p JOIN public.users u ON u.organization_id=p.organization_id
      AND u.role='business_owner' AND u.status='active' AND u.email IS NOT NULL
    WHERE p.status='active' AND p.care_status<>'paid' AND p.care_due_at<=statement_timestamp()+interval '30 days'
  ), created AS (
    INSERT INTO public.notifications(organization_id,user_id,recipient_role,type,title,message,body,
      severity,entity_type,entity_id,dedupe_key,data)
    SELECT c.organization_id,c.user_id,'business_owner','subscription_ending',
      'Lifetime care fee reminder',
      'Your yearly Trackasuwa cloud and support fee of ₦' || (c.care_fee_kobo/100)::text ||
        ' is due on ' || to_char(c.care_due_at AT TIME ZONE 'Africa/Lagos','DD Mon YYYY') || '. Open billing for details.',
      'Your yearly Trackasuwa cloud and support fee of ₦' || (c.care_fee_kobo/100)::text ||
        ' is due on ' || to_char(c.care_due_at AT TIME ZONE 'Africa/Lagos','DD Mon YYYY') || '. Open billing for details.',
      'warning','organization',c.organization_id,
      'lifetime-care:' || c.id || ':' || c.care_due_at || ':' || c.milestone || ':' || c.user_id,
      jsonb_build_object('care_due_at',c.care_due_at,'milestone',c.milestone,'purchase_id',c.id)
    FROM candidates c
    ON CONFLICT (organization_id,dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
    RETURNING id,organization_id
  ), queued AS (
    INSERT INTO public.notification_delivery_outbox(notification_id,organization_id,channel)
    SELECT id,organization_id,'email' FROM created
    ON CONFLICT (notification_id,channel) DO NOTHING RETURNING id
  ) SELECT count(*) INTO generated FROM queued;
  RETURN generated;
END $$;
REVOKE ALL ON FUNCTION public.generate_lifetime_care_reminders() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.generate_lifetime_care_reminders() TO service_role;

COMMIT;
