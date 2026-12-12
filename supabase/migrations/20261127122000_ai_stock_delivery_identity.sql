BEGIN;

ALTER TABLE public.ai_stock_review_selections
  ADD COLUMN delivery_reference text CHECK (char_length(delivery_reference) BETWEEN 1 AND 120 AND delivery_reference !~ '[[:cntrl:]]'),
  ADD COLUMN distinct_delivery boolean NOT NULL DEFAULT false CHECK (NOT distinct_delivery OR delivery_reference IS NOT NULL);

-- Keys are transactionally claimed by the first stock effect, independently
-- of job-facing source retention. A source key signals a possible duplicate;
-- only a merchant-confirmed delivery reference identifies a distinct delivery.
CREATE TABLE track_private.ai_stock_delivery_keys (
  organization_id uuid NOT NULL REFERENCES public.organizations(id),
  delivery_key text NOT NULL CHECK (delivery_key ~ '^(source|reference):[a-f0-9]{64}$'),
  job_id uuid NOT NULL REFERENCES public.ai_jobs(id),
  PRIMARY KEY (organization_id, delivery_key)
);
ALTER TABLE track_private.ai_stock_delivery_keys ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON track_private.ai_stock_delivery_keys FROM PUBLIC, anon, authenticated;

CREATE INDEX ai_stock_delivery_source_lookup ON public.ai_jobs (organization_id, source_hash)
  WHERE kind='inventory' AND source_hash IS NOT NULL;
CREATE INDEX ai_stock_delivery_pending_reference ON public.ai_stock_review_selections (organization_id, lower(delivery_reference))
  WHERE approval_id IS NOT NULL AND delivery_reference IS NOT NULL;

