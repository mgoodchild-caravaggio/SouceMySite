// Shared campaign logic: who may receive marketing email, rendering (merge fields + CASL footer),
// and sending queued recipients through Resend in batches.
import type { SupabaseClient } from 'jsr:@supabase/supabase-js@2';

export const APP_URL = () => ((Deno.env.get('APP_ORIGINS') ?? '').split(',')[0] ?? '').trim();
const FUNCTIONS_URL = () => `${Deno.env.get('SUPABASE_URL')}/functions/v1`;

export interface ContactRow {
  id: string;
  business: string;
  first_name: string;
  last_name: string;
  company: string;
  title: string;
  email: string | null;
  regions: string[];
  email_consent: string;
  consent_expires_on: string | null;
  unsubscribed_at: string | null;
  archived_at: string | null;
  properties?: { address: string }[];
}

export interface OrgSettings {
  brokerage_name: string;
  mailing_address: string;
  contact_line: string;
  sending_domain: string;
}

/** The footer details and sending domain of one business (Real Estate and Staging are separate companies). */
export async function orgFor(db: SupabaseClient, business: string): Promise<OrgSettings | null> {
  const { data } = await db.from('org_settings').select('brokerage_name, mailing_address, contact_line, sending_domain').eq('business', business).maybeSingle();
  return data as OrgSettings | null;
}

export interface Sender {
  name: string;
  /** Where replies go: the sender's mailbox for this business. */
  email: string;
  signature: string;
}

/**
 * Who a campaign comes from. Real Estate campaigns reply to the sender's Hub address; Staging campaigns
 * reply to their connected Staging mailbox, with their Staging signature. Throws a message to show if not ready.
 */
export async function senderFor(db: SupabaseClient, business: string, senderId: string): Promise<Sender> {
  const { data: p } = await db.from('profiles').select('display_name, email, signature, signature_staging').eq('id', senderId).maybeSingle();
  if (!p) throw new Error('Choose who the email comes from');
  const name = p.display_name || p.email;
  if (business !== 'Staging') return { name, email: p.email, signature: p.signature ?? '' };
  const { data: conn } = await db.from('outlook_connections').select('mailbox').eq('user_id', senderId).eq('business', 'Staging').maybeSingle();
  if (!conn) throw new Error(`${name} hasn't connected a Staging mailbox (Settings → Outlook), so replies would have nowhere to go.`);
  return { name, email: conn.mailbox, signature: p.signature_staging ?? '' };
}

export const footerComplete = (o: OrgSettings | null) => !!o && !!o.brokerage_name.trim() && !!o.mailing_address.trim() && !!o.contact_line.trim();

/** Why a business can't send campaigns yet, or null when it can. */
export function orgProblem(o: OrgSettings | null, business: string): string | null {
  if (!footerComplete(o)) return `Add the ${business} company name, mailing address and contact line in Settings first. Canadian law requires them in every marketing email.`;
  if (!o!.sending_domain.trim()) return `Add the ${business} sending domain in Settings first.`;
  return null;
}

const torontoToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto' }).format(new Date());

/** Why a contact can't receive marketing email today, or null if they can. Mirrors can_email_marketing(). */
export function exclusionReason(c: ContactRow, suppressed: Set<string>): string | null {
  if (!c.email) return 'no email address';
  if (c.archived_at) return 'archived';
  if (c.unsubscribed_at || suppressed.has(c.email.toLowerCase())) return 'unsubscribed or on the do-not-email list';
  if (c.email_consent !== 'express' && c.email_consent !== 'implied') return 'no consent';
  if (c.consent_expires_on && c.consent_expires_on < torontoToday()) return 'consent expired';
  return null;
}

export function mergeValues(c: ContactRow | null, senderName: string): Record<string, string> {
  return {
    first_name: c?.first_name ?? '',
    last_name: c?.last_name ?? '',
    full_name: c ? `${c.first_name} ${c.last_name}`.trim() : '',
    company: c && c.company !== 'tbd' ? c.company : '',
    title: c?.title ?? '',
    property_address: c?.properties?.[0]?.address ?? '',
    region: c?.regions?.[0] ?? '',
    my_name: senderName,
  };
}

export const fill = (text: string, values: Record<string, string>) =>
  text.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (m, k: string) => (k in values ? values[k] : m));

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const linkify = (s: string) => esc(s).replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" style="color:#0f766e">$1</a>');

export function unsubscribePageUrl(token: string) {
  return `${APP_URL()}/unsubscribe?t=${token}`;
}
export function oneClickUrl(token: string) {
  return `${FUNCTIONS_URL()}/unsubscribe?t=${token}`;
}

const decode = (s: string) =>
  s
    .replace(/&nbsp;/g, ' ')
    .replace(/&rsquo;|&lsquo;/g, "'")
    .replace(/&rdquo;|&ldquo;/g, '"')
    .replace(/&mdash;/g, '—')
    .replace(/&ndash;/g, '–')
    .replace(/&hellip;/g, '…')
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

