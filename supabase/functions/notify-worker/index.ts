// Runs every hour (Supabase scheduled job). Sends each person what's due in this Toronto hour, by their
// choices in Settings → Notifications:
//   daily  - "How you did today", at their chosen hour on days that carry goals (or when they did anything)
//   weekly - the week's summary with encouragement: Friday at their daily hour (this week), or Monday at
//            8 am (last week)
// Each goes to the bell and to every device with push on, once (notifications are unique per period).
// For testing, { "force": { "userId": "…", "kind": "daily" | "weekly" } } sends one right away.
import {
  activeGoals,
  dayLine,
  encouragement,
  goalDay,
  goalsMet,
  GOAL_METRICS,
  localDay,
  shiftDay,
  weekResult,
  weekStart,
  type DayCounts,
  type GoalKind,
  type Goals,
  type GoalsByBusiness,
} from '../_shared/goals-core.ts';
import { TIME_ZONE, torontoToUtc } from '../_shared/microsoft.ts';
import { notify } from '../_shared/push.ts';
import { adminClient } from '../_shared/supabase.ts';

type Db = ReturnType<typeof adminClient>;
type Biz = 'Real Estate' | 'Staging';
const BUSINESSES: Biz[] = ['Real Estate', 'Staging'];
interface Prefs {
  daily?: boolean;
  dailyHour?: number;
  weekly?: boolean;
  weeklyWhen?: 'fri' | 'mon';
}
const DEFAULTS: Required<Prefs> = { daily: true, dailyHour: 17, weekly: true, weeklyWhen: 'fri' };

const torontoHour = (d = new Date()) => Number(new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, hour: '2-digit', hourCycle: 'h23' }).format(d));
const weekday = (day: string) => new Date(`${day}T12:00:00Z`).getUTCDay(); // 0 Sunday … 6 Saturday

/** A person's counts per business and day, between two Toronto days (inclusive). */
async function countsFor(db: Db, userId: string, from: string, to: string) {
  const { data, error } = await db
    .from('activities')
    .select('kind, occurred_at, contacts!inner(business)')
    .eq('created_by', userId)
    .in('kind', GOAL_METRICS.map((m) => m.kind))
    .gte('occurred_at', torontoToUtc(`${from}T00:00:00`))
    .lt('occurred_at', torontoToUtc(`${shiftDay(to, 1)}T00:00:00`))
    .limit(10000);
  if (error) throw error;
  const out: Record<Biz, DayCounts> = { 'Real Estate': {}, Staging: {} };
  for (const r of data ?? []) {
    const biz = (r.contacts as unknown as { business: Biz }).business;
    const day = localDay(new Date(r.occurred_at as string));
    const k = r.kind as GoalKind;
    ((out[biz] ??= {})[day] ??= {})[k] = (out[biz][day]?.[k] ?? 0) + 1;
  }
  return out;
}

/** "3 calls, 2 emails" for a day without goals. */
const tally = (c: Partial<Record<GoalKind, number>>) =>
  GOAL_METRICS.filter((m) => (c[m.kind] ?? 0) > 0)
    .map((m) => `${c[m.kind]} ${c[m.kind] === 1 ? m.one : m.many}`)
    .join(', ');

async function daily(db: Db, p: { id: string; display_name: string; goals: GoalsByBusiness }, day: string) {
  const counts = await countsFor(db, p.id, day, day);
  const lines: string[] = [];
  let withGoals = 0;
  let allMet = true;
  for (const b of BUSINESSES) {
    const g: Goals = p.goals?.[b] ?? {};
    const c = counts[b][day] ?? {};
    if (activeGoals(g).length && goalDay(g, day)) {
      withGoals++;
      if (goalsMet(g, c) < activeGoals(g).length) allMet = false;
      lines.push(`${b}: ${dayLine(g, c)}`);
    } else if (tally(c)) {
      lines.push(`${b}: ${tally(c)}`);
    }
  }
  if (!lines.length) return null; // nothing to report (e.g. a weekend with weekday goals and nothing done)
  const first = (p.display_name || '').split(' ')[0];
  const close = !withGoals ? 'Nice work today.' : allMet ? `Every goal met${first ? `, ${first}` : ''}. Nice work!` : 'Tomorrow’s a fresh start.';
  return notify(db, p.id, { kind: 'daily_summary', period: day, title: 'How you did today', body: `${lines.join('\n')}\n${close}`, url: '/' });
}

