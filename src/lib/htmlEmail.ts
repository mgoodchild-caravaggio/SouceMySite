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