/** Readable text of an HTML email, for its plain-text part. */
export function textFromHtml(html: string) {
  return decode(
    html
      .replace(/<(head|style|script|title)\b[\s\S]*?<\/\1>/gi, '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|tr|h\d|li|table)>/gi, '\n')
      .replace(/<a\b[^>]*href=["'](https?:[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href, text) => {
        const t = text.replace(/<[^>]+>/g, '').trim();
        return t && !href.includes(t) ? `${t} (${href})` : t || href;
      })
      .replace(/<[^>]+>/g, ''),
  )
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** A formatted email filled in for one person: {{fields}} and the common [First Name]-style placeholders. */
function fillHtml(html: string, values: Record<string, string>) {
  return html
    .replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (m, k: string) => (k in values ? esc(values[k]) : m))
    .replace(/\[\s*first\s*name\s*\]/gi, () => esc(values.first_name || 'there'))
    .replace(/\[\s*(full\s*name|name)\s*\]/gi, () => esc(values.full_name || 'there'))
    .replace(/\[\s*company\s*\]/gi, () => esc(values.company || ''));
}

/** Removes anything that could run code: scripts, frames, forms, event handlers, javascript: links. */
function cleanHtml(html: string) {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|iframe|object|noscript|template)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<\/?(script|iframe|object|embed|form|input|button|textarea|select|base|link)\b[^>]*>/gi, '')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(href|src)\s*=\s*(["'])\s*(javascript|vbscript):[^"']*\2/gi, '$1="#"');
}

/**
 * Builds the HTML and plain-text versions with the CASL footer. A plain campaign also gets the sender's
 * signature; a formatted one (html) is sent as designed, filled in for the person, with the footer added.
 */
export function render(opts: { subject: string; body: string; html?: string | null; signature: string; org: OrgSettings; values: Record<string, string>; unsubUrl: string }) {
  const subject = fill(opts.subject, opts.values);
  const footerText = `${opts.org.brokerage_name} · ${opts.org.mailing_address} · ${opts.org.contact_line}`;
  if (opts.html) {
    if (/src\s*=\s*["']data:/i.test(opts.html)) throw new Error('This email has pictures that weren’t uploaded. Open the campaign and save it again.');
    const designed = cleanHtml(fillHtml(opts.html, opts.values));
    const footer = `<div style="max-width:600px;margin:0 auto;padding:16px 20px;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:1.5;color:#5f6b78;text-align:center">${esc(opts.org.brokerage_name)} · ${esc(opts.org.mailing_address)} · ${linkify(opts.org.contact_line)}<br>You're receiving this because of your past dealings or inquiries with us. <a href="${opts.unsubUrl}" style="color:#5f6b78">Unsubscribe</a>.</div>`;
    const html = /<\/body>/i.test(designed) ? designed.replace(/<\/body>/i, `${footer}</body>`) : `<!doctype html><html><body style="margin:0;padding:0">${designed}${footer}</body></html>`;
    const text = `${textFromHtml(designed)}\n\n--\n${footerText}\nUnsubscribe: ${opts.unsubUrl}`;
    return { subject, html, text };
  }
  const body = fill(opts.body, opts.values);
  const paragraphs = body.split(/\n{2,}/).map((p) => `<p style="margin:0 0 14px">${linkify(p).replace(/\n/g, '<br>')}</p>`).join('');
  const sig = opts.signature.trim() ? `<p style="margin:18px 0 0">${linkify(opts.signature.trim()).replace(/\n/g, '<br>')}</p>` : '';
  const footer = `${esc(opts.org.brokerage_name)} · ${esc(opts.org.mailing_address)} · ${linkify(opts.org.contact_line)}`;
  const html = `<!doctype html><html><body style="margin:0;padding:0;background:#ffffff">
<div style="max-width:600px;margin:0 auto;padding:24px 20px;font-family:Segoe UI,Arial,sans-serif;font-size:15px;line-height:1.55;color:#16202a">
${paragraphs}${sig}
<hr style="border:0;border-top:1px solid #e2e6eb;margin:28px 0 14px">
<p style="margin:0;font-size:12px;line-height:1.5;color:#5f6b78">${footer}<br>
You're receiving this because of your past dealings or inquiries with us. <a href="${opts.unsubUrl}" style="color:#5f6b78">Unsubscribe</a>.</p>
</div></body></html>`;
  const text = `${body}${opts.signature.trim() ? `\n\n${opts.signature.trim()}` : ''}\n\n--\n${opts.org.brokerage_name} · ${opts.org.mailing_address} · ${opts.org.contact_line}\nUnsubscribe: ${opts.unsubUrl}`;
  return { subject, html, text };
}

/** "Eric Caravaggio <eric@caravaggiorealestate.ca>", only ever on the business's verified sending domain. */
export function fromAddress(name: string, email: string, domain: string) {
  const d = domain.trim().toLowerCase();
  const addr = email.toLowerCase().endsWith(`@${d}`) ? email : `noreply@${d}`;
  return { from: `${name.replace(/[<>"]/g, '')} <${addr}>`, replyTo: email };
}

/** Sends one email through Resend (used for test sends). */
export async function resendSingle(payload: Record<string, unknown>) {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${Deno.env.get('RESEND_API_KEY')}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.message ?? `Resend error ${res.status}`);
  return body as { id: string };
}

/**
 * Sends up to `max` queued recipients of a campaign through Resend's batch API.
 * Stops quietly when Resend's rate or daily limit is reached; the worker resumes later.
 */
export async function processQueued(db: SupabaseClient, campaignId: string, max = 100): Promise<{ sent: number; failed: number; limited: boolean; done: boolean }> {
  const { data: campaign } = await db.from('campaigns').select('*').eq('id', campaignId).single();
  if (!campaign || campaign.status !== 'sending') return { sent: 0, failed: 0, limited: false, done: true };
  const org = await orgFor(db, campaign.business);
  const problem = orgProblem(org, campaign.business);
  if (problem) throw new Error(problem);
  const sender = await senderFor(db, campaign.business, campaign.sender_id);

  const { data: queued } = await db.from('campaign_sends').select('id, contact_id, email, unsub_token').eq('campaign_id', campaignId).eq('status', 'queued').limit(Math.min(max, 100));
  if (!queued?.length) {
    await db.from('campaigns').update({ status: 'sent', finished_at: new Date().toISOString() }).eq('id', campaignId).eq('status', 'sending');
    return { sent: 0, failed: 0, limited: false, done: true };
  }

  // Re-check consent right before sending: someone may have unsubscribed since the campaign started.
  const ids = queued.map((q) => q.contact_id).filter(Boolean);
  const [{ data: contacts }, { data: supp }] = await Promise.all([
    db.from('contacts').select('*, properties(address)').in('id', ids),
    db.from('email_suppressions').select('email').in('email', queued.map((q) => q.email.toLowerCase())),
  ]);
  const byId = new Map((contacts as ContactRow[] ?? []).map((c) => [c.id, c]));
  const suppressed = new Set((supp ?? []).map((s) => s.email));
  const { from, replyTo } = fromAddress(sender.name, sender.email, org!.sending_domain);

  const ready: { send: (typeof queued)[number]; payload: Record<string, unknown> }[] = [];
  for (const q of queued) {
    const c = q.contact_id ? byId.get(q.contact_id) ?? null : null;
    const why = c ? exclusionReason(c, suppressed) : 'contact deleted';
    if (why) {
      await db.from('campaign_sends').update({ status: 'skipped', error: why }).eq('id', q.id);
      continue;
    }
    const msg = render({
      subject: campaign.subject,
      body: campaign.body,
      html: campaign.html,
      signature: sender.signature,
      org: org!,
      values: mergeValues(c, sender.name),
      unsubUrl: unsubscribePageUrl(q.unsub_token),
    });
    ready.push({
      send: q,
      payload: {
        from,
        reply_to: replyTo,
        to: [q.email],
        subject: msg.subject,
        html: msg.html,
        text: msg.text,
        headers: { 'List-Unsubscribe': `<${oneClickUrl(q.unsub_token)}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
        tags: [{ name: 'campaign', value: campaignId.replace(/-/g, '_') }],
      },
    });
  }
  if (!ready.length) return processQueued(db, campaignId, max);

  const res = await fetch('https://api.resend.com/emails/batch', {
    method: 'POST',
    headers: { Authorization: `Bearer ${Deno.env.get('RESEND_API_KEY')}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(ready.map((r) => r.payload)),
  });
  const body = await res.json().catch(() => ({}));
  if (res.status === 429) return { sent: 0, failed: 0, limited: true, done: false };
  if (!res.ok) {
    const error = body.message ?? `Resend error ${res.status}`;
    await db.from('campaign_sends').update({ status: 'failed', error }).in('id', ready.map((r) => r.send.id));
    return { sent: 0, failed: ready.length, limited: false, done: false };
  }

  const now = new Date().toISOString();
  const results: { id: string }[] = body.data ?? [];
  await Promise.all(
    ready.map((r, i) =>
      db.from('campaign_sends').update({ status: 'sent', resend_id: results[i]?.id ?? null, sent_at: now, error: null }).eq('id', r.send.id),
    ),
  );
  await db.from('activities').insert(
    ready.map((r) => ({ contact_id: r.send.contact_id, kind: 'campaign_sent', body: `Campaign “${campaign.name}”: ${r.payload.subject}`, created_by: campaign.sender_id })),
  );
  return { sent: ready.length, failed: 0, limited: false, done: false };
}
