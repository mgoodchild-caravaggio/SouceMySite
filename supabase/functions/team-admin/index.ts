// Team accounts, for admins: add a teammate who signs in with an email link (any email address: no
// Microsoft 365 licence needed), with a name and role. Nothing is emailed: they go to Hub and sign in.
import { adminClient, HttpError, jsonHandler, requireUser } from '../_shared/supabase.ts';

const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

Deno.serve(
  jsonHandler(async (req) => {
    const user = await requireUser(req);
    const db = adminClient();
    const { data: me } = await db.from('profiles').select('role').eq('id', user.id).single();
    if (me?.role !== 'admin') throw new HttpError(403, 'Only an admin can add teammates.');
    const b = await req.json().catch(() => ({}));
    if (b.action !== 'add') throw new HttpError(400, 'Unknown action');

    const email = String(b.email ?? '').trim().toLowerCase();
    const name = String(b.name ?? '').trim().slice(0, 80);
    const role = b.role === 'admin' ? 'admin' : 'member';
    if (!EMAIL.test(email)) throw new HttpError(400, 'Enter their email address.');
    if (!name) throw new HttpError(400, 'Enter their name.');
    const { data: existing } = await db.from('profiles').select('id').ilike('email', email).maybeSingle();
    if (existing) throw new HttpError(409, `${email} already has a Hub account.`);

    const { data: created, error } = await db.auth.admin.createUser({ email, email_confirm: true, user_metadata: { full_name: name } });
    if (error || !created.user) throw new HttpError(400, `Couldn’t add them: ${error?.message ?? 'unknown error'}`);
    const { error: e2 } = await db.from('profiles').update({ display_name: name, role }).eq('id', created.user.id);
    if (e2) throw e2;
    return { id: created.user.id, email, name, role };
  }),
);
