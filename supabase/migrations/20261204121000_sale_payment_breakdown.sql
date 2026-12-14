-- Older split sales have no tender details. NULL means unknown, not zero.
ALTER TABLE public.sales ADD COLUMN payment_breakdown jsonb;
ALTER TABLE public.sales ADD CONSTRAINT sales_payment_breakdown_valid CHECK (
  payment_breakdown IS NULL OR (
    payment_method = 'split'
    AND jsonb_typeof(payment_breakdown) = 'object'
    AND payment_breakdown - 'cash' - 'transfer' - 'pos_terminal' = '{}'::jsonb
    AND jsonb_typeof(COALESCE(payment_breakdown->'cash', '0'::jsonb)) = 'number'
    AND jsonb_typeof(COALESCE(payment_breakdown->'transfer', '0'::jsonb)) = 'number'
    AND jsonb_typeof(COALESCE(payment_breakdown->'pos_terminal', '0'::jsonb)) = 'number'
    AND COALESCE((payment_breakdown->>'cash')::numeric, 0) >= 0
    AND COALESCE((payment_breakdown->>'transfer')::numeric, 0) >= 0
    AND COALESCE((payment_breakdown->>'pos_terminal')::numeric, 0) >= 0
    AND COALESCE((payment_breakdown->>'cash')::numeric, 0) * 100 = round(COALESCE((payment_breakdown->>'cash')::numeric, 0) * 100)
    AND COALESCE((payment_breakdown->>'transfer')::numeric, 0) * 100 = round(COALESCE((payment_breakdown->>'transfer')::numeric, 0) * 100)
    AND COALESCE((payment_breakdown->>'pos_terminal')::numeric, 0) * 100 = round(COALESCE((payment_breakdown->>'pos_terminal')::numeric, 0) * 100)
    AND COALESCE((payment_breakdown->>'cash')::numeric, 0)
      + COALESCE((payment_breakdown->>'transfer')::numeric, 0)
      + COALESCE((payment_breakdown->>'pos_terminal')::numeric, 0)
      = amount_paid - COALESCE(change_amount, 0)
  )
);
