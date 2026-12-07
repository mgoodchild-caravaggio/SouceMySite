import { useRef, useState } from 'react';
import { htmlFromPaste, htmlToText, readHtmlFile } from '../lib/htmlEmail';
import { Confirm, Dialog } from './Dialog';
import { formatDate } from '../lib/filters';
import { useSession } from '../lib/session';
import { MERGE_FIELDS, unknownFields, useTemplates, type EmailTemplate } from '../lib/templates';

type Draft = Pick<EmailTemplate, 'name' | 'subject' | 'body' | 'html' | 'shared'> & { id?: string };

/** Settings section: the team's shared templates and your own, with add, edit and delete. */
export function TemplateManager() {
  const { profile, people } = useSession();
  const { templates, error, save, remove } = useTemplates();
  const [editing, setEditing] = useState<Draft | null>(null);
  const [deleting, setDeleting] = useState<EmailTemplate | null>(null);
  const [message, setMessage] = useState('');

  const canEdit = (t: EmailTemplate) => t.ownerId === profile.id || (t.shared && profile.role === 'admin');
  const ownerName = (t: EmailTemplate) => (t.ownerId ? people.find((p) => p.id === t.ownerId)?.displayName ?? 'Former user' : 'Hub');

  return (
    <section className="panel" id="templates">
      <div className="panel-head">
        <h2>Email templates</h2>
        <button type="button" className="btn small primary" onClick={() => setEditing({ name: '', subject: '', body: '', shared: true })}>
          New template
        </button>
      </div>
      <p className="muted small">
        Shared templates are available to everyone; personal ones only to you. Use fields like {'{{first_name}}'} (or [First Name] in a formatted
        template) and Hub fills them in for each contact. Paste a formatted email, or use an HTML file, to make a formatted template.
      </p>
      {error && <p className="field-error">{error}</p>}
      {message && <p className="muted small" role="status">{message}</p>}
      {templates === null ? (
        <p className="muted">Loading…</p>
      ) : templates.length === 0 ? (
        <p className="muted">No templates yet.</p>
      ) : (
        <ul className="template-list">
          {templates.map((t) => (
            <li key={t.id}>
              <div>
                <strong>{t.name}</strong> {t.html && <span className="tag">Formatted</span>} {!t.shared && <span className="tag">Personal</span>}
                <div className="muted small">
                  {t.subject || '(no subject)'} · by {ownerName(t)} · updated {formatDate(t.updatedAt)}
                </div>
              </div>
              {canEdit(t) && (
                <div className="inline-actions">
                  <button type="button" className="btn small" onClick={() => setEditing(t)}>
                    Edit
                  </button>
                  <button type="button" className="link-btn tl-delete" onClick={() => setDeleting(t)}>
                    Delete
                  </button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}

      {editing && (
        <TemplateEditor
          draft={editing}
          isAdmin={profile.role === 'admin'}
          onClose={() => setEditing(null)}
          onSave={async (d) => {
            const err = await save(d);
            if (!err) {
              setEditing(null);
              setMessage(`Saved “${d.name.trim()}”.`);
            }
            return err;
          }}
        />
      )}
      {deleting && (
        <Confirm
          title={`Delete “${deleting.name}”?`}
          message={deleting.shared ? 'It will be removed for everyone on the team.' : 'This personal template will be removed.'}
          confirmLabel="Delete"
          danger
          onCancel={() => setDeleting(null)}
          onConfirm={async () => {
            const t = deleting;
            setDeleting(null);
            const err = await remove(t.id);
            setMessage(err ? `Couldn't delete: ${err}` : `Deleted “${t.name}”.`);
          }}
        />
      )}
    </section>
  );
}

function TemplateEditor({ draft, isAdmin, onClose, onSave }: { draft: Draft; isAdmin: boolean; onClose: () => void; onSave: (d: Draft) => Promise<string> }) {
  const [d, setD] = useState<Draft>(draft);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const subjectRef = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const lastFocused = useRef<'subject' | 'body'>('body');
  // A formatted template shows a preview; "Edit HTML" shows its code (where fields can be inserted too).
  const [editingSource, setEditingSource] = useState(false);
  const formatted = d.html != null;

  const applyHtml = (html: string) => {
    setD((x) => ({ ...x, html }));
    setEditingSource(false);
    setError('');
  };
  const loadFile = async (f: File | undefined) => {
    if (!f) return;
    try {
      const html = await readHtmlFile(f);
      setD((x) => ({ ...x, html }));
      setEditingSource(false);
      setError('');
    } catch (e) {
      setError((e as Error).message);
    }
  };

  // Insert a {{field}} where the cursor is, in whichever box was used last.
  const insert = (key: string) => {
    const token = `{{${key}}}`;
    if (formatted && !editingSource && lastFocused.current !== 'subject') {
      return setError('To add a field to a formatted template, click Edit HTML first, or type [First Name] where it should go.');
    }
    const el = lastFocused.current === 'subject' ? subjectRef.current : bodyRef.current;
    const field = lastFocused.current === 'subject' ? 'subject' : formatted ? 'html' : 'body';
    if (!el) return;
    const start = el.selectionStart ?? el.value.length;
    const end = el.selectionEnd ?? start;
    const next = el.value.slice(0, start) + token + el.value.slice(end);
    setD((x) => ({ ...x, [field]: next }));
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(start + token.length, start + token.length);
    });
  };

  async function submit() {
    if (!d.name.trim()) return setError('Give the template a name.');
    const typos = unknownFields(`${d.subject}\n${d.html ?? d.body}`);
    if (typos.length) return setError(`Hub doesn't know {{${typos.join('}}, {{')}}}. Use the field buttons to insert fields.`);
    if (formatted && !d.html!.trim()) return setError('The formatted email is empty. Paste it again, or switch to plain text.');
    setSaving(true);
    // A formatted template keeps a plain-text version too (for campaigns and email apps).
    const err = await onSave(formatted ? { ...d, body: htmlToText(d.html!) } : { ...d, html: undefined });
    if (err) {
      setError(err);
      setSaving(false);
    }
  }

  return (
    <Dialog
      title={d.id ? `Edit “${draft.name}”` : 'New template'}
      onClose={onClose}
      wide
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn primary" onClick={submit} disabled={saving}>
            {saving ? 'Saving…' : 'Save template'}
          </button>
        </>
      }
    >
      <div className="template-form">
        <label className="field">
          <span>Name (only you and the team see this)</span>
          <input value={d.name} onChange={(e) => setD({ ...d, name: e.target.value })} placeholder="e.g. Intro: land owner" />
        </label>
        <label className="field">
          <span>Subject</span>
          <input ref={subjectRef} value={d.subject} onFocus={() => (lastFocused.current = 'subject')} onChange={(e) => setD({ ...d, subject: e.target.value })} />
        </label>
        <div className="field">
          <span>Insert a field</span>
          <div className="field-chips">
            {MERGE_FIELDS.map((f) => (
              <button key={f.key} type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => insert(f.key)} title={`Inserts {{${f.key}}}`}>
                {f.label}
              </button>
            ))}
          </div>
        </div>
        {!formatted ? (
          <label className="field">
            <span className="message-label">
              Message
              <span className="muted small">
                Paste a formatted email here, or{' '}
                <button type="button" className="link-btn small" onClick={() => fileInput.current?.click()}>
                  use an HTML file
                </button>
              </span>
            </span>
            <textarea
              ref={bodyRef}
              rows={12}
              value={d.body}
              onFocus={() => (lastFocused.current = 'body')}
              onChange={(e) => setD({ ...d, body: e.target.value })}
              onPaste={(e) => {
                const html = htmlFromPaste(e.clipboardData, d.body);
                if (html == null) return;
                e.preventDefault();
                applyHtml(html);
              }}
            />
          </label>
        ) : (
          <div className="field">
            <span className="message-label">
              Formatted email
              <span className="html-actions">
                <button type="button" className="link-btn small" onClick={() => setEditingSource((v) => !v)}>
                  {editingSource ? 'Show preview' : 'Edit HTML'}
                </button>
                <button type="button" className="link-btn small" onClick={() => fileInput.current?.click()}>
                  Use another file
                </button>
                <button
                  type="button"
                  className="link-btn small"
                  onClick={() => {
                    setD((x) => ({ ...x, body: x.html ? htmlToText(x.html) : x.body, html: undefined }));
                    setEditingSource(false);
                  }}
                >
                  Switch to plain text
                </button>
              </span>
            </span>
            {editingSource ? (
              <textarea
                ref={bodyRef}
                className="html-source"
                rows={14}
                spellCheck={false}
                value={d.html}
                onFocus={() => (lastFocused.current = 'body')}
                onChange={(e) => setD({ ...d, html: e.target.value })}
              />
            ) : (
              <iframe className="html-preview" title="Template preview" sandbox="" srcDoc={d.html} />
            )}
            <span className="muted small">[First Name] and {'{{fields}}'} are filled in for each contact when you email them.</span>
          </div>
        )}
        <input
          ref={fileInput}
          type="file"
          accept=".html,.htm,text/html"
          hidden
          onChange={(e) => {
            loadFile(e.target.files?.[0]);
            e.target.value = '';
          }}
        />
        <label className="check-field">
          <input type="checkbox" checked={d.shared} disabled={!!d.id && d.shared && !isAdmin} onChange={(e) => setD({ ...d, shared: e.target.checked })} />
          <span>Share with the team</span>
        </label>
        <p className="muted small">
          {formatted
            ? 'Formatted emails usually have their own sign-off, so your signature is only added if you tick it when sending.'
            : 'Your signature is added automatically when you send, so leave it out of the template.'}
        </p>
        {error && (
          <p className="field-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </Dialog>
  );
}
