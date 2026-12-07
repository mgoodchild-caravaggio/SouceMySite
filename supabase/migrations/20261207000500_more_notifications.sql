-- More notifications people can turn on: morning follow-ups, meeting reminders, campaign finished and its
-- results, research done, contacts assigned to you, Muse's changes, and streaks. Their on/off choices live
-- in profiles.notify alongside the daily and weekly ones (all off until someone turns them on).

-- Notifications made by the database (an assignment) are pushed by the worker on its next run.
alter table public.notifications add column pushed_at timestamptz;
update public.notifications set pushed_at = created_at;

------------------------------------------------------------------------------------------------
-- "Assigned to you": when someone else assigns a contact to you (not imports, not yourself, not agents)
------------------------------------------------------------------------------------------------
create function public.notify_assignment() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  who  text;
  wants boolean;
begin
  if new.assigned_to is null or auth.uid() is null or new.assigned_to = auth.uid() then return new; end if;
  if tg_op = 'UPDATE' and old.assigned_to is not distinct from new.assigned_to then return new; end if;
  select coalesce((notify ->> 'assigned')::boolean, false) and not is_agent into wants from public.profiles where id = new.assigned_to;
  if not coalesce(wants, false) then return new; end if;
  select coalesce(nullif(display_name, ''), email) into who from public.profiles where id = auth.uid();
  insert into public.notifications (user_id, kind, period, title, body, url)
  values (
    new.assigned_to, 'assigned', new.id || ':' || to_char(now() at time zone 'America/Toronto', 'YYYY-MM-DD'),
    'Assigned to you',
    coalesce(who, 'Someone') || ' assigned you ' || trim(new.first_name || ' ' || new.last_name)
      || case when new.company not in ('', 'tbd') then ' (' || new.company || ')' else '' end
      || ' · ' || new.business || case when new.is_prospect then ' prospect' else ' contact' end,
    '/contacts/' || new.id)
  on conflict (user_id, kind, period) do nothing;
  return new;
end;
$$;

create trigger contacts_notify_assignment after insert or update of assigned_to on public.contacts
  for each row execute function public.notify_assignment();

------------------------------------------------------------------------------------------------
-- Every 5 minutes (meeting reminders need it); the hourly notifications go out on the first run of
-- each hour.
------------------------------------------------------------------------------------------------
select cron.unschedule('notify-worker');
select cron.schedule(
  'notify-worker',
  '*/5 * * * *',
  $$
  select net.http_post(
    url := 'https://whtbouubrvqanmxtyabz.supabase.co/functions/v1/notify-worker',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-worker-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'campaign_worker_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 120000
  );
  $$
);
