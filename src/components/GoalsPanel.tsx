import { useMemo, useState } from 'react';
import { Dialog } from './Dialog';
import {
  activeGoals,
  encouragement,
  GOAL_METRICS,
  goalDay,
  localDay,
  shiftDay,
  useGoalCounts,
  weekResult,
  weekStart,
  type Goals,
} from '../lib/goals';
import { useSession } from '../lib/session';
import type { Business } from '../types';

type View = 'today' | 'week' | 'last';
const DOW = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const pct = (done: number, target: number) => (target > 0 ? Math.min(100, Math.round((done / target) * 100)) : 0);

/** Dashboard: progress toward the signed-in person's daily goals, and this week's and last week's summaries. */
export function GoalsPanel({ refreshKey = 0 }: { refreshKey?: number }) {
  const { profile, business } = useSession();
  // Goals and their counts are kept separately for each business (the one picked in the sidebar).
  const goals = profile.goals[business] ?? {};
  const counts = useGoalCounts(profile.id, business, refreshKey);
  const [view, setView] = useState<View>('today');
  const [editing, setEditing] = useState(false);
  const today = localDay();
  const metrics = activeGoals(goals);
  const firstName = profile.displayName.split(' ')[0];

  const thisWeek = useMemo(() => (counts ? weekResult(goals, counts, weekStart(today), today) : null), [counts, goals, today]);
  const fullWeek = useMemo(() => (counts ? weekResult(goals, counts, weekStart(today)) : null), [counts, goals, today]);
  const lastWeek = useMemo(() => (counts ? weekResult(goals, counts, shiftDay(weekStart(today), -7)) : null), [counts, goals, today]);

  if (!metrics.length) {
    return (
      <section className="panel goals-panel goals-empty">
        <div>
          <h2>Daily goals · {business}</h2>
          <span className="muted small">
            Set targets like 5 calls and 6 emails a day for {business}, and Hub shows your progress here with a weekly summary. Each business has its own goals.
          </span>
        </div>
        <button type="button" className="btn small primary" onClick={() => setEditing(true)}>
          Set goals
        </button>
        {editing && <GoalsEditor onClose={() => setEditing(false)} />}
      </section>
    );
  }

  const todayCounts = counts?.[today] ?? {};
  const isGoalDay = goalDay(goals, today);
  const metToday = metrics.filter((m) => (todayCounts[m.kind] ?? 0) >= (goals[m.kind] ?? 0)).length;

  return (
    <section className="panel goals-panel">
      <div className="panel-head">
        <h2>
          {view === 'today' ? 'Today’s goals' : view === 'week' ? 'This week' : 'Last week'}
          <span className="goals-biz"> · {business}</span>
          {view === 'today' && counts && isGoalDay && (
            <span className={`goals-score ${metToday === metrics.length ? 'all' : ''}`}>
              {metToday === metrics.length ? 'All met' : `${metToday} of ${metrics.length} met`}
            </span>
          )}
        </h2>
        <div className="goals-tools">
          <div className="seg small" role="group" aria-label="Goals view">
            {(['today', 'week', 'last'] as View[]).map((v) => (
              <button key={v} type="button" aria-pressed={view === v} className={view === v ? 'on' : ''} onClick={() => setView(v)}>
                {v === 'today' ? 'Today' : v === 'week' ? 'This week' : 'Last week'}
              </button>
            ))}
          </div>
          <button type="button" className="link-btn small" onClick={() => setEditing(true)}>
            Edit goals
          </button>
        </div>
      </div>

      {!counts ? (
        <p className="muted">Loading…</p>
      ) : view === 'today' ? (
        <>
          <ul className="goal-bars">
            {metrics.map((m) => {
              const done = todayCounts[m.kind] ?? 0;
              const target = goals[m.kind] ?? 0;
              const met = done >= target;
              return (
                <li key={m.kind} className={met && isGoalDay ? 'met' : ''}>
                  <span className="goal-label">{m.label}</span>
                  <span className="goal-track" role="progressbar" aria-valuenow={done} aria-valuemin={0} aria-valuemax={target} aria-label={`${m.label}: ${done} of ${target}`}>
                    <span className="goal-fill" style={{ width: `${isGoalDay ? pct(done, target) : 0}%` }} />
                  </span>
                  <span className="goal-count">
                    {done}
                    <span className="muted"> / {target}</span>
                    {met && isGoalDay && <span className="goal-check" aria-label="met"> ✓</span>}
                  </span>
                </li>
              );
            })}
          </ul>
          <p className="muted small goal-note">
            {!isGoalDay
              ? 'No goals on weekends. Anything you do still counts toward the week.'
              : metToday === metrics.length
                ? `Every goal met today${firstName ? `, ${firstName}` : ''}. Nice work.`
                : nextUp(metrics, todayCounts, goals)}
          </p>
        </>
      ) : (
        <WeekView
          week={view === 'week' ? thisWeek! : lastWeek!}
          full={view === 'week' ? fullWeek! : lastWeek!}
          goals={goals}
          today={today}
          finished={view === 'last'}
          firstName={firstName}
        />
      )}
      {editing && <GoalsEditor onClose={() => setEditing(false)} />}
    </section>
  );
}

