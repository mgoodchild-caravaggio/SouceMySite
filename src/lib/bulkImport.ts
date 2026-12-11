import { FILES_BUCKET, MAX_FILE_BYTES } from './files';
import { supabase } from './supabase';

/**
 * Bulk file import: a batch of files plus a list saying which Salesforce record each belongs to.
 * Files are matched to Hub contacts by Salesforce ID (Hub ids are "SF-" + the 18-character id), never by
 * name. Salesforce contacts that were merged into their lead at import are followed to that lead.
 */

// ---------------------------------------------------------------- the list (CSV)

/** Parses CSV (or tab-separated) text: quoted fields, commas or newlines inside quotes, a BOM. */
export function parseTable(text: string): string[][] {
  const src = text.replace(/^﻿/, '');
  const firstLine = src.split(/\r?\n/, 1)[0] ?? '';
  const sep = (firstLine.match(/\t/g)?.length ?? 0) > (firstLine.match(/,/g)?.length ?? 0) ? '\t' : firstLine.includes(';') && !firstLine.includes(',') ? ';' : ',';
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"' && field === '') quoted = true;
    else if (ch === sep) {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(field);
      if (row.some((f) => f.trim())) rows.push(row);
      row = [];
      field = '';
    } else field += ch;
  }
  row.push(field);
  if (row.some((f) => f.trim())) rows.push(row);
  return rows.map((r) => r.map((f) => f.trim()));
}

const SF_ID = /^(00Q|003)[A-Za-z0-9]{12}([A-Za-z0-9]{3})?$/;

/** Salesforce's case-safe 18-character form of an id (15-character ids are case-sensitive). */
export function to18(id: string) {
  if (id.length !== 15) return id;
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ012345';
  let suffix = '';
  for (let i = 0; i < 3; i++) {
    let bits = 0;
    for (let j = 0; j < 5; j++) {
      const c = id[i * 5 + j];
      if (c >= 'A' && c <= 'Z') bits |= 1 << j;
    }
    suffix += chars[bits];
  }
  return id + suffix;
}

export interface Columns {
  id: number;
  file: number;
  business: number;
  name: number;
}

const looksLikeFile = (v: string) => /\.[a-z0-9]{2,5}$/i.test(v.trim());

/** Works out which columns hold the Salesforce ID, the file name, the business and a name (−1 if none). */
export function detectColumns(header: string[], body: string[][], fileNames: Set<string>): Columns {
  const share = (col: number, test: (v: string) => boolean) => {
    const vals = body.map((r) => r[col] ?? '').filter(Boolean);
    return vals.length ? vals.filter(test).length / vals.length : 0;
  };
  const cols = header.map((_, i) => i);
  const best = (score: (i: number) => number, min: number) => {
    const ranked = cols.map((i) => [i, score(i)] as const).sort((a, b) => b[1] - a[1]);
    return ranked.length && ranked[0][1] >= min ? ranked[0][0] : -1;
  };
  const h = (i: number) => header[i].toLowerCase();
  const id = best((i) => share(i, (v) => SF_ID.test(v)) + (/id/.test(h(i)) ? 0.05 : 0), 0.5);
  const file = best(
    (i) => (i === id ? -1 : share(i, (v) => fileNames.has(baseName(v).toLowerCase())) * 2 + share(i, looksLikeFile) + (/file|title|path|document|name/.test(h(i)) ? 0.1 : 0)),
    0.5,
  );
  const business = best((i) => (i === id || i === file ? -1 : share(i, (v) => /real\s*estate|caravaggio|staging|sourcemysite/i.test(v)) + (/business|org|side|company type/.test(h(i)) ? 0.2 : 0)), 0.6);
  const name = best((i) => (i === id || i === file || i === business ? -1 : /prospect|lead|contact|name/.test(h(i)) && !/file|id$/.test(h(i)) ? 1 : 0), 1);
  return { id, file, business, name };
}

// ---------------------------------------------------------------- matching

export const baseName = (p: string) => p.replace(/\\/g, '/').split('/').pop() ?? p;
const normPath = (p: string) => p.replace(/\\/g, '/').replace(/^\.?\//, '').toLowerCase();
/** A file's path inside the chosen folder (or just its name). */
export const pathOf = (f: File) => (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name;

export type Business = 'Real Estate' | 'Staging';
const businessOf = (v: string): Business | null => (/staging|sourcemysite/i.test(v) ? 'Staging' : /real\s*estate|caravaggio/i.test(v) ? 'Real Estate' : null);

export interface HubContact {
  id: string;
  business: Business;
  name: string;
  archived: boolean;
}

export interface Item {
  /** Row in the list (1-based, after the header). */
  row: number;
  sfId: string;
  listedFile: string;
  listedName: string;
  file?: File;
  contact?: HubContact;
  /** Set when the row can't be attached. */
  skip?: string;
  /** After the import: what happened. */
  result?: 'attached' | 'skipped' | 'failed';
  reason?: string;
}

export interface Plan {
  items: Item[];
  /** Files chosen that no row of the list mentions. */
  unlisted: File[];
}

const chunks = <T,>(list: T[], size: number) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, i * size + size));

