-- Address lookup is required by the shipped map and route picker. Enable the
-- global default; explicit per-market overrides remain under admin control.
INSERT INTO public.feature_flags (key,country_code,enabled,description)
VALUES ('places_autocomplete','*',true,'Worldwide address lookup using the configured provider (Photon by default)')
ON CONFLICT (key,country_code) DO UPDATE SET enabled=true, description=EXCLUDED.description;
