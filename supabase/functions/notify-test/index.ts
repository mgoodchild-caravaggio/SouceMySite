// "Send a test notification" in Settings: pushes a test to the signed-in person's devices.
import { pushTo } from '../_shared/push.ts';
import { adminClient, HttpError, jsonHandler, requireUser } from '../_shared/supabase.ts';

Deno.serve(
  jsonHandler(async (req) => {
    const user = await requireUser(req);
    const db = adminClient();
    const { count } = await db.from('push_subscriptions').select('id', { count: 'exact', head: true }).eq('user_id', user.id);
    if (!count) throw new HttpError(409, 'Turn on notifications on this device first.');
    const r = await pushTo(db, user.id, { title: 'Hub notifications are on', body: 'This is a test. Your daily and weekly summaries will arrive like this.', url: '/settings#notifications', tag: 'test' });
    return r;
  }),
);
