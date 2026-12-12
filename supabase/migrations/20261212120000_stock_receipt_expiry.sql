-- Record the expiry of a received delivery without claiming that ordinary
-- product stock is already allocated by batch at checkout.
BEGIN;

ALTER TABLE public.product_cost_history
  ADD COLUMN expiry_date date,
  ADD COLUMN batch_number text;

ALTER TABLE public.product_cost_history
  ADD CONSTRAINT product_cost_history_batch_number_length
  CHECK (batch_number IS NULL OR length(btrim(batch_number)) BETWEEN 1 AND 100);

CREATE INDEX product_cost_history_expiry
  ON public.product_cost_history (organization_id, expiry_date, product_id)
  WHERE expiry_date IS NOT NULL;

CREATE FUNCTION public.receive_expiring_stock_at_cost(
  p_receipt_id uuid, p_product_id uuid, p_warehouse_id uuid,
  p_quantity integer, p_unit_cost numeric, p_expiry_date date,
  p_batch_number text DEFAULT NULL, p_notes text DEFAULT NULL
) RETURNS numeric
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  result numeric;
  receipt public.product_cost_history;
BEGIN
  IF p_expiry_date IS NULL OR p_receipt_id IS NULL OR
     (p_batch_number IS NOT NULL AND length(btrim(p_batch_number)) NOT BETWEEN 1 AND 100) THEN
    RAISE EXCEPTION 'Valid receipt and expiry details are required';
  END IF;
  -- The existing receipt RPC validates actor, tenant, quantity and cost,
  -- serializes retries by receipt ID, and records stock and cost atomically.
  result := public.receive_stock_at_cost(
    p_receipt_id, p_product_id, p_warehouse_id, p_quantity, p_unit_cost, p_notes);
  SELECT * INTO receipt FROM public.product_cost_history
    WHERE source_id = p_receipt_id AND source_type = 'stock_receipt' FOR UPDATE;
  IF receipt.id IS NULL THEN RAISE EXCEPTION 'Stock receipt history is missing'; END IF;
  IF receipt.expiry_date IS NOT NULL AND
     (receipt.expiry_date <> p_expiry_date OR receipt.batch_number IS DISTINCT FROM nullif(btrim(p_batch_number), '')) THEN
    RAISE EXCEPTION 'Receipt ID was already used with different expiry details';
  END IF;
  IF receipt.expiry_date IS NULL THEN
    UPDATE public.product_cost_history SET
      expiry_date = p_expiry_date,
      batch_number = nullif(btrim(p_batch_number), '')
    WHERE id = receipt.id;
  END IF;
  RETURN result;
END $$;

REVOKE ALL ON FUNCTION public.receive_expiring_stock_at_cost(uuid,uuid,uuid,integer,numeric,date,text,text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.receive_expiring_stock_at_cost(uuid,uuid,uuid,integer,numeric,date,text,text)
  TO authenticated;

COMMIT;
