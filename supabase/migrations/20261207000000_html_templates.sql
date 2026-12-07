-- Email templates can hold a formatted (HTML) email. When html is set, the composer opens the template
-- as a formatted email; body keeps a plain-text version of it.
alter table public.email_templates add column html text;
grant update (html) on public.email_templates to authenticated;
