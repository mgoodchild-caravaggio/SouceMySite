-- Notifications: the bell in Hub (every notification is kept here), push to phones and computers that
-- turned it on, each person's choices, and the hourly job that sends "How you did today" and the
-- weekly summary.

------------------------------------------------------------------------------------------------
-- What each person wants. Defaults: both on, daily at 5 pm, weekly on Friday at that time.
------------------------------------------------------------------------------------------------
alter table public.profiles add column notify jsonb not null default
  '{"daily": true, "dailyHour": 17, "weekly": true, "weeklyWhen": "fri"}'::jsonb;
grant update (notify) on public.profiles to authenticated;

------------------------------------------------------------------------------------------------
-- The bell: one row per notification, read or not
------------------------------------------------------------------------------------------------
create table public.notifications (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references auth.users (id) on delete cascade,
  kind       text not null,                 -- daily_summary, weekly_summary, …
  period     text not null default '',      -- e.g. the day or week it's about, so it's sent once
  title      text not null,
  body       text not null default '',
  url        text not null default '/',
  created_at timestamptz not null default now(),
  read_at    timestamptz,
  unique (user_id, kind, period)
);
create index notifications_user_idx on public.notifications (user_id, created_at desc);

alter table public.notifications enable row level security;
revoke all on public.notifications from anon, authenticated;
grant select, delete on public.notifications to authenticated;
grant update (read_at) on public.notifications to authenticated;
create policy "People see their own notifications" on public.notifications for select to authenticated using (user_id = auth.uid());
create policy "People mark their own notifications read" on public.notifications for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "People clear their own notifications" on public.notifications for delete to authenticated using (user_id = auth.uid());

------------------------------------------------------------------------------------------------
-- Push subscriptions: one per device/browser that turned push on
------------------------------------------------------------------------------------------------
create table public.push_subscriptions (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null references auth.users (id) on delete cascade default auth.uid(),
  endpoint        text not null unique,
  p256dh          text not null,
  auth            text not null,
  device          text not null default '',
  created_at      timestamptz not null default now(),
  last_success_at timestamptz,
  last_error      text
);
alter table public.push_subscriptions enable row level security;
revoke all on public.push_subscriptions from anon, authenticated;
grant select, insert, delete on public.push_subscriptions to authenticated;
grant update (p256dh, auth, device) on public.push_subscriptions to authenticated;
create policy "People see their own devices" on public.push_subscriptions for select to authenticated using (user_id = auth.uid());
create policy "People add their own devices" on public.push_subscriptions for insert to authenticated with check (user_id = auth.uid());
create policy "People update their own devices" on public.push_subscriptions for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "People remove their own devices" on public.push_subscriptions for delete to authenticated using (user_id = auth.uid());

------------------------------------------------------------------------------------------------
-- Every hour (just after the hour): the notify-worker sends whatever is due in that Toronto hour.
-- Same shared secret as the campaign worker.
------------------------------------------------------------------------------------------------
select cron.schedule(
  'notify-worker',
  '2 * * * *',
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
