import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useNotifications } from '../lib/notifications';

const ago = (iso: string) => {
  const mins = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  if (mins < 60 * 24) return `${Math.round(mins / 60)} h ago`;
  return new Date(iso).toLocaleDateString('en-CA', { month: 'short', day: 'numeric' });
};

/** The bell: unread count, and a panel with every notification (opening it marks them read). */
export function NotificationBell() {
  const { items, unread, markAllRead, clearAll } = useNotifications();
  const [open, setOpen] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const navigate = useNavigate();

  // Close on a click outside or Escape.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!panel.current?.contains(e.target as Node) && !button.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const toggle = () => {
    const next = !open;
    setOpen(next);
    // Seeing them counts as reading them; the unread ones stay highlighted until the panel closes.
    if (next && unread) setTimeout(markAllRead, 1500);
  };

  return (
    <>
      <button ref={button} type="button" className={`theme-btn bell-btn ${open ? 'active' : ''}`} onClick={toggle} aria-label={unread ? `Notifications, ${unread} unread` : 'Notifications'} aria-expanded={open} title="Notifications">
        <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
          <path d="M10.3 21a1.9 1.9 0 0 0 3.4 0" />
        </svg>
        {unread > 0 && <span className="bell-count">{unread > 9 ? '9+' : unread}</span>}
        <span className="theme-label">Alerts</span>
      </button>
      {open && (
        <div ref={panel} className="bell-panel" role="dialog" aria-label="Notifications">
          <div className="bell-head">
            <strong>Notifications</strong>
            <span className="bell-tools">
              {items && items.length > 0 && (
                <button type="button" className="link-btn small" onClick={clearAll}>
                  Clear all
                </button>
              )}
              <Link to="/settings#notifications" className="link-btn small" onClick={() => setOpen(false)}>
                Settings
              </Link>
            </span>
          </div>
          {items === null ? (
            <p className="muted small bell-empty">Loading…</p>
          ) : items.length === 0 ? (
            <div className="bell-empty">
              <p>No notifications yet.</p>
              <p className="muted small">
                Your “How you did today” and weekly summaries will show here. <Link to="/settings#notifications" onClick={() => setOpen(false)}>Choose notifications</Link>
              </p>
            </div>
          ) : (
            <ul className="bell-list">
              {items.map((n) => (
                <li key={n.id} className={n.readAt ? '' : 'unread'}>
                  <button
                    type="button"
                    onClick={() => {
                      setOpen(false);
                      navigate(n.url || '/');
                    }}
                  >
                    <span className="bell-title">{n.title}</span>
                    <span className="bell-body">{n.body}</span>
                    <span className="muted small">{ago(n.createdAt)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </>
  );
}
