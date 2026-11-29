CREATE TABLE IF NOT EXISTS public.operational_incidents (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), fingerprint text NOT NULL UNIQUE,
 source text NOT NULL, code text NOT NULL, severity text NOT NULL DEFAULT 'error',
 summary text NOT NULL, action text NOT NULL, entity_id text,
 status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','acknowledged','resolved')),
 occurrences bigint NOT NULL DEFAULT 1, first_seen_at timestamptz NOT NULL DEFAULT now(),
 last_seen_at timestamptz NOT NULL DEFAULT now(), resolved_at timestamptz, resolved_by uuid,
 notification_status text NOT NULL DEFAULT 'pending' CHECK (notification_status IN ('pending','sent','failed')),
 notification_attempts int NOT NULL DEFAULT 0, next_notification_at timestamptz NOT NULL DEFAULT now(),
 notification_lease_until timestamptz, notification_token uuid, notification_generation uuid NOT NULL DEFAULT gen_random_uuid(), notified_at timestamptz
);
CREATE INDEX IF NOT EXISTS operational_incidents_pending ON public.operational_incidents(next_notification_at)
 WHERE notification_status = 'pending' AND status <> 'resolved';
ALTER TABLE public.operational_incidents ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.operational_incidents FROM anon, authenticated;
CREATE TABLE IF NOT EXISTS public.operational_job_health (
 name text PRIMARY KEY, last_started_at timestamptz, last_succeeded_at timestamptz,
 last_failed_at timestamptz, consecutive_failures int NOT NULL DEFAULT 0
);
ALTER TABLE public.operational_job_health ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.operational_job_health FROM anon, authenticated;
