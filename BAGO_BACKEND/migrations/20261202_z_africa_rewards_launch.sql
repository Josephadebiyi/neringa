-- User-authorized Dec 2026 launch. Only first insertion enables market flags;
-- subsequent deployments preserve admin pauses and later campaign edits.
BEGIN;
WITH created AS (
 INSERT INTO public.reward_campaigns
 (id,name,country_code,currency,status,starts_at,budget_total,welcome_credit,welcome_budget_total,referral_budget_total,welcome_max_users,eligible_kyc_from,referral_milestones,extra_countries)
 VALUES ('ba602026-1202-4000-8000-000000000001','Africa welcome & referral launch','NG','NGN','active',
 '2026-11-29T23:00:00Z',2000000,2000,1000000,1000000,500,'2026-11-29T23:00:00Z',
 '[{"key":"verified_active_friend","label":"Friend passes KYC and makes a confirmed paid booking or completes a paid delivery trip","cash":1000},{"key":"first_real_spend","label":"Friend completes a delivery paid with real money","cash":500}]',
 ARRAY['DZ','AO','BJ','BW','BF','BI','CV','CM','CF','TD','KM','CG','CD','CI','DJ','EG','GQ','ER','SZ','ET','GA','GM','GH','GN','GW','KE','LS','LR','LY','MG','MW','ML','MR','MU','MA','MZ','NA','NE','NG','RW','ST','SN','SC','SL','SO','ZA','SS','SD','TZ','TG','TN','UG','ZM','ZW'])
 ON CONFLICT (id) DO NOTHING RETURNING extra_countries
)
INSERT INTO public.feature_flags(key,country_code,enabled,description)
 SELECT 'rewards_v2',unnest(extra_countries),true,'Africa welcome and referral launch' FROM created
 ON CONFLICT(key,country_code) DO UPDATE SET enabled=true;
COMMIT;
