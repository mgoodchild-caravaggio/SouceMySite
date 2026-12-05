// Sends a one-off email to a contact from the signed-in person's own Outlook mailbox for the contact's business
// (so it appears in their Sent Items and replies come back to them), then logs it on the contact.
import { businessOf, graph, graphToken } from '../_shared/microsoft.ts';
import { adminClient, HttpError, jsonHandler, requireUser } from '../_shared/supabase.ts';

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
// Plain text → simple HTML: escape, keep line breaks, and make web addresses clickable.
const toHtml = (text: string) =>
  esc(text)
    .replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1">$1</a>')
    .replace(/\n/g, '<br>');

/**
 * A formatted email pasted into Hub, made safe and sendable: scripts, frames, forms and event handlers
 * are removed, and embedded (data:) pictures become inline attachments (cid:), which Gmail and Outlook
 * show; most email programs block data: pictures.
 */
function prepareHtml(raw: string) {
  let h = raw
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|iframe|object|noscript|template)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<\/?(script|iframe|object|embed|form|input|button|textarea|select|base|meta|link)\b[^>]*>/gi, '')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(href|src)\s*=\s*(["'])\s*(javascript|vbscript):[^"']*\2/gi, '$1="#"');
  const attachments: Record<string, unknown>[] = [];
  const seen = new Map<string, string>();
  let bytes = 0;
  h = h.replace(/src\s*=\s*(["'])data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)\1/gi, (_m, _q, mime: string, data: string) => {
    const b64 = data.replace(/\s+/g, '');
    let cid = seen.get(b64);
    if (!cid) {
      cid = `img${seen.size + 1}.${crypto.randomUUID().slice(0, 8)}@hub`;
      seen.set(b64, cid);
      bytes += Math.floor((b64.length * 3) / 4);
      const ext = mime.split('/')[1].replace('jpeg', 'jpg').replace(/\+.*$/, '');
      attachments.push({
        '@odata.type': '#microsoft.graph.fileAttachment',
        name: `image${seen.size}.${ext}`,
        contentType: mime,
        contentBytes: b64,
        contentId: cid,
        isInline: true,
      });
    }
    return `src="cid:${cid}"`;
  });
  if (bytes > 3 * 1024 * 1024) throw new HttpError(413, 'The pictures in this email add up to more than 3 MB, which Outlook won’t send. Use smaller pictures.');
  return { html: h, attachments };
}

Deno.serve(
  jsonHandler(async (req) => {
    const user = await requireUser(req);
    const b = await req.json().catch(() => ({}));
    const subject = String(b.subject ?? '').trim().slice(0, 250);
    const body = String(b.body ?? '').trim().slice(0, 20_000);
    if (!subject) throw new HttpError(400, 'Add a subject');
    if (!body) throw new HttpError(400, 'Write a message');

    const db = adminClient();
    const { data: contact } = await db.from('contacts').select('id, business, first_name, last_name, email, archived_at').eq('id', String(b.contactId)).maybeSingle();
    if (!contact || contact.archived_at) throw new HttpError(404, 'Contact not found');
    if (!contact.email) throw new HttpError(400, 'This contact has no email address');

    // People on the do-not-email list asked not to get marketing; a one-off message needs a deliberate confirm.
    const { data: suppressed } = await db.from('email_suppressions').select('reason').eq('email', contact.email.toLowerCase()).maybeSingle();
    if (suppressed && !b.confirmSuppressed) {
      throw new HttpError(409, `${contact.email} is on the do-not-email list (${suppressed.reason}). Only send if this is a personal message about a specific deal.`);
    }

    const business = businessOf(contact.business);
    const { data: profile } = await db.from('profiles').select('signature, signature_staging').eq('id', user.id).single();
    const signature = ((business === 'Staging' ? profile?.signature_staging : profile?.signature) ?? '').trim();
    let html: string;
    let attachments: Record<string, unknown>[] = [];
    if (typeof b.html === 'string' && b.html.trim()) {
      // A formatted email (already filled in for this contact by Hub), with the signature only if asked.
      if (b.html.length > 5_000_000) throw new HttpError(413, 'This email is too big to send (the limit is about 3 MB, pictures included).');
      const prepared = prepareHtml(b.html);
      attachments = prepared.attachments;
      const sig = b.signature && signature ? `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;line-height:1.5;margin-top:16px">${toHtml(signature)}</div>` : '';
      html = /<\/body>/i.test(prepared.html) ? prepared.html.replace(/<\/body>/i, `${sig}</body>`) : `${prepared.html}${sig}`;
    } else {
      html = `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;line-height:1.5">${toHtml(body)}${signature ? `<br><br>${toHtml(signature)}` : ''}</div>`;
    }

    const token = await graphToken(user.id, business);
    await graph(token, '/me/sendMail', {
      method: 'POST',
      body: JSON.stringify({
        message: {
          subject,
          body: { contentType: 'HTML', content: html },
          toRecipients: [{ emailAddress: { address: contact.email, name: `${contact.first_name} ${contact.last_name}`.trim() } }],
          ...(attachments.length && { attachments }),
        },
        saveToSentItems: true,
      }),
    });

    const { data: activity } = await db
      .from('activities')
      .insert({ contact_id: contact.id, kind: 'email', body: `${subject}\n\n${body}`, created_by: user.id })
      .select('id, occurred_at')
      .single();
    return { ok: true, activity };
  }),
);
