-- The released app already supports same-city posting; expose the route chooser.
UPDATE public.feature_flags SET enabled = true, updated_at = now() WHERE key = 'local_trips' AND country_code = '*';
