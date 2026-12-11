import { useMemo, useRef, useState, type DragEvent } from 'react';
import { Link, Navigate } from 'react-router-dom';
import { buildPlan, detectColumns, parseTable, pathOf, reportCsv, runImport, type Columns, type Item, type Plan } from '../lib/bulkImport';
import { formatBytes } from '../lib/files';
import { useSession } from '../lib/session';

/** Reads every file inside dropped folders too. */
async function filesFromDrop(e: DragEvent): Promise<File[]> {
  const out: File[] = [];
  const walk = async (entry: FileSystemEntry, prefix: string): Promise<void> => {
    if (entry.isFile) {
      const f = await new Promise<File>((res, rej) => (entry as FileSystemFileEntry).file(res, rej));
      // Keep the folder path, as choosing a folder does.
      Object.defineProperty(f, 'webkitRelativePath', { value: `${prefix}${f.name}` });
      out.push(f);
    } else if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      for (;;) {
        const batch = await new Promise<FileSystemEntry[]>((res, rej) => reader.readEntries(res, rej));
        if (!batch.length) break;
        for (const child of batch) await walk(child, `${prefix}${entry.name}/`);
      }
    }
  };
  const entries = [...e.dataTransfer.items].map((i) => i.webkitGetAsEntry?.()).filter(Boolean) as FileSystemEntry[];
  if (!entries.length) return [...e.dataTransfer.files];
  for (const en of entries) await walk(en, '');
  return out;
}

const HIDDEN = /(^|\/)(\.|__MACOSX\/|Thumbs\.db$|desktop\.ini$)/i;
const group = (items: Item[]) => {
  const m = new Map<string, Item[]>();
  for (const it of items) m.set(it.reason ?? it.skip ?? '', [...(m.get(it.reason ?? it.skip ?? '') ?? []), it]);
  return [...m.entries()].sort((a, b) => b[1].length - a[1].length);
};

/**
 * Settings → Import files (admins): attach a batch of files to contacts by Salesforce ID, from a list that
 * says which record each file belongs to. Shows what will happen first, then a report.
 */
