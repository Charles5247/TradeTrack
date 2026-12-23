BEGIN;

ALTER TABLE public.merchants
  ADD COLUMN IF NOT EXISTS state_confirmed_at timestamptz;

COMMENT ON COLUMN public.merchants.state_confirmed_at IS
  'Business owner confirmation timestamp for merchant state; NULL requires a one-time location prompt.';

COMMIT;
