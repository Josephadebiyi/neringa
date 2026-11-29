CREATE TABLE IF NOT EXISTS public.shipment_reviews (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), request_id uuid NOT NULL REFERENCES public.shipment_requests(id) ON DELETE CASCADE,
 reviewer_id uuid NOT NULL REFERENCES public.profiles(id), target_user_id uuid NOT NULL REFERENCES public.profiles(id),
 reviewer_role text NOT NULL, rating numeric NOT NULL CHECK (rating >= 1 AND rating <= 5),
 comment text, created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(request_id,reviewer_id)
);
ALTER TABLE public.shipment_reviews ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.shipment_reviews FROM anon, authenticated;
ALTER TABLE public.trip_reviews ADD COLUMN IF NOT EXISTS request_id uuid;
CREATE UNIQUE INDEX IF NOT EXISTS trip_reviews_request_reviewer ON public.trip_reviews(request_id,user_id) WHERE request_id IS NOT NULL;
