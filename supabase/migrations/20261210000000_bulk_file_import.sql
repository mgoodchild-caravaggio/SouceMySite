-- Bulk file import (Settings → Import files): attaches a batch of files to contacts by Salesforce ID.

-- A fingerprint of each file's content, so the same file is never attached to a contact twice, and
-- where it came from. Imported files don't add "File attached" to timelines (or to "Your day").
alter table public.contact_files
  add column sha256 text,
  add column source text not null default 'upload' check (source in ('upload', 'import'));
create index contact_files_sha_idx on public.contact_files (contact_id, sha256);

create or replace function public.log_contact_file() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    if new.source = 'upload' then
      insert into public.activities (contact_id, kind, body, created_by) values (new.contact_id, 'file_added', new.name, auth.uid());
    end if;
    return new;
  end if;
  -- Not when the whole contact is being deleted.
  if exists (select 1 from public.contacts where id = old.contact_id) then
    insert into public.activities (contact_id, kind, body, created_by) values (old.contact_id, 'file_removed', old.name, auth.uid());
  end if;
  return old;
end;
$$;

-- Salesforce records that became part of another Hub contact (e.g. a Salesforce contact merged into its
-- lead during the Salesforce import), so their files still find the right place.
create table public.contact_aliases (
  alias_id   text primary key,
  contact_id text not null references public.contacts (id) on delete cascade,
  note       text not null default ''
);
alter table public.contact_aliases enable row level security;
revoke all on public.contact_aliases from anon, authenticated;
grant select on public.contact_aliases to authenticated;
create policy "Signed-in users can see aliases" on public.contact_aliases for select to authenticated using (true);
