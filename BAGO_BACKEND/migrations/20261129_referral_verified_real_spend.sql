-- New promises use the revised NGN offer. Existing credit entries and earned
-- referral rewards keep their original amounts, currencies and reservations.
UPDATE public.reward_campaigns SET welcome_credit = 2000, first_shipment_credit = 0,
 referral_milestones = '[{"key":"verified_active_friend","label":"Friend passed KYC and made a confirmed booking or completed a delivery trip","cash":1000,"cumulative_partner_charges":0},{"key":"first_real_spend","label":"First completed delivery paid with real money, not shipping credits","cash":500,"cumulative_partner_charges":0}]'::jsonb,
 updated_at = now()
WHERE currency = 'NGN' AND status IN ('active','draft')
 AND NOT referral_milestones @> '[{"key":"verified_active_friend"}]'::jsonb;
