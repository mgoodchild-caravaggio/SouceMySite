-- AI agents (e.g. Muse) that connect to Hub through its MCP server (the hub-mcp function).
-- Each agent is a Hub user of its own (marked is_agent, member role, no way to sign in), so everything it
-- changes is attributed to it on contacts' timelines. It authenticates with an access key an admin creates
-- in Settings; only a hash of the key is stored.

alter table public.profiles add column is_agent boolean not null default false;

------------------------------------------------------------------------------------------------
-- Access keys
------------------------------------------------------------------------------------------------
create table public.api_tokens (
  id           uuid primary key default gen_random_uuid(),
  agent_id     uuid not null references auth.users (id) on delete cascade,
  name         text not null,
  token_hash   text not null unique,      -- sha-256 of the key, hex
  token_hint   text not null default '',  -- last 4 characters, to recognise it
  created_by   uuid references auth.users (id) on delete set null,
  created_at   timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at   timestamptz
);
alter table public.api_tokens enable row level security;
revoke all on public.api_tokens from anon, authenticated;
grant select (id, agent_id, name, token_hint, created_by, created_at, last_used_at, revoked_at) on public.api_tokens to authenticated;
create policy "Admins can see access keys" on public.api_tokens for select to authenticated using (public.is_admin());

------------------------------------------------------------------------------------------------
-- Agent changes. Runs as the agent (auth.uid() is the agent inside), so the usual triggers record it
-- as the author: timeline entries, "updated by", status changes. Only the hub-mcp function (service
-- role) can call it, after checking the access key.
------------------------------------------------------------------------------------------------
create function public.agent_run(agent uuid, action text, args jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  cid  text;
  rid  text;
  when_at timestamptz;
begin
  if not exists (select 1 from public.profiles where id = agent and is_agent) then
    raise exception 'Not an agent';
  end if;
  perform set_config('request.jwt.claims', json_build_object('sub', agent::text, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', agent::text, true);

  if action = 'add_contact' then
    cid := gen_random_uuid()::text;
    insert into public.contacts (
      id, business, is_prospect, first_name, last_name, company, title, phone, phone_2, email, website, mailing_address,
      status, lead_source, regions, categories, customer_types, deal_value, notes, assigned_to, email_consent, created_by)
    values (
      cid,
      coalesce(args ->> 'business', 'Real Estate'),
      coalesce((args ->> 'is_prospect')::boolean, true),
      coalesce(args ->> 'first_name', ''),
      coalesce(args ->> 'last_name', ''),
      coalesce(nullif(args ->> 'company', ''), 'tbd'),
      coalesce(args ->> 'title', ''),
      coalesce(args ->> 'phone', ''),
      coalesce(args ->> 'phone_2', ''),
      nullif(lower(args ->> 'email'), ''),
      coalesce(args ->> 'website', ''),
      coalesce(args ->> 'mailing_address', ''),
      coalesce(args ->> 'status', 'Prospect'),
      coalesce(args ->> 'lead_source', 'Added by AI agent'),
      coalesce(array(select jsonb_array_elements_text(args -> 'regions')), '{}'),
      coalesce(array(select jsonb_array_elements_text(args -> 'categories')), '{}'),
      coalesce(array(select jsonb_array_elements_text(args -> 'customer_types')), '{}'),
      (args ->> 'deal_value')::numeric,
      coalesce(args ->> 'notes', ''),
      nullif(args ->> 'assigned_to', '')::uuid,
      'none', -- an agent never records email consent
      agent);
    return jsonb_build_object('contact_id', cid);
  end if;

  cid := args ->> 'contact_id';
  if cid is null or not exists (select 1 from public.contacts where id = cid and archived_at is null) then
    raise exception 'Contact not found (or archived)';
  end if;

  if action = 'log_activity' then
    when_at := coalesce((args ->> 'occurred_at')::timestamptz, now());
    insert into public.activities (contact_id, kind, body, occurred_at, created_by)
    values (cid, args ->> 'kind', coalesce(args ->> 'body', ''), when_at, agent)
    returning id::text into rid;
    return jsonb_build_object('activity_id', rid);

  elsif action = 'update_contact' then
    update public.contacts c set
      status          = coalesce(args ->> 'status', c.status),
      first_name      = coalesce(args ->> 'first_name', c.first_name),
      last_name       = coalesce(args ->> 'last_name', c.last_name),
      company         = case when args ? 'company' then coalesce(nullif(args ->> 'company', ''), 'tbd') else c.company end,
      title           = coalesce(args ->> 'title', c.title),
      phone           = coalesce(args ->> 'phone', c.phone),
      phone_2         = coalesce(args ->> 'phone_2', c.phone_2),
      email           = case when args ? 'email' then nullif(lower(args ->> 'email'), '') else c.email end,
      website         = coalesce(args ->> 'website', c.website),
      mailing_address = coalesce(args ->> 'mailing_address', c.mailing_address),
      deal_value      = case when args ? 'deal_value' then (args ->> 'deal_value')::numeric else c.deal_value end,
      regions         = case when args ? 'regions' then array(select jsonb_array_elements_text(args -> 'regions')) else c.regions end,
      categories      = case when args ? 'categories' then array(select jsonb_array_elements_text(args -> 'categories')) else c.categories end,
      customer_types  = case when args ? 'customer_types' then array(select jsonb_array_elements_text(args -> 'customer_types')) else c.customer_types end,
      is_prospect     = coalesce((args ->> 'is_prospect')::boolean, c.is_prospect),
      assigned_to     = case when args ? 'assigned_to' then nullif(args ->> 'assigned_to', '')::uuid else c.assigned_to end,
      notes           = case when coalesce(args ->> 'append_note', '') <> ''
                             then trim(both from c.notes || E'\n' || (args ->> 'append_note')) else c.notes end
    where c.id = cid;
    return jsonb_build_object('contact_id', cid);

  elsif action = 'set_follow_up' then
    update public.contacts set follow_up_on = nullif(args ->> 'date', '')::date where id = cid;
    return jsonb_build_object('contact_id', cid, 'follow_up_on', args ->> 'date');

  elsif action = 'complete_follow_up' then
    update public.contacts set follow_up_on = nullif(args ->> 'next_date', '')::date where id = cid;
    insert into public.activities (contact_id, kind, body, created_by) values (cid, 'follow_up_done', coalesce(args ->> 'note', ''), agent);
    return jsonb_build_object('contact_id', cid, 'next_follow_up', args ->> 'next_date');

  elsif action = 'add_property' then
    insert into public.properties (contact_id, address, lat, lng, acres, category, relation)
    values (cid, args ->> 'address', (args ->> 'lat')::double precision, (args ->> 'lng')::double precision,
            (args ->> 'acres')::numeric, args ->> 'category', coalesce(args ->> 'relation', 'Owns'))
    returning id into rid;
    return jsonb_build_object('property_id', rid);
  end if;

  raise exception 'Unknown action %', action;
end;
$$;
revoke all on function public.agent_run(uuid, text, jsonb) from public, anon, authenticated;
grant execute on function public.agent_run(uuid, text, jsonb) to service_role;
