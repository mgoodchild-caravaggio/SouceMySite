// Notifications: keeps one in the person's bell and pushes it to every device they turned push on for.
// Push uses the standard Web Push protocol with Hub's VAPID keys (function secrets).
import webpush from 'npm:web-push@3.6.7';
import type { SupabaseClient } from 'jsr:@supabase/supabase-js@2';

let configured = false;
function setup() {
  if (configured) return;
  webpush.setVapidDetails(Deno.env.get('VAPID_SUBJECT') ?? 'https://hub.caravaggiorealestate.ca', Deno.env.get('VAPID_PUBLIC_KEY')!, Deno.env.get('VAPID_PRIVATE_KEY')!);
  configured = true;
}

export interface Note {
  kind: string;
  /** What it's about (a day, a week…), so the same notification is never sent twice. */
  period: string;
  title: string;
  body: string;
  url?: string;
}

/**
 * Adds a notification to someone's bell and pushes it to their devices. Returns false when they already
 * had it (same kind and period). Devices whose subscription has expired are removed.
 */
export async function notify(db: SupabaseClient, userId: string, n: Note): Promise<{ added: boolean; pushed: number; failed: number }> {
  const { data: rows, error } = await db
    .from('notifications')
    .upsert(
      { user_id: userId, kind: n.kind, period: n.period, title: n.title, body: n.body, url: n.url ?? '/', pushed_at: new Date().toISOString() },
      { onConflict: 'user_id,kind,period', ignoreDuplicates: true },
    )
    .select('id');
  if (error) throw error;
  if (!rows?.length) return { added: false, pushed: 0, failed: 0 };
  const r = await pushTo(db, userId, { title: n.title, body: n.body, url: n.url ?? '/', tag: `${n.kind}:${n.period}` });
  return { added: true, ...r };
}

/** Pushes to every device of a person. */
export async function pushTo(db: SupabaseClient, userId: string, payload: { title: string; body: string; url: string; tag?: string }) {
  setup();
  const { data: subs } = await db.from('push_subscriptions').select('id, endpoint, p256dh, auth').eq('user_id', userId);
  let pushed = 0;
  let failed = 0;
  // Phone notifications show only a few lines; the bell has the whole text.
  const body = payload.body.length > 240 ? `${payload.body.slice(0, 237)}…` : payload.body;
  for (const s of subs ?? []) {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify({ ...payload, body }), {
        TTL: 12 * 3600,
        urgency: 'normal',
      });
      pushed++;
      await db.from('push_subscriptions').update({ last_success_at: new Date().toISOString(), last_error: null }).eq('id', s.id);
    } catch (e) {
      failed++;
      const status = (e as { statusCode?: number }).statusCode;
      // 404/410: the browser dropped this subscription (app removed, permission revoked).
      if (status === 404 || status === 410) await db.from('push_subscriptions').delete().eq('id', s.id);
      else await db.from('push_subscriptions').update({ last_error: `${status ?? ''} ${(e as Error).message}`.trim().slice(0, 300) }).eq('id', s.id);
    }
  }
  return { pushed, failed };
}

/** Pushes notifications the database made (e.g. "Assigned to you") that haven't gone out yet. */
export async function pushPending(db: SupabaseClient) {
  const since = new Date(Date.now() - 2 * 3600_000).toISOString();
  const { data } = await db.from('notifications').select('id, user_id, kind, period, title, body, url').is('pushed_at', null).gte('created_at', since).limit(200);
  let pushed = 0;
  for (const n of data ?? []) {
    await db.from('notifications').update({ pushed_at: new Date().toISOString() }).eq('id', n.id);
    pushed += (await pushTo(db, n.user_id, { title: n.title, body: n.body, url: n.url, tag: `${n.kind}:${n.period}` })).pushed;
  }
  return { pending: data?.length ?? 0, pushed };
}