/** Looks up the Hub contacts (archived included) and merged-contact links for these Hub ids. */
async function lookUp(ids: string[]) {
  const contacts = new Map<string, HubContact>();
  const aliases = new Map<string, string>();
  for (const part of chunks(ids, 150)) {
    const [{ data: c }, { data: a }] = await Promise.all([
      supabase.from('contacts').select('id, business, first_name, last_name, company, archived_at').in('id', part),
      supabase.from('contact_aliases').select('alias_id, contact_id').in('alias_id', part),
    ]);
    for (const r of c ?? [])
      contacts.set(r.id, { id: r.id, business: r.business, name: `${r.first_name} ${r.last_name}`.trim() || (r.company !== 'tbd' ? r.company : r.id), archived: !!r.archived_at });
    for (const r of a ?? []) aliases.set(r.alias_id, r.contact_id);
  }
  // Contacts reached through an alias.
  const missing = [...new Set([...aliases.values()].filter((id) => !contacts.has(id)))];
  for (const part of chunks(missing, 150)) {
    const { data: c } = await supabase.from('contacts').select('id, business, first_name, last_name, company, archived_at').in('id', part);
    for (const r of c ?? [])
      contacts.set(r.id, { id: r.id, business: r.business, name: `${r.first_name} ${r.last_name}`.trim() || (r.company !== 'tbd' ? r.company : r.id), archived: !!r.archived_at });
  }
  return { contacts, aliases };
}

/** Pairs each row of the list with its file and its Hub contact, and says what will be skipped and why. */
export async function buildPlan(files: File[], _header: string[], body: string[][], cols: Columns): Promise<Plan> {
  // Files by full path inside the folder, and by name alone.
  const byPath = new Map<string, File>();
  const byName = new Map<string, File[]>();
  for (const f of files) {
    byPath.set(normPath(pathOf(f)), f);
    const n = f.name.toLowerCase();
    byName.set(n, [...(byName.get(n) ?? []), f]);
  }
  const findFile = (listed: string): { file?: File; problem?: string } => {
    const p = normPath(listed);
    // The listed path, or the end of a chosen file's path (the folder may sit inside another).
    const exact = byPath.get(p) ?? [...byPath.entries()].find(([k]) => k.endsWith(`/${p}`))?.[1];
    if (exact) return { file: exact };
    const same = byName.get(baseName(listed).toLowerCase()) ?? [];
    if (same.length === 1) return { file: same[0] };
    if (same.length > 1) return { problem: `${same.length} files are called “${baseName(listed)}”; the list needs their folder to tell them apart` };
    return { problem: 'file not among the files chosen' };
  };

  const items: Item[] = body.map((r, i) => {
    const raw = (r[cols.id] ?? '').trim();
    return { row: i + 1, sfId: raw, listedFile: (r[cols.file] ?? '').trim(), listedName: cols.name >= 0 ? (r[cols.name] ?? '').trim() : '' };
  });
  const hubIds = [...new Set(items.filter((it) => SF_ID.test(it.sfId)).map((it) => `SF-${to18(it.sfId)}`))];
  const { contacts, aliases } = await lookUp(hubIds);

  const used = new Set<File>();
  items.forEach((it, i) => {
    const r = body[i];
    if (!it.listedFile) return void (it.skip = 'no file name in the list');
    const f = findFile(it.listedFile);
    if (f.file) {
      it.file = f.file;
      used.add(f.file);
    }
    if (!SF_ID.test(it.sfId)) return void (it.skip = it.sfId ? `“${it.sfId}” isn’t a Salesforce lead or contact ID` : 'no Salesforce ID in the list');
    const hubId = `SF-${to18(it.sfId)}`;
    const contact = contacts.get(hubId) ?? contacts.get(aliases.get(hubId) ?? '');
    if (!contact) return void (it.skip = 'prospect not in Hub');
    it.contact = contact;
    if (cols.business >= 0) {
      const listed = businessOf(r[cols.business] ?? '');
      if (listed && listed !== contact.business) return void (it.skip = `the list says ${listed}, but this record is ${contact.business}`);
    }
    if (!f.file) return void (it.skip = f.problem);
    if (f.file.size > MAX_FILE_BYTES) return void (it.skip = `over the ${Math.round(MAX_FILE_BYTES / 1024 / 1024)} MB limit`);
  });
  return { items, unlisted: files.filter((f) => !used.has(f)) };
}