export default function ImportFilesPage() {
  const { profile } = useSession();
  const [files, setFiles] = useState<File[]>([]);
  const [table, setTable] = useState<{ name: string; header: string[]; body: string[][] } | null>(null);
  const [cols, setCols] = useState<Columns | null>(null);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [planning, setPlanning] = useState(false);
  const [phase, setPhase] = useState<'setup' | 'running' | 'done'>('setup');
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState('');
  const [dragging, setDragging] = useState(false);
  const stopRef = useRef(false);
  const folderInput = useRef<HTMLInputElement>(null);
  const filesInput = useRef<HTMLInputElement>(null);
  const listInput = useRef<HTMLInputElement>(null);

  const total = useMemo(() => files.reduce((n, f) => n + f.size, 0), [files]);
  if (profile.role !== 'admin') return <Navigate to="/settings" replace />;

  const refresh = async (fs: File[], t: typeof table, c: Columns | null) => {
    setPlan(null);
    if (!fs.length || !t || !c) return;
    if (c.id < 0 || c.file < 0) return setError('Choose which columns hold the Salesforce ID and the file name.');
    setError('');
    setPlanning(true);
    try {
      setPlan(await buildPlan(fs, t.header, t.body, c));
    } catch (e) {
      setError((e as Error).message);
    }
    setPlanning(false);
  };

  const addFiles = (list: File[]) => {
    const next = [...files, ...list.filter((f) => !HIDDEN.test(pathOf(f)) && !files.some((x) => pathOf(x) === pathOf(f) && x.size === f.size))];
    setFiles(next);
    let c = cols;
    if (table) {
      c = detectColumns(table.header, table.body, new Set(next.map((f) => f.name.toLowerCase())));
      setCols(c);
    }
    refresh(next, table, c);
  };

  const loadList = async (f: File | undefined) => {
    if (!f) return;
    if (/\.xlsx?$/i.test(f.name)) return setError('That’s an Excel file. In Excel, use File → Save As → CSV, then choose the CSV here.');
    const rows = parseTable(await f.text());
    if (rows.length < 2) return setError('The list looks empty. It needs a header row and one row per file.');
    const t = { name: f.name, header: rows[0], body: rows.slice(1) };
    const c = detectColumns(t.header, t.body, new Set(files.map((x) => x.name.toLowerCase())));
    setTable(t);
    setCols(c);
    refresh(files, t, c);
  };

  const start = async () => {
    if (!plan) return;
    stopRef.current = false;
    setPhase('running');
    setProgress(0);
    await runImport(plan, setProgress, () => stopRef.current);
    setPlan({ ...plan });
    setPhase('done');
  };

  const download = () => {
    if (!plan) return;
    const url = URL.createObjectURL(new Blob([reportCsv(plan)], { type: 'text/csv' }));
    const a = Object.assign(document.createElement('a'), { href: url, download: `hub-file-import-report-${new Date().toISOString().slice(0, 10)}.csv` });
    a.click();
    URL.revokeObjectURL(url);
  };

  const ready = plan?.items.filter((it) => !it.skip) ?? [];
  const skipping = plan?.items.filter((it) => it.skip) ?? [];
  const byBusiness = (b: string) => new Set(ready.filter((it) => it.contact?.business === b).map((it) => it.contact!.id)).size;
  const attached = plan?.items.filter((it) => it.result === 'attached') ?? [];
  const notAttached = plan?.items.filter((it) => it.result && it.result !== 'attached') ?? [];

  return (
    <div className="detail-page import-page">
      <nav className="crumbs">
        <Link to="/settings">← Settings</Link>
      </nav>
      <header className="page-head">
        <div>
          <h1>Import files</h1>
          <span className="muted">
            Attach a batch of files (property reports, maps…) to prospects and contacts, matched by Salesforce ID. Each file goes to the record whose
            Salesforce ID the list gives, in its own business; nothing is matched by name.
          </span>
        </div>
      </header>

      {phase === 'setup' && (
        <>
          <section
            className={`panel import-drop ${dragging ? 'dragging' : ''}`}
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={async (e) => {
              e.preventDefault();
              setDragging(false);
              addFiles(await filesFromDrop(e));
            }}
          >
            <h2>1. The files</h2>
            <p className="muted small">Choose the folder with the files (subfolders are included), pick files, or drag them here. Up to 50 MB each.</p>
            <div className="inline-actions">
              <button type="button" className="btn small primary" onClick={() => folderInput.current?.click()}>
                Choose a folder
              </button>
              <button type="button" className="btn small" onClick={() => filesInput.current?.click()}>
                Choose files
              </button>
              {files.length > 0 && (
                <>
                  <span className="muted small">
                    {files.length} files · {formatBytes(total)}
                  </span>
                  <button type="button" className="link-btn small" onClick={() => (setFiles([]), setPlan(null))}>
                    Clear
                  </button>
                </>
              )}
            </div>
            <input ref={folderInput} type="file" hidden multiple {...{ webkitdirectory: '' }} onChange={(e) => (addFiles([...(e.target.files ?? [])]), (e.target.value = ''))} />
            <input ref={filesInput} type="file" hidden multiple onChange={(e) => (addFiles([...(e.target.files ?? [])]), (e.target.value = ''))} />
          </section>

          <section className="panel">
            <h2>2. The list</h2>
            <p className="muted small">
              A CSV with one row per file: its name (or path in the folder) and the Salesforce Lead ID (00Q…) or Contact ID (003…) it belongs to. A
              business column (Real Estate / Staging) is checked if there is one.
            </p>
            <div className="inline-actions">
              <button type="button" className="btn small primary" onClick={() => listInput.current?.click()}>
                Choose the list (CSV)
              </button>
              {table && (
                <span className="muted small">
                  {table.name} · {table.body.length} rows
                </span>
              )}
            </div>
            <input ref={listInput} type="file" hidden accept=".csv,.tsv,.txt,.xlsx,.xls,text/csv" onChange={(e) => (loadList(e.target.files?.[0]), (e.target.value = ''))} />
            {table && cols && (
              <div className="form-grid import-cols">
                {(
                  [
                    ['id', 'Salesforce ID column'],
                    ['file', 'File name column'],
                    ['business', 'Business column (optional)'],
                    ['name', 'Name column (optional, for the report)'],
                  ] as [keyof Columns, string][]
                ).map(([k, label]) => (
                  <label key={k} className="field">
                    <span>{label}</span>
                    <select
                      value={cols[k]}
                      onChange={(e) => {
                        const c = { ...cols, [k]: Number(e.target.value) };
                        setCols(c);
                        refresh(files, table, c);
                      }}
                    >
                      <option value={-1}>{k === 'id' || k === 'file' ? 'Choose…' : 'None'}</option>
                      {table.header.map((h, i) => (
                        <option key={i} value={i}>
                          {h || `Column ${i + 1}`} (e.g. {table.body[0]?.[i]?.slice(0, 30) || '—'})
                        </option>
                      ))}
                    </select>
                  </label>
                ))}
              </div>
            )}
          </section>
        </>
      )}

      {error && <p className="notice warn">{error}</p>}
      {planning && <p className="muted">Matching the list to Hub…</p>}

      {plan && phase === 'setup' && (
        <section className="panel">
          <h2>3. Check, then import</h2>
          <ul className="import-summary">
            <li className="ok">
              <strong>{ready.length}</strong> files ready to attach to {new Set(ready.map((it) => it.contact!.id)).size} records (Real Estate {byBusiness('Real Estate')},
              Staging {byBusiness('Staging')})
            </li>
            {skipping.length > 0 && (
              <li className="warn">
                <strong>{skipping.length}</strong> rows of the list will be skipped
              </li>
            )}
            {plan.unlisted.length > 0 && (
              <li className="warn">
                <strong>{plan.unlisted.length}</strong> files chosen aren’t in the list, so they won’t be attached
              </li>
            )}
          </ul>
          <p className="muted small">Files a record already has (the same file) are skipped during the import, so it’s safe to run again.</p>
          <SkipGroups items={skipping} />
          {plan.unlisted.length > 0 && (
            <details className="import-group">
              <summary>Files not in the list ({plan.unlisted.length})</summary>
              <ul>
                {plan.unlisted.slice(0, 300).map((f) => (
                  <li key={pathOf(f)}>{pathOf(f)}</li>
                ))}
              </ul>
            </details>
          )}
          <div className="inline-actions import-go">
            <button type="button" className="btn primary" disabled={!ready.length} onClick={start}>
              Attach {ready.length} files
            </button>
          </div>
        </section>
      )}

      {plan && phase === 'running' && (
        <section className="panel">
          <h2>Importing…</h2>
          <div className="goal-track import-progress">
            <span className="goal-fill" style={{ width: `${Math.round((progress / Math.max(plan.items.length, 1)) * 100)}%` }} />
          </div>
          <p className="muted small">
            {progress} of {plan.items.length} rows done. Keep this page open until it finishes.
          </p>
          <button type="button" className="btn small" onClick={() => (stopRef.current = true)}>
            Stop
          </button>
        </section>
      )}

      {plan && phase === 'done' && (
        <section className="panel">
          <h2>Report</h2>
          <ul className="import-summary">
            <li className="ok">
              <strong>{attached.length}</strong> files attached to {new Set(attached.map((it) => it.contact!.id)).size} records
            </li>
            <li className={notAttached.length ? 'warn' : ''}>
              <strong>{notAttached.length}</strong> rows skipped{notAttached.some((it) => it.result === 'failed') ? ` (${notAttached.filter((it) => it.result === 'failed').length} failed to upload)` : ''}
            </li>
            {plan.unlisted.length > 0 && (
              <li className="warn">
                <strong>{plan.unlisted.length}</strong> files weren’t in the list
              </li>
            )}
          </ul>
          <SkipGroups items={notAttached} />
          {plan.unlisted.length > 0 && (
            <details className="import-group">
              <summary>Files not in the list ({plan.unlisted.length})</summary>
              <ul>
                {plan.unlisted.slice(0, 300).map((f) => (
                  <li key={pathOf(f)}>{pathOf(f)}</li>
                ))}
              </ul>
            </details>
          )}
          <div className="inline-actions import-go">
            <button type="button" className="btn primary" onClick={download}>
              Download the full report (CSV)
            </button>
            <button type="button" className="btn" onClick={() => (setPhase('setup'), setPlan(null), setFiles([]), setTable(null), setCols(null))}>
              Import more
            </button>
          </div>
        </section>
      )}
    </div>
  );
}

/** Skipped rows, grouped by reason, each with its file, Salesforce ID and record. */
function SkipGroups({ items }: { items: Item[] }) {
  return (
    <>
      {group(items).map(([reason, list]) => (
        <details key={reason} className="import-group" open={list.length <= 10}>
          <summary>
            {reason[0]?.toUpperCase()}
            {reason.slice(1)} ({list.length})
          </summary>
          <ul>
            {list.slice(0, 300).map((it) => (
              <li key={it.row}>
                {it.listedFile || '(no file)'} · {it.sfId || '(no ID)'}
                {it.contact ? (
                  <>
                    {' · '}
                    <Link to={`/contacts/${it.contact.id}`}>{it.contact.name}</Link> ({it.contact.business})
                  </>
                ) : (
                  it.listedName && ` · ${it.listedName}`
                )}
              </li>
            ))}
            {list.length > 300 && <li className="muted">…and {list.length - 300} more (in the downloaded report)</li>}
          </ul>
        </details>
      ))}
    </>
  );
}
