BEGIN;
ALTER TABLE public.reward_campaigns
 ADD COLUMN IF NOT EXISTS welcome_budget_total numeric(14,2) CHECK(welcome_budget_total>=0),
 ADD COLUMN IF NOT EXISTS referral_budget_total numeric(14,2) CHECK(referral_budget_total>=0),
 ADD COLUMN IF NOT EXISTS welcome_max_users integer CHECK(welcome_max_users>0),
 ADD COLUMN IF NOT EXISTS eligible_kyc_from timestamptz;
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS kyc_verified_at timestamptz;
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='profiles' AND column_name='first_kyc_approved_at') THEN
  ALTER TABLE public.profiles ADD COLUMN first_kyc_approved_at timestamptz;
  UPDATE public.profiles SET first_kyc_approved_at=kyc_verified_at
   WHERE kyc_verified_at IS NOT NULL AND kyc_status::text IN ('approved','verified','completed');
 END IF;
END $$;
CREATE OR REPLACE FUNCTION public.preserve_first_kyc_approval() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='UPDATE' AND OLD.first_kyc_approved_at IS NOT NULL THEN
  NEW.first_kyc_approved_at=OLD.first_kyc_approved_at;
 ELSIF NEW.kyc_status::text IN ('approved','verified','completed') THEN
  IF TG_OP='INSERT' THEN
   NEW.first_kyc_approved_at=COALESCE(NEW.first_kyc_approved_at,NEW.kyc_verified_at,now());
  ELSIF OLD.kyc_status::text IN ('approved','verified','completed') THEN
   NEW.first_kyc_approved_at=COALESCE(OLD.first_kyc_approved_at,OLD.kyc_verified_at);
  ELSE
   NEW.first_kyc_approved_at=COALESCE(OLD.first_kyc_approved_at,NEW.kyc_verified_at,now());
  END IF;
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS preserve_first_kyc_approval ON public.profiles;
CREATE TRIGGER preserve_first_kyc_approval BEFORE INSERT OR UPDATE ON public.profiles
 FOR EACH ROW EXECUTE FUNCTION public.preserve_first_kyc_approval();
COMMIT;
