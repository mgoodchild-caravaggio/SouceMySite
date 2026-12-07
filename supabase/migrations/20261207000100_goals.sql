-- Each person's daily productivity goals, e.g. {"call": 5, "email": 6, "weekdaysOnly": true}.
-- Keys are activity kinds; progress is counted from the activities they create.
alter table public.profiles add column goals jsonb not null default '{}';
grant update (goals) on public.profiles to authenticated;