async function weekly(db: Db, p: { id: string; display_name: string; goals: GoalsByBusiness }, start: string, finished: boolean) {
  const end = shiftDay(start, 6);
  const counts = await countsFor(db, p.id, start, end);
  const first = (p.display_name || '').split(' ')[0];
  const lines: string[] = [];
  const weeks: { b: Biz; w: ReturnType<typeof weekResult> }[] = [];
  for (const b of BUSINESSES) {
    const g: Goals = p.goals?.[b] ?? {};
    if (!activeGoals(g).length) continue;
    const w = weekResult(g, counts[b], start);
    weeks.push({ b, w });
    lines.push(`${b}: ${w.rows.map((r) => `${r.done} of ${r.target} ${r.many}${r.done >= r.target ? ' ✓' : ''}`).join(', ')}`);
  }
  // The encouragement speaks to the business that most needs it (or the first, when every goal was met),
  // naming it when there are goals in both.
  const score = (w: ReturnType<typeof weekResult>) => Math.min(...w.rows.map((r) => r.done / Math.max(r.target, 1)));
  const focus = [...weeks].sort((x, y) => score(x.w) - score(y.w))[0];
  const allMet = weeks.every(({ w }) => w.rows.every((r) => r.done >= r.target));
  let cheer = '';
  if (allMet && weeks.length > 1) cheer = `You hit every goal in both businesses this week${first ? `, ${first}` : ''}. That kind of consistency is what fills a pipeline.`;
  else if (focus) cheer = `${weeks.length > 1 ? `${focus.b}: ` : ''}${encouragement(focus.w, finished, first)}`;
  if (!lines.length) {
    // No goals: a plain tally of the week.
    for (const b of BUSINESSES) {
      const sum: Partial<Record<GoalKind, number>> = {};
      for (const c of Object.values(counts[b])) for (const [k, n] of Object.entries(c)) sum[k as GoalKind] = (sum[k as GoalKind] ?? 0) + (n ?? 0);
      if (tally(sum)) lines.push(`${b}: ${tally(sum)}`);
    }
    if (!lines.length) return null;
  }
  const label = new Date(`${start}T12:00:00Z`).toLocaleDateString('en-CA', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  return notify(db, p.id, {
    kind: 'weekly_summary',
    period: start,
    title: finished ? `Your week (from ${label})` : 'Your week so far',
    body: [cheer, ...lines].filter(Boolean).join('\n'),
    url: '/',
  });
}

Deno.serve(async (req) => {
  if (req.headers.get('x-worker-secret') !== Deno.env.get('WORKER_SECRET')) return new Response('Forbidden', { status: 403 });
  const db = adminClient();
  const b = await req.json().catch(() => ({}));
  const now = new Date();
  const hour = torontoHour(now);
  const today = localDay(now);

  const { data: people } = await db.from('profiles').select('id, display_name, goals, notify').eq('is_agent', false);
  const results: Record<string, unknown>[] = [];
  for (const p of people ?? []) {
    const prefs = { ...DEFAULTS, ...(p.notify as Prefs) };
    const forced = b.force?.userId === p.id ? String(b.force.kind) : '';
    if (b.force && !forced) continue;
    try {
      if (forced === 'daily' || (!forced && prefs.daily && hour === prefs.dailyHour)) {
        results.push({ user: p.id, daily: await daily(db, p, today) });
      }
      // Weekly: Friday at the daily hour (this week, Monday to Friday), or Monday 8 am (last week).
      const fri = prefs.weeklyWhen !== 'mon' && weekday(today) === 5 && hour === prefs.dailyHour;
      const mon = prefs.weeklyWhen === 'mon' && weekday(today) === 1 && hour === 8;
      if (forced === 'weekly' || (!forced && prefs.weekly && (fri || mon))) {
        // Friday (or Saturday): this week. Any other day (Monday's summary, or a test): the last full week.
        const start = weekday(today) === 5 || weekday(today) === 6 ? weekStart(today) : shiftDay(weekStart(today), -7);
        results.push({ user: p.id, weekly: await weekly(db, p, start, true) });
      }
    } catch (e) {
      console.error(p.id, e);
      results.push({ user: p.id, error: (e as Error).message });
    }
  }
  return new Response(JSON.stringify({ hour, today, results }), { headers: { 'Content-Type': 'application/json' } });
});
