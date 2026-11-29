CREATE TABLE IF NOT EXISTS public.reward_email_outbox (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), idempotency_key text UNIQUE NOT NULL,
 recipient text NOT NULL, subject text NOT NULL, body text NOT NULL,
 status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','failed')),
 attempts int NOT NULL DEFAULT 0, next_attempt_at timestamptz NOT NULL DEFAULT now(),
 lease_until timestamptz, claim_token uuid, created_at timestamptz NOT NULL DEFAULT now(), sent_at timestamptz
);
ALTER TABLE public.reward_email_outbox ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.reward_email_outbox FROM anon, authenticated;
CREATE INDEX IF NOT EXISTS reward_email_pending ON public.reward_email_outbox(next_attempt_at) WHERE status = 'pending';
