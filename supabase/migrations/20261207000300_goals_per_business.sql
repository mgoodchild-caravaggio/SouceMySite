-- Goals are kept per business: {"Real Estate": {"call": 5, ...}, "Staging": {...}}.
-- Goals saved before this (one set, not per business) become the Real Estate goals.
update public.profiles
set goals = jsonb_build_object('Real Estate', goals)
where goals <> '{}'::jsonb and not (goals ? 'Real Estate' or goals ? 'Staging');