CREATE FUNCTION track_private.stock_review_reference_key(p_reference text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SET search_path = '' AS $$
  SELECT 'reference:' || encode(sha256(convert_to(lower(p_reference),'UTF8')),'hex')
$$;

CREATE FUNCTION track_private.stock_review_bound_reference(p_job_id uuid) RETURNS text
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT s.delivery_reference
  FROM public.ai_stock_receipts r JOIN public.ai_stock_review_selections s ON s.approval_id=r.approval_id
  WHERE r.job_id=p_job_id AND s.delivery_reference IS NOT NULL
  LIMIT 1
$$;

CREATE FUNCTION track_private.stock_review_has_pending_effects(p_selection public.ai_stock_review_selections) RETURNS boolean
LANGUAGE sql VOLATILE SET search_path = '' AS $$
  SELECT p_selection.approval_id IS NOT NULL AND p_selection.expires_at>clock_timestamp()
    AND EXISTS (SELECT 1 FROM public.ai_jobs j WHERE j.id=p_selection.job_id AND j.review_closed_at IS NULL)
    AND p_selection.revision=(SELECT max(r.revision) FROM public.ai_stock_review_revisions r WHERE r.job_id=p_selection.job_id)
    AND EXISTS (SELECT 1 FROM unnest(p_selection.row_indices) n WHERE NOT (p_selection.outcomes ? n::text))
$$;

CREATE FUNCTION track_private.stock_review_delivery_issue(p_job public.ai_jobs,p_reference text,p_distinct_delivery boolean) RETURNS text
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE bound_reference text := track_private.stock_review_bound_reference(p_job.id);
BEGIN
  IF bound_reference IS NOT NULL AND lower(bound_reference) IS DISTINCT FROM lower(p_reference) THEN
    RETURN 'DELIVERY_REFERENCE_CHANGED';
  END IF;
  IF p_reference IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM track_private.ai_stock_delivery_keys k WHERE k.organization_id=p_job.organization_id
      AND k.delivery_key=track_private.stock_review_reference_key(p_reference) AND k.job_id<>p_job.id)
      OR EXISTS (SELECT 1 FROM public.ai_stock_review_selections s WHERE s.organization_id=p_job.organization_id
        AND s.job_id<>p_job.id AND s.approval_id IS NOT NULL AND lower(s.delivery_reference)=lower(p_reference)
        AND track_private.stock_review_has_pending_effects(s)) THEN
      RETURN 'DELIVERY_ALREADY_RECEIVED';
    END IF;
  END IF;
  IF p_job.source_hash IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM public.ai_stock_receipts r WHERE r.job_id=p_job.id)
    AND EXISTS (SELECT 1 FROM public.ai_jobs j WHERE j.organization_id=p_job.organization_id
      AND j.kind='inventory' AND j.source_hash=p_job.source_hash AND j.id<>p_job.id
      AND (EXISTS (SELECT 1 FROM public.ai_stock_receipts r WHERE r.job_id=j.id)
        OR EXISTS (SELECT 1 FROM public.ai_stock_review_selections s WHERE s.job_id=j.id
          AND track_private.stock_review_has_pending_effects(s)))) THEN
    IF p_reference IS NULL THEN RETURN 'DELIVERY_REFERENCE_REQUIRED'; END IF;
    IF p_distinct_delivery IS DISTINCT FROM true THEN RETURN 'DELIVERY_DISTINCT_CONFIRMATION_REQUIRED'; END IF;
  END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION track_private.stock_review_delivery_message(p_issue text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SET search_path = '' AS $$
  SELECT CASE p_issue
    WHEN 'DELIVERY_REFERENCE_CHANGED' THEN 'Use the original delivery reference to receive the remaining items in this review.'
    WHEN 'DELIVERY_ALREADY_RECEIVED' THEN 'This delivery reference is already in use. Check the original review or receipt before receiving stock.'
    WHEN 'DELIVERY_REFERENCE_REQUIRED' THEN 'These source contents match another review with an approval or receipt. Check the original before continuing. If this is a different delivery, enter its own delivery reference.'
    WHEN 'DELIVERY_DISTINCT_CONFIRMATION_REQUIRED' THEN 'These source contents match another review with an approval or receipt. Confirm this is a different physical delivery before using its own delivery reference.'
  END
$$;

CREATE FUNCTION track_private.stock_review_claim_delivery(p_job public.ai_jobs,p_reference text) RETURNS text
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE key_owner uuid; reference_key text := track_private.stock_review_reference_key(p_reference);
BEGIN
  IF p_job.source_hash IS NOT NULL THEN
    INSERT INTO track_private.ai_stock_delivery_keys(organization_id,delivery_key,job_id)
      VALUES(p_job.organization_id,'source:' || p_job.source_hash,p_job.id) ON CONFLICT DO NOTHING;
    IF p_reference IS NULL AND NOT EXISTS (SELECT 1 FROM public.ai_stock_receipts r WHERE r.job_id=p_job.id) THEN
      SELECT k.job_id INTO key_owner FROM track_private.ai_stock_delivery_keys k
      WHERE k.organization_id=p_job.organization_id AND k.delivery_key='source:' || p_job.source_hash;
      IF key_owner IS DISTINCT FROM p_job.id THEN RETURN 'DELIVERY_REFERENCE_REQUIRED'; END IF;
    END IF;
  END IF;
  IF reference_key IS NOT NULL THEN
    INSERT INTO track_private.ai_stock_delivery_keys(organization_id,delivery_key,job_id)
      VALUES(p_job.organization_id,reference_key,p_job.id) ON CONFLICT DO NOTHING;
    SELECT k.job_id INTO key_owner FROM track_private.ai_stock_delivery_keys k
    WHERE k.organization_id=p_job.organization_id AND k.delivery_key=reference_key;
    IF key_owner IS DISTINCT FROM p_job.id THEN RETURN 'DELIVERY_ALREADY_RECEIVED'; END IF;
  END IF;
  RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION track_private.stock_review_reference_key(text),
  track_private.stock_review_bound_reference(uuid),
  track_private.stock_review_has_pending_effects(public.ai_stock_review_selections),
  track_private.stock_review_delivery_issue(public.ai_jobs,text,boolean),
  track_private.stock_review_delivery_message(text),
  track_private.stock_review_claim_delivery(public.ai_jobs,text)
FROM PUBLIC, anon, authenticated;


CREATE FUNCTION public.preview_ai_stock_selection(p_job_id uuid,p_revision integer,p_row_indices integer[],p_physical_received boolean,p_delivery_reference text,p_distinct_delivery boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE job public.ai_jobs; reviewed public.ai_stock_review_revisions; selected integer[]; selected_row_index integer;
  selection_id uuid := gen_random_uuid(); snapshot jsonb; groups jsonb := '[]'; dependencies jsonb := '{}'; rows jsonb := '{}';
  expires timestamptz; digest text; ttl text; delivery_reference text; delivery_issue text;
BEGIN
  job := track_private.stock_review_job(p_job_id,true);
  SELECT * INTO reviewed FROM public.ai_stock_review_revisions WHERE job_id=job.id ORDER BY revision DESC LIMIT 1;
  IF reviewed.revision IS DISTINCT FROM p_revision THEN RAISE EXCEPTION 'REVISION_CONFLICT: Reload the saved review'; END IF;
  IF p_physical_received IS DISTINCT FROM true OR cardinality(p_row_indices) IS NULL OR cardinality(p_row_indices)<1
    OR EXISTS(SELECT 1 FROM unnest(p_row_indices) v WHERE v IS NULL OR v<0 OR v>=jsonb_array_length(reviewed.rows))
    OR cardinality(p_row_indices)<>(SELECT count(DISTINCT v) FROM unnest(p_row_indices) v) THEN
    RAISE EXCEPTION 'REVIEW_NOT_READY: Select exact source rows and confirm the goods arrived';
  END IF;
  IF p_delivery_reference IS NOT NULL AND (p_delivery_reference ~ '[[:cntrl:]]'
    OR char_length(btrim(p_delivery_reference)) NOT BETWEEN 1 AND 120) THEN
    RAISE EXCEPTION 'DELIVERY_REFERENCE_INVALID: Enter the delivery reference on one line using up to 120 characters';
  END IF;
  delivery_reference := COALESCE(NULLIF(btrim(regexp_replace(p_delivery_reference,'[[:space:]]+',' ','g')),''),
    track_private.stock_review_bound_reference(job.id));
  IF (p_delivery_reference IS NOT NULL AND delivery_reference IS NULL)
    OR (p_distinct_delivery IS TRUE AND (p_delivery_reference IS NULL OR delivery_reference IS NULL)) THEN
    RAISE EXCEPTION 'DELIVERY_REFERENCE_INVALID: Enter a delivery reference';
  END IF;
  delivery_issue := track_private.stock_review_delivery_issue(job,delivery_reference,p_distinct_delivery);
  IF delivery_issue IS NOT NULL THEN
    RAISE EXCEPTION '%: %',delivery_issue,track_private.stock_review_delivery_message(delivery_issue);
  END IF;
  SELECT array_agg(v ORDER BY v) INTO selected FROM unnest(p_row_indices) v;
  SELECT CASE WHEN settings ? 'ai_stock_review_ttl_seconds'
    THEN settings->>'ai_stock_review_ttl_seconds' ELSE '600' END
    INTO ttl FROM public.organizations WHERE id=job.organization_id;
  IF ttl IS NULL OR ttl !~ '^\d{1,4}$' OR ttl::integer NOT BETWEEN 60 AND 3600 THEN
    RAISE EXCEPTION 'APPROVAL_POLICY_NOT_CONFIGURED: Configure an approved review expiry before applying stock';
  END IF;
  FOREACH selected_row_index IN ARRAY selected LOOP
    IF EXISTS(SELECT 1 FROM public.ai_stock_receipts receipt WHERE receipt.job_id=job.id AND receipt.row_index=selected_row_index) THEN
      RAISE EXCEPTION 'ALREADY_COMPLETED: This source row already has a receipt';
    END IF;
    IF reviewed.rows->selected_row_index->>'mode'='existing' AND EXISTS(
      SELECT 1 FROM jsonb_array_elements(reviewed.rows) r WHERE r->>'mode'='existing'
        AND r->>'product_id'=reviewed.rows->selected_row_index->>'product_id' AND (r->>'row_index')::integer<>selected_row_index) THEN
      RAISE EXCEPTION 'DUPLICATE_PRODUCT_ROWS: Clarify repeated product lines before receiving';
    END IF;
    IF reviewed.rows->selected_row_index->>'mode'='existing' AND EXISTS(SELECT 1 FROM public.ai_stock_receipts receipt
      WHERE receipt.job_id=job.id AND receipt.product_id=(reviewed.rows->selected_row_index->>'product_id')::uuid) THEN
      RAISE EXCEPTION 'DUPLICATE_PRODUCT_ROWS: This product was already received from another source row';
    END IF;
    snapshot := track_private.stock_review_group(job,reviewed.rows->selected_row_index,selection_id);
    groups := groups || jsonb_build_array(snapshot->'group');
    dependencies := dependencies || jsonb_build_object(selected_row_index::text,snapshot->'dependencies');
    rows := rows || jsonb_build_object(selected_row_index::text,reviewed.rows->selected_row_index);
  END LOOP;
  expires := clock_timestamp()+make_interval(secs=>ttl::integer);
  digest := encode(sha256(convert_to(jsonb_build_object('policy',2,'job',job.id,'organization',job.organization_id,
    'owner',job.user_id,'selection',selection_id,'revision',reviewed.revision,'source_hash',job.source_hash,'delivery_reference',delivery_reference,
    'distinct_delivery',p_distinct_delivery IS TRUE,
    'expires_at',expires,'rows',rows,'groups',groups,'dependencies',dependencies)::text,'UTF8')),'hex');
  INSERT INTO public.ai_stock_review_selections(id,job_id,revision,organization_id,owner_id,row_indices,rows,groups,dependencies,review_digest,expires_at,delivery_reference,distinct_delivery)
    VALUES(selection_id,job.id,reviewed.revision,job.organization_id,job.user_id,selected,rows,groups,dependencies,digest,expires,delivery_reference,p_distinct_delivery IS TRUE);
  RETURN jsonb_build_object('selection_id',selection_id,'revision',reviewed.revision,'review_digest',digest,'expires_at',expires,'groups',groups)
    || jsonb_strip_nulls(jsonb_build_object('delivery_reference',delivery_reference,'distinct_delivery',CASE WHEN p_distinct_delivery IS TRUE THEN true END));
END $$;

-- Preserve the earlier RPC arguments and response contracts for callers
-- that cannot assert a distinct physical delivery.
CREATE FUNCTION public.preview_ai_stock_selection(p_job_id uuid,p_revision integer,p_row_indices integer[],p_physical_received boolean,p_delivery_reference text)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  SELECT public.preview_ai_stock_selection(p_job_id,p_revision,p_row_indices,p_physical_received,p_delivery_reference,false) - 'distinct_delivery'
$$;

CREATE OR REPLACE FUNCTION public.preview_ai_stock_selection(p_job_id uuid,p_revision integer,p_row_indices integer[],p_physical_received boolean)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  SELECT public.preview_ai_stock_selection(p_job_id,p_revision,p_row_indices,p_physical_received,NULL::text,false) - ARRAY['delivery_reference','distinct_delivery']
$$;

CREATE OR REPLACE FUNCTION public.approve_ai_stock_selection(p_job_id uuid,p_selection_id uuid,p_revision integer,p_review_digest text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE job public.ai_jobs; selected public.ai_stock_review_selections; latest integer; delivery_issue text;
BEGIN
  job := track_private.stock_review_job(p_job_id,true);
  SELECT * INTO selected FROM public.ai_stock_review_selections WHERE id=p_selection_id AND job_id=job.id FOR UPDATE;
  IF selected.id IS NULL THEN RAISE EXCEPTION 'STOCK_REVIEW_NOT_FOUND: Selection not found'; END IF;
  IF selected.revision IS DISTINCT FROM p_revision OR selected.review_digest IS DISTINCT FROM p_review_digest THEN
    RAISE EXCEPTION 'SELECTION_MISMATCH: Review the exact server selection';
  END IF;
  SELECT max(revision) INTO latest FROM public.ai_stock_review_revisions WHERE job_id=job.id;
  IF latest<>selected.revision THEN RAISE EXCEPTION 'REVISION_CONFLICT: Review changed before approval'; END IF;
  IF clock_timestamp()>=selected.expires_at THEN RAISE EXCEPTION 'APPROVAL_EXPIRED: Prepare a fresh review'; END IF;
  IF selected.approval_id IS NULL THEN
    delivery_issue := track_private.stock_review_delivery_issue(job,selected.delivery_reference,selected.distinct_delivery);
    IF delivery_issue IS NOT NULL THEN
      RAISE EXCEPTION '%: %',delivery_issue,track_private.stock_review_delivery_message(delivery_issue);
    END IF;
    UPDATE public.ai_stock_review_selections SET approval_id=gen_random_uuid(),approved_by=job.user_id,approved_at=clock_timestamp()
      WHERE id=selected.id RETURNING * INTO selected;
    INSERT INTO public.audit_logs(organization_id,user_id,action,resource_type,resource_id,new_values,correlation_id)
      VALUES(job.organization_id,job.user_id,'AI_APPROVAL','ai_stock_review_selections',selected.id,
        jsonb_build_object('approval_id',selected.approval_id,'revision',selected.revision,'row_indices',selected.row_indices,'review_digest',selected.review_digest),job.id);
  END IF;
  RETURN jsonb_build_object('approval_id',selected.approval_id,'selection_id',selected.id,'revision',selected.revision,
    'review_digest',selected.review_digest,'row_indices',selected.row_indices,'approved_at',selected.approved_at,'expires_at',selected.expires_at);
END $$;

CREATE OR REPLACE FUNCTION public.execute_ai_stock_selection_row(p_job_id uuid,p_approval_id uuid,p_row_index integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE job public.ai_jobs; selected public.ai_stock_review_selections; effect jsonb; snapshot jsonb; result jsonb;
  latest integer; product_id uuid; average_cost numeric; actor public.users; business_message text; delivery_issue text;
BEGIN
  job := track_private.stock_review_job(p_job_id,false,true);
  SELECT * INTO selected FROM public.ai_stock_review_selections WHERE job_id=job.id AND approval_id=p_approval_id FOR UPDATE;
  IF selected.id IS NULL OR p_row_index IS NULL OR NOT(p_row_index=ANY(selected.row_indices)) THEN
    RAISE EXCEPTION 'STOCK_REVIEW_NOT_FOUND: Approved operation not found';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(job.id::text || ':' || p_row_index::text,0));
  IF selected.outcomes ? p_row_index::text THEN RETURN selected.outcomes->p_row_index::text; END IF;
  result := track_private.stock_review_completed(selected,p_row_index);
  IF result IS NOT NULL THEN RETURN track_private.stock_review_record_outcome(selected.id,p_row_index,result); END IF;
  SELECT max(revision) INTO latest FROM public.ai_stock_review_revisions WHERE job_id=job.id;
  IF latest<>selected.revision OR job.review_closed_at IS NOT NULL THEN
    RETURN track_private.stock_review_no_effect(selected,p_row_index,'STALE_REVISION','The review changed. Review and approve this row again.');
  END IF;
  IF clock_timestamp()>=selected.expires_at THEN
    RETURN track_private.stock_review_no_effect(selected,p_row_index,'APPROVAL_EXPIRED','This approval expired before stock was applied. Prepare a fresh review.');
  END IF;
  -- Permission failures remain errors, never inferred no-effect outcomes.
  actor := track_private.stock_review_actor(true);
  delivery_issue := track_private.stock_review_delivery_issue(job,selected.delivery_reference,selected.distinct_delivery);
  IF delivery_issue IS NOT NULL THEN
    RETURN track_private.stock_review_no_effect(selected,p_row_index,delivery_issue,track_private.stock_review_delivery_message(delivery_issue));
  END IF;
  SELECT value INTO effect FROM jsonb_array_elements(selected.groups) WHERE (value->>'row_index')::integer=p_row_index;
  BEGIN
    snapshot := track_private.stock_review_group(job,selected.rows->p_row_index::text,selected.id);
  EXCEPTION WHEN raise_exception THEN
    IF EXISTS(SELECT 1 FROM public.ai_stock_receipts WHERE job_id=job.id AND row_index=p_row_index) THEN RAISE; END IF;
    RETURN track_private.stock_review_no_effect(selected,p_row_index,'STALE_DEPENDENCIES','A reviewed product or location is no longer ready. Review it again.');
  END;
  IF snapshot->'dependencies' IS DISTINCT FROM selected.dependencies->p_row_index::text
    OR snapshot->'group' IS DISTINCT FROM effect THEN
    RETURN track_private.stock_review_no_effect(selected,p_row_index,'STALE_DEPENDENCIES','Stock, product, cost or location changed. Review the current facts.',
      jsonb_build_array(jsonb_build_object('field','dependencies','reviewed',selected.dependencies->p_row_index::text,'current',snapshot->'dependencies')));
  END IF;
  -- Check a fresh wall clock after every potentially blocking business lock.
  IF clock_timestamp()>=selected.expires_at THEN
    RETURN track_private.stock_review_no_effect(selected,p_row_index,'APPROVAL_EXPIRED','This approval expired while waiting. Prepare a fresh review.');
  END IF;
  actor := track_private.stock_review_actor(true);
  BEGIN
    delivery_issue := track_private.stock_review_claim_delivery(job,selected.delivery_reference);
    IF delivery_issue IS NOT NULL THEN RAISE EXCEPTION '%',delivery_issue; END IF;
    IF effect->>'mode'='new' THEN
      product_id := track_private.apply_ai_new_product_receipt_base(job.id,p_row_index,
        selected.rows->p_row_index::text->>'name',selected.rows->p_row_index::text->>'sku',effect->>'stock_unit',
        (effect->>'selling_price_minor')::numeric/100,(effect->>'warehouse_id')::uuid,(effect->>'quantity')::integer,(effect->>'unit_cost_minor')::numeric/100);
      SELECT r.average_cost INTO average_cost FROM public.ai_stock_receipts r WHERE r.job_id=job.id AND r.row_index=p_row_index;
    ELSE
      product_id := (effect->>'product_id')::uuid;
      average_cost := track_private.apply_ai_stock_receipt_base(job.id,p_row_index,product_id,
        (effect->>'warehouse_id')::uuid,(effect->>'quantity')::integer,(effect->>'unit_cost_minor')::numeric/100);
    END IF;
    -- No statement following this check may wait for unrelated business locks.
    -- Audit/ledger locks are acquired by the domain write; expiry here rolls the
    -- entire group back before a terminal no-effect result is recorded outside.
    IF clock_timestamp()>=selected.expires_at THEN RAISE EXCEPTION 'STOCK_APPROVAL_EXPIRED_DURING_EXECUTION'; END IF;
    actor := track_private.stock_review_actor(true);
    UPDATE public.ai_stock_receipts SET review_revision=selected.revision,approval_id=selected.approval_id,
      operation_id=(effect->>'operation_id')::uuid,review_digest=selected.review_digest WHERE job_id=job.id AND row_index=p_row_index;
  EXCEPTION WHEN raise_exception OR check_violation OR unique_violation OR numeric_value_out_of_range THEN
    GET STACKED DIAGNOSTICS business_message=MESSAGE_TEXT;
    -- The subtransaction has rolled back both product and receipt. Check the
    -- authoritative ledger under the original job lock before claiming no effect.
    IF EXISTS(SELECT 1 FROM public.ai_stock_receipts WHERE job_id=job.id AND row_index=p_row_index) THEN RAISE; END IF;
    IF business_message IN ('DELIVERY_REFERENCE_REQUIRED','DELIVERY_ALREADY_RECEIVED') THEN
      RETURN track_private.stock_review_no_effect(selected,p_row_index,business_message,track_private.stock_review_delivery_message(business_message));
    END IF;
    IF business_message='STOCK_APPROVAL_EXPIRED_DURING_EXECUTION' THEN
      RETURN track_private.stock_review_no_effect(selected,p_row_index,'APPROVAL_EXPIRED','Approval expired before the group completed. Stock was not applied.');
    END IF;
    RETURN track_private.stock_review_no_effect(selected,p_row_index,'BUSINESS_RULE_REJECTED','The business operation rejected this group. Review current stock, product details and plan limits.');
  END;
  result := jsonb_build_object('status','completed','row_index',p_row_index,'operation_id',effect->'operation_id',
    'receipt_id',effect->'receipt_id','product_id',product_id,'average_cost',average_cost);
  RETURN track_private.stock_review_record_outcome(selected.id,p_row_index,result);
END $$;

REVOKE ALL ON FUNCTION public.preview_ai_stock_selection(uuid,integer,integer[],boolean,text),
  public.preview_ai_stock_selection(uuid,integer,integer[],boolean,text,boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.preview_ai_stock_selection(uuid,integer,integer[],boolean,text),
  public.preview_ai_stock_selection(uuid,integer,integer[],boolean,text,boolean) TO authenticated;

COMMIT;
