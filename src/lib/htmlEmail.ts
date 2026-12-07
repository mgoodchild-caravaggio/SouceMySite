/**
 * Formatted (HTML) emails in the composer: recognising pasted HTML, filling in merge fields, and a plain
 * text version for the timeline. Sending turns embedded images into inline attachments (mail-send).
 */

/** Pasted text that is HTML source code rather than prose. */
export const looksLikeHtmlSource = (text: string) => /^\s*(<!doctype html|<html[\s>]|<body[\s>]|<table[\s>]|<div[\s>]|<p[\s>]|<!--)/i.test(text);

/** Clipboard HTML worth keeping as a formatted email: pictures, tables, or styling beyond a plain sentence. */
export const isRichPaste = (html: string) => /<(img|table)[\s>]/i.test(html) || (/<(p|div|h\d|ul|ol|strong|b|a)[\s>]/i.test(html) && /style=|<a[\s>]|<strong|<b[\s>]|<h\d/i.test(html));

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ESC[c]);

/**
 * Fills {{merge_fields}} and the common "[First Name]" placeholder. Someone with no first name gets
 * "there" ("Hi there,"). Values are escaped so a name can't break the HTML.
 */
export function fillHtml(html: string, values: Record<string, string>) {
  const missing = new Set<string>();
  let out = html.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (m, key: string) => {
    if (!(key in values)) return m;
    if (!values[key]) missing.add(key);
    return esc(values[key]);
  });
  out = out.replace(/\[\s*first\s*name\s*\]/gi, () => esc(values.first_name || 'there'));
  out = out.replace(/\[\s*(full\s*name|name)\s*\]/gi, () => esc(values.full_name || 'there'));
  out = out.replace(/\[\s*company\s*\]/gi, () => esc(values.company || ''));
  return { html: out, missing: [...missing] };
}

/** Placeholders like "[Something]" left in the text after filling, so they can be caught before sending. */
export const leftoverPlaceholders = (html: string) => [...new Set([...htmlToText(html).matchAll(/\[[A-Z][A-Za-z ]{1,30}\]/g)].map((m) => m[0]))];

/** Readable plain text of an HTML email (for the timeline and the "open in my email app" link). */
export function htmlToText(html: string) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  doc.querySelectorAll('style, script, head, title').forEach((n) => n.remove());
  doc.querySelectorAll('br').forEach((n) => n.replaceWith('\n'));
  doc.querySelectorAll('p, div, tr, h1, h2, h3, h4, li').forEach((n) => n.append('\n'));
  return (doc.body.textContent ?? '')
    .replace(/[ \t ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Embedded (data:) images, which most email programs block until Hub sends them as inline attachments. */
export const embeddedImageBytes = (html: string) => [...html.matchAll(/src\s*=\s*["']data:[^;]+;base64,([^"']+)["']/gi)].reduce((n, m) => n + Math.floor((m[1].length * 3) / 4), 0);

/**
 * What a paste into a message box should become: formatted HTML (from a browser or Word copy, or pasted
 * HTML code), or null to let the plain text paste happen as usual.
 */
export function htmlFromPaste(clipboard: DataTransfer, currentText: string): string | null {
  const rich = clipboard.getData('text/html');
  const text = clipboard.getData('text/plain');
  if (rich && (isRichPaste(rich) || (!currentText.trim() && /<[a-z]/i.test(rich) && /style=/i.test(rich)))) return rich;
  if (looksLikeHtmlSource(text)) return text;
  return null;
}

/** Reads an .html file for a formatted email; throws a readable message when it's too big. */
export async function readHtmlFile(f: File) {
  if (f.size > 4 * 1024 * 1024) throw new Error(`${f.name} is too big (the limit is 4 MB, pictures included).`);
  return f.text();
}

/**
 * For campaign blasts: uploads embedded (data:) pictures once to the public email-images store, named by
 * their content, and links to them, so each of hundreds of emails stays small. Returns the new HTML.
 */
export async function hostEmbeddedImages(html: string): Promise<string> {
  const { supabase } = await import('./supabase');
  const found = [...html.matchAll(/(["'])data:(image\/(png|jpe?g|gif|webp));base64,([A-Za-z0-9+/=\s]+)\1/gi)];
  if (!found.length) return html;
  let out = html;
  const done = new Map<string, string>();
  for (const m of found) {
    const whole = m[0].slice(1, -1);
    if (done.has(whole)) continue;
    const b64 = m[4].replace(/\s+/g, '');
    const bytes = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
    const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((x) => x.toString(16).padStart(2, '0')).join('');
    const ext = m[3].toLowerCase().replace('jpeg', 'jpg');
    const path = `${hash.slice(0, 32)}.${ext}`;
    const { error } = await supabase.storage.from('email-images').upload(path, new Blob([bytes], { type: m[2].toLowerCase() }), { upsert: false, cacheControl: '31536000' });
    // The same picture uploaded before is fine: it has the same name.
    if (error && !/exists|duplicate/i.test(error.message)) throw new Error(`Couldn't upload a picture: ${error.message}`);
    done.set(whole, supabase.storage.from('email-images').getPublicUrl(path).data.publicUrl);
  }
  for (const [data, url] of done) out = out.split(data).join(url);
  return out;
}

/** The CASL footer under a formatted campaign email (mirrors the server's render). */
export function campaignFooterHtml(footer: string, unsubUrl: string) {
  return `<div style="max-width:600px;margin:0 auto;padding:16px 20px;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:1.5;color:#5f6b78;text-align:center">${footer}<br>You're receiving this because of your past dealings or inquiries with us. <a href="${unsubUrl}" style="color:#5f6b78">Unsubscribe</a>.</div>`;
}

/** Puts a block just before </body>, or at the end. */
export const beforeBodyEnd = (html: string, block: string) => (/<\/body>/i.test(html) ? html.replace(/<\/body>/i, `${block}</body>`) : html + block);
