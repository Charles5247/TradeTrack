-- The private poster is informational. Its split option has a recurring monthly
-- obligation that the current lifetime checkout cannot collect or enforce.
BEGIN;

CREATE TABLE public.lifetime_private_posters (
  organization_id uuid PRIMARY KEY REFERENCES public.organizations(id) ON DELETE CASCADE,
  split_initial_kobo bigint NOT NULL CHECK (split_initial_kobo > 0),
  split_monthly_kobo bigint NOT NULL CHECK (split_monthly_kobo > 0),
  split_product_limit integer NOT NULL CHECK (split_product_limit > 0),
  full_initial_kobo bigint NOT NULL CHECK (full_initial_kobo > 0),
  full_instalments integer NOT NULL CHECK (full_instalments BETWEEN 1 AND 12),
  full_product_limit integer NOT NULL CHECK (full_product_limit > 0),
  full_yearly_care_kobo bigint NOT NULL CHECK (full_yearly_care_kobo > 0),
  closes_at timestamptz NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.lifetime_private_posters ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.lifetime_private_posters FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.lifetime_private_posters TO service_role;

DO $$
DECLARE merchant_id uuid;
BEGIN
  SELECT id INTO merchant_id FROM public.organizations
  WHERE lower(btrim(name)) = 'marvellous san general enterprise';
  IF merchant_id IS NULL OR (SELECT count(*) FROM public.organizations
      WHERE lower(btrim(name)) = 'marvellous san general enterprise') <> 1 THEN
    RAISE EXCEPTION 'Marvellous San identity is absent or ambiguous';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.private_subscription_offers
      WHERE organization_id = merchant_id AND is_active AND monthly_price = 45000) THEN
    RAISE EXCEPTION 'Marvellous San monthly private offer differs from the approved poster';
  END IF;
  INSERT INTO public.lifetime_private_posters (
    organization_id,split_initial_kobo,split_monthly_kobo,split_product_limit,
    full_initial_kobo,full_instalments,full_product_limit,full_yearly_care_kobo,closes_at)
  VALUES (merchant_id,20000000,2000000,500,120000000,4,1500,6000000,
    '2027-01-12 00:00:00+01'::timestamptz)
  ON CONFLICT (organization_id) DO NOTHING;
  IF NOT EXISTS (SELECT 1 FROM public.lifetime_private_posters
      WHERE organization_id=merchant_id AND split_initial_kobo=20000000
      AND split_monthly_kobo=2000000 AND split_product_limit=500
      AND full_initial_kobo=120000000 AND full_instalments=4
      AND full_product_limit=1500 AND full_yearly_care_kobo=6000000
      AND closes_at='2027-01-12 00:00:00+01'::timestamptz AND is_active) THEN
    RAISE EXCEPTION 'Existing Marvellous San poster differs; inspect before applying';
  END IF;
END $$;

COMMIT;
