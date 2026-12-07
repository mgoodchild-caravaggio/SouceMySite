-- Formatted (HTML) campaign blasts. When html is set the campaign is sent as that design (filled in for
-- each person, with the CASL footer and unsubscribe link added) plus a plain-text version.
alter table public.campaigns add column html text;
grant update (html) on public.campaigns to authenticated;

-- Pictures in campaign emails are stored once at a public address (named by their content hash) and
-- linked from each email, instead of being embedded in every message.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('email-images', 'email-images', true, 5242880, array['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
on conflict (id) do nothing;

create policy "Signed-in users can upload email pictures" on storage.objects
  for insert to authenticated with check (bucket_id = 'email-images');
create policy "Signed-in users can see email pictures" on storage.objects
  for select to authenticated using (bucket_id = 'email-images');
