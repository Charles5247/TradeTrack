-- A half-yard SKU stores each 0.5 yard as one integer ledger unit.
-- Existing yard products and their stock history are unchanged.
BEGIN;
DO $$
DECLARE existing record;
BEGIN
  FOR existing IN SELECT conname FROM pg_constraint
    WHERE conrelid='public.products'::regclass AND contype='c'
      AND conname IN ('products_stock_unit_check','products_stock_unit_supported')
  LOOP
    EXECUTE format('ALTER TABLE public.products DROP CONSTRAINT %I', existing.conname);
  END LOOP;
  ALTER TABLE public.products ADD CONSTRAINT products_stock_unit_supported
    CHECK (stock_unit IN ('piece','pair','pack','carton','bag','g','kg','mL','L','cm','m','yard','half-yard','bale','bundle','roll','dozen','set','tablet','bottle','vial'));
END $$;
COMMIT;