/** "3 more calls and 2 more emails to go." for the goals not yet met today. */
function nextUp(metrics: ReturnType<typeof activeGoals>, done: Partial<Record<string, number>>, goals: Goals) {
  const left = metrics
    .map((m) => ({ m, n: (goals[m.kind] ?? 0) - (done[m.kind] ?? 0) }))
    .filter((x) => x.n > 0)
    .map(({ m, n }) => `${n} more ${n === 1 ? m.one : m.many}`);
  if (!left.length) return '';
  return `${left.length > 1 ? `${left.slice(0, -1).join(', ')} and ${left[left.length - 1]}` : left[0]} to go today.`;
}

function WeekView({
  week,
  full,
  goals,
  today,
  finished,
  firstName,
}: {
  week: ReturnType<typeof weekResult>;
  full: ReturnType<typeof weekResult>;
  goals: Goals;
  today: string;
  finished: boolean;
  firstName: string;
}) {
  const label = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString('en-CA', { month: 'short', day: 'numeric' });
  // Weekday-only goals: leave the weekend columns out (anything done then still counts in the total).
  const shown = goals.weekdaysOnly ? 5 : 7;
  return (
    <>
      <p className="muted small goal-range">
        {label(week.days[0])} – {label(week.days[6])}
        {goals.weekdaysOnly ? ' · weekdays' : ''}
      </p>
      <div className="goal-week" style={{ ['--days' as string]: shown }}>
        <span />
        {week.days.slice(0, shown).map((d, i) => (
          <span key={d} className={`gw-head ${d === today ? 'today' : ''} ${goalDay(goals, d) ? '' : 'off'}`}>
            {DOW[i]}
          </span>
        ))}
        <span className="gw-head">Total</span>
        {full.rows.map((r) => {
          const daily = goals[r.kind] ?? 0;
          const soFar = week.rows.find((x) => x.kind === r.kind)!;
          const onPace = soFar.done >= soFar.target;
          return [
            <span key={`${r.kind}-l`} className="gw-label">
              {r.label}
            </span>,
            ...r.perDay.slice(0, shown).map((n, i) => {
              const d = week.days[i];
              const future = d > today;
              const met = goalDay(goals, d) && n >= daily;
              return (
                <span key={`${r.kind}-${d}`} className={`gw-cell ${met ? 'met' : ''} ${future ? 'future' : ''}`} title={`${r.label} on ${label(d)}: ${n}`}>
                  {future ? '' : n}
                </span>
              );
            }),
            <span key={`${r.kind}-t`} className={`gw-total ${r.done >= r.target ? 'met' : finished ? 'short' : onPace ? 'pace' : ''}`}>
              {r.done}
              <span className="muted">/{r.target}</span>
            </span>,
          ];
        })}
      </div>
      <p className="goal-cheer">{encouragement(finished ? full : week, finished, firstName)}</p>
    </>
  );
}

/** Set one business's daily targets; blank means no goal for that. */
export function GoalsEditor({ business: forBusiness, onClose }: { business?: Business; onClose: () => void }) {
  const { profile, business: sidebar, saveGoals } = useSession();
  const business = forBusiness ?? sidebar;
  const current = profile.goals[business] ?? {};
  const [draft, setDraft] = useState<Record<string, string>>(() =>
    Object.fromEntries(GOAL_METRICS.map((m) => [m.kind, current[m.kind] ? String(current[m.kind]) : ''])),
  );
  const [weekdaysOnly, setWeekdaysOnly] = useState(current.weekdaysOnly ?? true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  async function save() {
    const goals: Goals = { weekdaysOnly };
    for (const m of GOAL_METRICS) {
      const n = Math.round(Number(draft[m.kind]));
      if (draft[m.kind].trim() && (!Number.isFinite(n) || n < 0 || n > 200)) return setError(`${m.label}: enter a number from 0 to 200, or leave it blank.`);
      if (n > 0) goals[m.kind] = n;
    }
    setSaving(true);
    const err = await saveGoals(business, goals);
    setSaving(false);
    if (err) setError(err);
    else onClose();
  }

  return (
    <Dialog
      title={`Your daily goals · ${business}`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn primary" onClick={save} disabled={saving}>
            {saving ? 'Saving…' : 'Save goals'}
          </button>
        </>
      }
    >
      <p className="muted small">
        How many of each you aim for in a day in {business}. Leave one blank for no goal. Progress counts what you do in Hub with {business} contacts:
        calls and notes you log, emails you send or log, meetings you book or log, follow-ups you mark done and contacts you add.
      </p>
      <div className="goal-inputs">
        {GOAL_METRICS.map((m) => (
          <label key={m.kind} className="field">
            <span>{m.label} a day</span>
            <input type="number" inputMode="numeric" min={0} max={200} value={draft[m.kind]} placeholder="No goal" onChange={(e) => setDraft({ ...draft, [m.kind]: e.target.value })} />
          </label>
        ))}
      </div>
      <label className="check-field">
        <input type="checkbox" checked={weekdaysOnly} onChange={(e) => setWeekdaysOnly(e.target.checked)} />
        <span>Weekdays only (no goals on Saturday and Sunday)</span>
      </label>
      {error && <p className="field-error">{error}</p>}
    </Dialog>
  );
}
