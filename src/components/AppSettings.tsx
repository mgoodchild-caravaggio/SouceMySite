import { useEffect, useRef, useState } from 'react';
import { callFunction } from '../lib/outlook';
import { currentSubscription, disablePush, enablePush, myDevices, removeDevice, type NotifyPrefs, type PushDevice } from '../lib/notifications';
import { isInstalled, isIosSafari, platform, pushSupported, useInstallOffer } from '../lib/pwa';
import { useSession } from '../lib/session';

const HOURS = [15, 16, 17, 18, 19, 20];
const hourLabel = (h: number) => `${h > 12 ? h - 12 : h}:00 ${h >= 12 ? 'p.m.' : 'a.m.'}`;

/** Settings → App & notifications: install Hub, turn on push on this device, and choose notifications. */
export function AppSettings() {
  const { profile, saveNotify } = useSession();
  const offer = useInstallOffer();
  const installed = isInstalled();
  const p = platform();
  const [subscribed, setSubscribed] = useState<boolean | null>(null);
  const [permission, setPermission] = useState<NotificationPermission | 'unsupported'>(pushSupported() ? Notification.permission : 'unsupported');
  const [devices, setDevices] = useState<PushDevice[]>([]);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [prefs, setPrefs] = useState<NotifyPrefs>(profile.notify);
  const [saved, setSaved] = useState('');

  const refresh = async () => {
    setSubscribed(pushSupported() ? !!(await currentSubscription().catch(() => null)) : false);
    setPermission(pushSupported() ? Notification.permission : 'unsupported');
    setDevices(await myDevices());
  };
  useEffect(() => {
    refresh();
  }, []);

  const run = async (label: string, fn: () => Promise<unknown>, ok?: string) => {
    setBusy(label);
    setMsg(null);
    try {
      await fn();
      if (ok) setMsg({ ok: true, text: ok });
    } catch (e) {
      const m = (e as Error).message;
      setMsg({
        ok: false,
        text:
          m === 'denied'
            ? 'Notifications are blocked for Hub on this device. Allow them in your settings (see below), then try again.'
            : m,
      });
    }
    await refresh();
    setBusy('');
  };

  // Each change builds on the latest choices, even when two are made in quick succession.
  const latest = useRef(profile.notify);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const savePrefs = async (patch: Partial<NotifyPrefs>) => {
    const next = { ...latest.current, ...patch };
    latest.current = next;
    setPrefs(next);
    // Saves go one after another, so a quick second change can't be overwritten by the first.
    const run = queue.current.then(() => saveNotify(next));
    queue.current = run.then(() => undefined);
    const err = await run;
    setSaved(err ? `Couldn't save: ${err}` : 'Saved.');
    setTimeout(() => setSaved(''), 2000);
  };

  // Push needs the app installed on iPhone/iPad.
  const needsInstallFirst = p === 'ios' && !installed;

  return (
    <section className="panel" id="notifications">
      <h2>App & notifications</h2>

      <div className="mailbox-card">
        <h3>1. Install Hub {installed && <span className="tag ok-tag">Installed</span>}</h3>
        {installed ? (
          <p className="muted small">You’re using Hub as an installed app on this device.</p>
        ) : (
          <>
            <p className="muted small">Installed, Hub opens from your home screen like an app, full screen, and can send notifications.</p>
            {offer.canPrompt && (
              <button type="button" className="btn small primary" onClick={() => offer.prompt()}>
                Install Hub
              </button>
            )}
            <details className="howto" open={p !== 'desktop'}>
              <summary>How to install</summary>
              <ul>
                <li>
                  <strong>iPhone or iPad:</strong> open Hub in <strong>Safari</strong>, tap the <strong>Share</strong> button (the square with an arrow), scroll
                  down and tap <strong>Add to Home Screen</strong>, then <strong>Add</strong>. Open Hub from the new icon. (iOS 16.4 or later.)
                  {p === 'ios' && !isIosSafari() && <em> You’re not in Safari now: open this page in Safari first.</em>}
                </li>
                <li>
                  <strong>Android:</strong> in Chrome, tap the menu <strong>⋮</strong>, then <strong>Install app</strong> (or <strong>Add to Home screen</strong>).
                </li>
                <li>
                  <strong>Computer:</strong> in Chrome or Edge, click the install icon at the right of the address bar, or the menu, then{' '}
                  <strong>Install Hub</strong>.
                </li>
              </ul>
            </details>
          </>
        )}
      </div>

      <div className="mailbox-card">
        <h3>
          2. Notifications on this device {subscribed && <span className="tag ok-tag">On</span>}
        </h3>
        {permission === 'unsupported' || needsInstallFirst ? (
          <p className="muted small">
            {needsInstallFirst
              ? 'On iPhone and iPad, notifications work once Hub is installed: add it to your Home Screen (step 1), open it from there, and come back here.'
              : 'This browser can’t show notifications from websites. Try Chrome, Edge, Firefox or Safari, or install Hub.'}
          </p>
        ) : subscribed ? (
          <>
            <p className="muted small">This device gets Hub’s notifications. They also show in the bell in Hub.</p>
            <div className="inline-actions">
              <button
                type="button"
                className="btn small"
                disabled={!!busy}
                onClick={() => run('test', () => callFunction('notify-test'), 'Test sent. It should arrive in a few seconds.')}
              >
                {busy === 'test' ? 'Sending…' : 'Send a test notification'}
              </button>
              <button type="button" className="btn small danger-outline" disabled={!!busy} onClick={() => run('off', disablePush, 'Notifications are off on this device.')}>
                Turn off on this device
              </button>
            </div>
          </>
        ) : (
          <>
            <p className="muted small">
              Turn on to get notifications on this {p === 'desktop' ? 'computer' : 'phone'}, even when Hub isn’t open. Your {p === 'desktop' ? 'browser' : 'phone'} will
              ask you to allow them.
            </p>
            <button type="button" className="btn small primary" disabled={!!busy} onClick={() => run('on', enablePush, 'Notifications are on. Send yourself a test to check.')}>
              {busy === 'on' ? 'Turning on…' : 'Turn on notifications'}
            </button>
            {permission === 'denied' && (
              <p className="notice warn small">
                Notifications are blocked for Hub. To allow them:{' '}
                {p === 'ios'
                  ? 'open the Settings app, tap Notifications, then Hub, and turn on Allow Notifications.'
                  : p === 'android'
                    ? 'long-press the Hub icon, tap App info, then Notifications, and turn them on.'
                    : 'click the icon at the left of the address bar, set Notifications to Allow, and reload the page.'}
              </p>
            )}
          </>
        )}
        {msg && <p className={`notice small ${msg.ok ? 'ok' : 'warn'}`}>{msg.text}</p>}
        {devices.length > 0 && (
          <div className="devices">
            <span className="muted small">Your devices with notifications on:</span>
            <ul className="key-list">
              {devices.map((d) => (
                <li key={d.id}>
                  <span>
                    {d.device || 'Device'}
                    <span className="muted small"> · since {new Date(d.createdAt).toLocaleDateString('en-CA', { month: 'short', day: 'numeric' })}</span>
                  </span>
                  <button type="button" className="link-btn small danger-text" onClick={() => removeDevice(d.id).then(refresh)}>
                    Remove
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>

      <div className="mailbox-card">
        <h3>3. Choose your notifications</h3>
        <h4 className="notify-group">Goals</h4>
        <p className="muted small">These show in the bell in Hub, and on every device where notifications are on. Times are Toronto time.</p>
        <label className="check-field">
          <input type="checkbox" checked={prefs.daily} onChange={(e) => savePrefs({ daily: e.target.checked })} />
          <span>
            <strong>How you did today</strong>: your calls, emails and other goals for each business, on weekdays (and any day you worked) at{' '}
            <select value={prefs.dailyHour} aria-label="Time" onChange={(e) => savePrefs({ dailyHour: Number(e.target.value) })}>
              {HOURS.map((h) => (
                <option key={h} value={h}>
                  {hourLabel(h)}
                </option>
              ))}
            </select>
          </span>
        </label>
        <label className="check-field">
          <input type="checkbox" checked={prefs.weekly} onChange={(e) => savePrefs({ weekly: e.target.checked })} />
          <span>
            <strong>Weekly summary</strong>: the week against your goals, with a word of encouragement, on{' '}
            <select value={prefs.weeklyWhen} aria-label="When" onChange={(e) => savePrefs({ weeklyWhen: e.target.value as 'fri' | 'mon' })}>
              <option value="fri">Friday afternoon (with the daily one)</option>
              <option value="mon">Monday at 8:00 a.m. (about last week)</option>
            </select>
          </span>
        </label>
        <label className="check-field">
          <input type="checkbox" checked={prefs.streaks} onChange={(e) => savePrefs({ streaks: e.target.checked })} />
          <span>
            <strong>Streaks</strong>: “5 days in a row with every goal met”, on milestones (3, 5, 10 days…), with the daily summary
          </span>
        </label>
        <h4 className="notify-group">Your work</h4>
        <label className="check-field">
          <input type="checkbox" checked={prefs.followups} onChange={(e) => savePrefs({ followups: e.target.checked })} />
          <span>
            <strong>Morning follow-ups</strong>: “You have 4 follow-ups today, 2 overdue”, weekdays at{' '}
            <select value={prefs.followupsHour} aria-label="Follow-ups time" onChange={(e) => savePrefs({ followupsHour: Number(e.target.value) })}>
              {[6, 7, 8, 9, 10].map((h) => (
                <option key={h} value={h}>
                  {hourLabel(h)}
                </option>
              ))}
            </select>
          </span>
        </label>
        <label className="check-field">
          <input type="checkbox" checked={prefs.meetings} onChange={(e) => savePrefs({ meetings: e.target.checked })} />
          <span>
            <strong>Meeting reminders</strong>: before calls, meetings and site visits booked in Hub, with the contact’s name and a link to them,{' '}
            <select value={prefs.meetingMinutes} aria-label="Minutes before" onChange={(e) => savePrefs({ meetingMinutes: Number(e.target.value) })}>
              {[10, 15, 30, 60].map((m) => (
                <option key={m} value={m}>
                  {m === 60 ? '1 hour' : `${m} minutes`} before
                </option>
              ))}
            </select>
          </span>
        </label>
        <label className="check-field">
          <input type="checkbox" checked={prefs.assigned} onChange={(e) => savePrefs({ assigned: e.target.checked })} />
          <span>
            <strong>Assigned to you</strong>: when someone assigns you a contact or prospect
          </span>
        </label>
        <h4 className="notify-group">Results</h4>
        <label className="check-field">
          <input type="checkbox" checked={prefs.campaigns} onChange={(e) => savePrefs({ campaigns: e.target.checked })} />
          <span>
            <strong>Campaign finished</strong>: how many emails went out, then the opens and clicks a day later
          </span>
        </label>
        <label className="check-field">
          <input type="checkbox" checked={prefs.research} onChange={(e) => savePrefs({ research: e.target.checked })} />
          <span>
            <strong>Research done</strong>: “12 new leads in Durham to review”
          </span>
        </label>
        <label className="check-field">
          <input type="checkbox" checked={prefs.agent} onChange={(e) => savePrefs({ agent: e.target.checked })} />
          <span>
            <strong>AI agent changes</strong>: an hourly roundup of what Muse (or another agent) changed on your contacts{profile.role === 'admin' ? ', and on contacts with no owner' : ''}
          </span>
        </label>
        {saved && <span className="muted small">{saved}</span>}
      </div>
    </section>
  );
}
