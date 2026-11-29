-- Tighten future grants without rewriting cash already earned. The engine
-- treats an existing kyc_verified award as the same first milestone, so a
-- campaign update cannot pay the same friend twice.
UPDATE public.reward_campaigns SET referral_milestones = (
  SELECT jsonb_agg(CASE WHEN milestone->>'key' = 'kyc_verified'
    THEN milestone || '{"key":"verified_active_friend","label":"Friend passed KYC and made a confirmed booking or completed a delivery trip"}'::jsonb
    ELSE milestone END)
  FROM jsonb_array_elements(referral_milestones) AS milestone
), updated_at = now()
WHERE currency = 'NGN' AND status IN ('active','draft')
  AND referral_milestones @> '[{"key":"kyc_verified"}]'::jsonb;
