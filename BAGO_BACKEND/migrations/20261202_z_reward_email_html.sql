-- Persist the HTML with its matching text fallback in the transactional outbox.
ALTER TABLE public.reward_email_outbox ADD COLUMN IF NOT EXISTS body_html text;