// ---------------------------------------------------------------- importing

async function sha256(f: File) {
  const d = await crypto.subtle.digest('SHA-256', await f.arrayBuffer());
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
const safeKey = (name: string) =>
  name
    .normalize('NFKD')
    .replace(/[^\w.\- ]+/g, '')
    .replace(/\s+/g, '-')
    .slice(-120) || 'file';
const typeOf = (f: File) =>
  f.type || ({ pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', msg: 'application/vnd.ms-outlook' } as Record<string, string>)[f.name.split('.').pop()?.toLowerCase() ?? ''] || 'application/octet-stream';

/**
 * Attaches every ready row, three at a time, skipping files a contact already has (same content, or the
 * same name and size for files attached before fingerprints were kept). Safe to run again: anything
 * already attached is skipped. Calls onProgress after each row; `stop()` returning true halts it.
 */
export async function runImport(plan: Plan, onProgress: (done: number) => void, stop: () => boolean) {
  const ready = plan.items.filter((it) => !it.skip && it.file && it.contact);
  for (const it of plan.items) if (it.skip) Object.assign(it, { result: 'skipped', reason: it.skip });

  // What each contact already has.
  const have = new Map<string, { sha: Set<string>; nameSize: Set<string> }>();
  for (const part of chunks([...new Set(ready.map((it) => it.contact!.id))], 150)) {
    const { data } = await supabase.from('contact_files').select('contact_id, sha256, name, size').in('contact_id', part);
    for (const r of data ?? []) {
      const h = have.get(r.contact_id) ?? { sha: new Set(), nameSize: new Set() };
      if (r.sha256) h.sha.add(r.sha256);
      h.nameSize.add(`${String(r.name).toLowerCase()}|${r.size}`);
      have.set(r.contact_id, h);
    }
  }

  let done = plan.items.length - ready.length;
  onProgress(done);
  const queue = [...ready];
  const worker = async () => {
    for (let it = queue.shift(); it; it = queue.shift()) {
      if (stop()) {
        Object.assign(it, { result: 'skipped', reason: 'import stopped before this file' });
      } else {
        try {
          const f = it.file!;
          const c = it.contact!;
          const h = have.get(c.id) ?? { sha: new Set<string>(), nameSize: new Set<string>() };
          have.set(c.id, h);
          const sha = await sha256(f);
          if (h.sha.has(sha) || h.nameSize.has(`${f.name.toLowerCase()}|${f.size}`)) {
            Object.assign(it, { result: 'skipped', reason: 'already attached to this prospect' });
          } else {
            // Claim it first, so the same file listed twice for one prospect is attached once.
            h.sha.add(sha);
            const path = `${c.id}/${crypto.randomUUID()}-${safeKey(f.name)}`;
            const { error: up } = await supabase.storage.from(FILES_BUCKET).upload(path, f, { contentType: typeOf(f) });
            if (up) throw new Error(up.message);
            const { error } = await supabase.from('contact_files').insert({ contact_id: c.id, path, name: f.name, size: f.size, mime_type: typeOf(f), sha256: sha, source: 'import' });
            if (error) {
              await supabase.storage.from(FILES_BUCKET).remove([path]);
              h.sha.delete(sha);
              throw new Error(error.message);
            }
            h.nameSize.add(`${f.name.toLowerCase()}|${f.size}`);
            it.result = 'attached';
          }
        } catch (e) {
          Object.assign(it, { result: 'failed', reason: (e as Error).message });
        }
      }
      onProgress(++done);
    }
  };
  await Promise.all([worker(), worker(), worker()]);
}

/** The report as CSV: every row of the list with its outcome, then files that weren't in the list. */
export function reportCsv(plan: Plan) {
  const q = (v: string) => `"${v.replace(/"/g, '""')}"`;
  const lines = [['Row', 'Salesforce ID', 'Listed file', 'Hub contact', 'Business', 'Result', 'Reason'].map(q).join(',')];
  for (const it of plan.items) {
    lines.push([String(it.row), it.sfId, it.listedFile, it.contact ? `${it.contact.name} (${it.contact.id})` : it.listedName, it.contact?.business ?? '', it.result ?? '', it.reason ?? ''].map(q).join(','));
  }
  for (const f of plan.unlisted) lines.push(['', '', pathOf(f), '', '', 'skipped', 'file not in the list'].map(q).join(','));
  return lines.join('\n');
}
