// Runs every 5 minutes (Supabase scheduled job) and sends what's due, by each person's choices in
// Settings → App & notifications (Toronto time):
//   daily      - "How you did today", at their chosen hour on days with goals (or when they did anything)
//   weekly     - the week's summary with encouragement: Friday at their daily hour, or Monday 8 am
//   streaks    - "5 days in a row with every goal met", at their daily hour, on milestones
//   followups  - "You have 4 follow-ups today, 2 overdue", weekday mornings at their chosen hour
//   meetings   - a reminder before meetings booked in Hub (they organise or are invited to)
//   campaigns  - when a blast they sent finishes, and its opens and clicks a day later
//   research   - when research they started finishes
//   agent      - an hourly roundup of an AI agent's (Muse's) changes to their contacts
// ("assigned" is made by a database trigger; this worker pushes it.)
// Hourly ones go out on the first run of each hour. Each goes to the bell and to every device with push
// on, once (notifications are unique per period).
// For testing, { "force": { "userId": "…", "kind": "<one of the above>" } } runs one right away.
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
import { notify, pushPending } from '../_shared/push.ts';
import { adminClient } from '../_shared/supabase.ts';

type Db = ReturnType<typeof adminClient>;
type Biz = 'Real Estate' | 'Staging';
const BUSINESSES: Biz[] = ['Real Estate', 'Staging'];
interface Prefs {
  daily?: boolean;
  dailyHour?: number;
  weekly?: boolean;
  weeklyWhen?: 'fri' | 'mon';
  streaks?: boolean;
  followups?: boolean;
  followupsHour?: number;
  meetings?: boolean;
  meetingMinutes?: number;
  campaigns?: boolean;
  research?: boolean;
  assigned?: boolean;
  agent?: boolean;
}
const DEFAULTS: Required<Prefs> = {
  daily: true,
  dailyHour: 17,
  weekly: true,
  weeklyWhen: 'fri',
  streaks: false,
  followups: false,
  followupsHour: 8,
  meetings: false,
  meetingMinutes: 15,
  campaigns: false,
  research: false,
  assigned: false,
  agent: false,
};
type Person = { id: string; display_name: string; email: string; role: string; goals: GoalsByBusiness; prefs: Required<Prefs> };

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

// ---------------------------------------------------------------- streaks
const MILESTONE = (n: number) => n === 3 || n === 5 || (n >= 10 && n % 10 === 0);

async function streaks(db: Db, p: Person, today: string, force = false) {
  const counts = await countsFor(db, p.id, shiftDay(today, -70), today);
  const first = (p.display_name || '').split(' ')[0];
  const out = [];
  for (const b of BUSINESSES) {
    const g: Goals = p.goals?.[b] ?? {};
    if (!activeGoals(g).length || !goalDay(g, today)) continue;
    // Count back over goal days while every goal was met (days without goals don't break it).
    let n = 0;
    for (let d = today, i = 0; i < 70; d = shiftDay(d, -1), i++) {
      if (!goalDay(g, d)) continue;
      if (goalsMet(g, counts[b][d] ?? {}) < activeGoals(g).length) break;
      n++;
    }
    if (!(MILESTONE(n) || (force && n > 0))) continue;
    out.push(
      await notify(db, p.id, {
        kind: 'streak',
        period: `${b}:${today}`,
        title: `${n} days in a row`,
        body: `Every ${b} goal met ${n} ${goalDayWord(g)} running${first ? `, ${first}` : ''}. Keep it going!`,
        url: '/',
      }),
    );
  }
  return out;
}
const goalDayWord = (g: Goals) => (g.weekdaysOnly ? 'weekdays' : 'days');

// ---------------------------------------------------------------- morning follow-ups
async function followups(db: Db, p: Person, today: string) {
  const { data } = await db.from('contacts').select('business, follow_up_on').eq('assigned_to', p.id).is('archived_at', null).lte('follow_up_on', today).limit(2000);
  const rows = data ?? [];
  if (!rows.length) return null;
  const overdue = rows.filter((r) => r.follow_up_on < today).length;
  const by = BUSINESSES.map((b) => [b, rows.filter((r) => r.business === b).length] as const).filter(([, n]) => n > 0);
  const split = by.length > 1 ? ` ${by.map(([b, n]) => `${b} ${n}`).join(', ')}.` : '';
  return notify(db, p.id, {
    kind: 'followups',
    period: today,
    title: 'Today’s follow-ups',
    body: `You have ${rows.length} follow-up${rows.length === 1 ? '' : 's'} today${overdue ? `, ${overdue} overdue` : ''}.${split}`,
    url: '/prospects?followup=1&sort=followUp&assigned=me',
  });
}

// ---------------------------------------------------------------- meeting reminders
const KIND_NAME: Record<string, string> = { call: 'Call', meeting: 'Meeting', site_visit: 'Site visit' };
const TIME = new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, hour: 'numeric', minute: '2-digit' });

async function meetingReminders(db: Db, people: Person[], now: Date, forceUser?: string) {
  const wants = people.filter((p) => p.prefs.meetings || p.id === forceUser);
  if (!wants.length) return [];
  const longest = Math.max(...wants.map((p) => p.prefs.meetingMinutes), 60);
  const { data: meetings } = await db
    .from('meetings')
    .select('id, contact_id, organizer_id, kind, subject, starts_at, location, attendees, contacts(first_name, last_name, company)')
    .eq('status', 'scheduled')
    .gt('starts_at', now.toISOString())
    .lte('starts_at', new Date(now.getTime() + (forceUser ? 24 * 60 : longest) * 60_000).toISOString());
  const out = [];
  for (const m of meetings ?? []) {
    const mins = Math.round((Date.parse(m.starts_at) - now.getTime()) / 60_000);
    const invited = new Set((m.attendees as string[]).map((e) => e.toLowerCase()));
    for (const p of wants) {
      if (p.id !== m.organizer_id && !invited.has(p.email.toLowerCase())) continue;
      if (!forceUser && mins > p.prefs.meetingMinutes) continue;
      const c = m.contacts as unknown as { first_name: string; last_name: string; company: string } | null;
      const who = c ? `${c.first_name} ${c.last_name}`.trim() || c.company : 'a contact';
      out.push(
        await notify(db, p.id, {
          kind: 'meeting',
          period: m.id,
          title: `In ${mins} min: ${m.subject}`,
          body: `${KIND_NAME[m.kind] ?? 'Meeting'} with ${who} at ${TIME.format(new Date(m.starts_at))}${m.location ? ` · ${m.location}` : ''}`,
          url: `/contacts/${m.contact_id}#meetings`,
        }),
      );
    }
  }
  return out;
}

// ---------------------------------------------------------------- campaigns
async function campaignNotes(db: Db, people: Person[], now: Date, forceUser?: string) {
  const wants = new Map(people.filter((p) => p.prefs.campaigns || p.id === forceUser).map((p) => [p.id, p]));
  if (!wants.size) return [];
  const { data: done } = await db
    .from('campaigns')
    .select('id, name, sender_id, created_by, finished_at')
    .eq('status', 'sent')
    .gte('finished_at', new Date(now.getTime() - 48 * 3600_000).toISOString());
  const out = [];
  for (const c of done ?? []) {
    const { data: st } = await db.from('campaign_stats').select('*').eq('campaign_id', c.id).maybeSingle();
    const s = (st ?? {}) as Record<string, number>;
    const age = now.getTime() - Date.parse(c.finished_at);
    for (const uid of new Set([c.sender_id, c.created_by].filter(Boolean) as string[])) {
      if (!wants.has(uid)) continue;
      if (age < 6 * 3600_000) {
        const failed = (s.failed ?? 0) + (s.bounced ?? 0);
        out.push(
          await notify(db, uid, {
            kind: 'campaign_done',
            period: c.id,
            title: `Campaign sent: ${c.name}`,
            body: `${s.sent ?? 0} email${s.sent === 1 ? '' : 's'} went out${failed ? `; ${failed} couldn’t be delivered` : ''}. Opens and clicks follow in a day.`,
            url: `/campaigns/${c.id}`,
          }),
        );
      }
      if (age >= 24 * 3600_000) {
        const pct = s.sent ? Math.round(((s.opened ?? 0) / s.sent) * 100) : 0;
        out.push(
          await notify(db, uid, {
            kind: 'campaign_results',
            period: c.id,
            title: `${c.name}: after a day`,
            body: `${s.opened ?? 0} opened (${pct}%), ${s.clicked ?? 0} clicked, ${s.unsubscribed ?? 0} unsubscribed${s.bounced ? `, ${s.bounced} bounced` : ''}. Replies arrive in the sender’s Outlook.`,
            url: `/campaigns/${c.id}`,
          }),
        );
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------- research
async function researchDone(db: Db, people: Person[], now: Date, forceUser?: string) {
  const wants = new Set(people.filter((p) => p.prefs.research || p.id === forceUser).map((p) => p.id));
  if (!wants.size) return [];
  const { data: runs } = await db
    .from('research_runs')
    .select('id, kind, area, created_by, finished_at')
    .eq('status', 'done')
    .gte('finished_at', new Date(now.getTime() - (forceUser ? 7 * 24 : 6) * 3600_000).toISOString());
  const out = [];
  for (const r of runs ?? []) {
    if (!r.created_by || !wants.has(r.created_by)) continue;
    const { count } = await db.from('research_findings').select('id', { count: 'exact', head: true }).eq('run_id', r.id).eq('state', 'new');
    out.push(
      await notify(db, r.created_by, {
        kind: 'research_done',
        period: r.id,
        title: 'Research done',
        body: `${count ?? 0} new ${r.kind === 'developers' ? 'builder/developer leads' : 'development application leads'} in ${r.area} to review.`,
        url: '/research',
      }),
    );
  }
  return out;
}

// ---------------------------------------------------------------- AI agent (Muse) roundup
const VERB: Record<string, [string, string]> = {
  created: ['added a contact', 'added contacts'],
  call: ['logged a call', 'logged calls'],
  email: ['logged an email', 'logged emails'],
  meeting: ['logged a meeting', 'logged meetings'],
  note: ['added a note', 'added notes'],
  status_change: ['changed a status', 'changed statuses'],
  follow_up_done: ['completed a follow-up', 'completed follow-ups'],
  property_added: ['added a property', 'added properties'],
};

async function agentRoundup(db: Db, people: Person[], now: Date, hourKey: string, forceUser?: string) {
  const wants = new Map(people.filter((p) => p.prefs.agent || p.id === forceUser).map((p) => [p.id, p]));
  if (!wants.size) return [];
  const { data: agents } = await db.from('profiles').select('id, display_name').eq('is_agent', true);
  if (!agents?.length) return [];
  const names = new Map(agents.map((a) => [a.id, a.display_name || 'AI agent']));
  const { data: acts } = await db
    .from('activities')
    .select('kind, created_by, contact_id, contacts(first_name, last_name, company, assigned_to)')
    .in('created_by', agents.map((a) => a.id))
    .gte('created_at', new Date(now.getTime() - (forceUser ? 7 * 24 : 1) * 3600_000).toISOString())
    .limit(2000);
  // Who hears about each change: the contact's owner, or the admins when it has none.
  const admins = people.filter((p) => p.role === 'admin').map((p) => p.id);
  const per = new Map<string, { agent: string; kinds: Map<string, number>; contacts: Map<string, string> }>();
  for (const a of acts ?? []) {
    const c = a.contacts as unknown as { first_name: string; last_name: string; company: string; assigned_to: string | null } | null;
    const to = c?.assigned_to && !names.has(c.assigned_to) ? [c.assigned_to] : admins;
    for (const uid of to) {
      if (!wants.has(uid)) continue;
      const key = `${uid}|${a.created_by}`;
      const e = per.get(key) ?? { agent: names.get(a.created_by)!, kinds: new Map(), contacts: new Map() };
      e.kinds.set(a.kind, (e.kinds.get(a.kind) ?? 0) + 1);
      if (c) e.contacts.set(a.contact_id, `${c.first_name} ${c.last_name}`.trim() || c.company);
      per.set(key, e);
    }
  }
  const out = [];
  for (const [key, e] of per) {
    const [uid, agentId] = key.split('|');
    const total = [...e.kinds.values()].reduce((x, y) => x + y, 0);
    const what = [...e.kinds.entries()].map(([k, n]) => (VERB[k] ? `${n > 1 ? `${n} × ` : ''}${VERB[k][n > 1 ? 1 : 0]}` : `${n} ${k.replace(/_/g, ' ')}`)).join(', ');
    const who = [...e.contacts.values()].slice(0, 3).join(', ') + (e.contacts.size > 3 ? ` and ${e.contacts.size - 3} more` : '');
    const one = e.contacts.size === 1 ? [...e.contacts.keys()][0] : null;
    out.push(
      await notify(db, uid, {
        kind: 'agent_changes',
        period: `${agentId}:${hourKey}`,
        title: `${e.agent} made ${total} change${total === 1 ? '' : 's'}`,
        body: `${what[0].toUpperCase()}${what.slice(1)}: ${who}.`,
        url: one ? `/contacts/${one}` : '/',
      }),
    );
  }
  return out;
}

Deno.serve(async (req) => {
  if (req.headers.get('x-worker-secret') !== Deno.env.get('WORKER_SECRET')) return new Response('Forbidden', { status: 403 });
  const db = adminClient();
  const b = await req.json().catch(() => ({}));
  const now = new Date();
  const hour = torontoHour(now);
  const today = localDay(now);
  // Hourly notifications go out on the first run of each hour (this job runs every 5 minutes).
  const topOfHour = now.getUTCMinutes() < 5;
  const force: { userId?: string; kind?: string } = b.force ?? {};

  const { data: rows } = await db.from('profiles').select('id, display_name, email, role, goals, notify').eq('is_agent', false);
  const people: Person[] = (rows ?? []).map((r) => ({ ...r, goals: r.goals ?? {}, prefs: { ...DEFAULTS, ...(r.notify as Prefs) } }));
  const results: Record<string, unknown> = { hour, today };
  const run = async (name: string, fn: () => Promise<unknown>) => {
    try {
      results[name] = await fn();
    } catch (e) {
      console.error(name, e);
      results[name] = { error: (e as Error).message };
    }
  };

  if (force.userId) {
    const p = people.find((x) => x.id === force.userId);
    if (!p) return new Response('No such person', { status: 404 });
    const k = force.kind;
    if (k === 'daily') await run('daily', () => daily(db, p, today));
    if (k === 'weekly') await run('weekly', () => weekly(db, p, weekday(today) === 5 || weekday(today) === 6 ? weekStart(today) : shiftDay(weekStart(today), -7), true));
    if (k === 'streaks') await run('streaks', () => streaks(db, p, today, true));
    if (k === 'followups') await run('followups', () => followups(db, p, today));
    if (k === 'meetings') await run('meetings', () => meetingReminders(db, [p], now, p.id));
    if (k === 'campaigns') await run('campaigns', () => campaignNotes(db, [p], now, p.id));
    if (k === 'research') await run('research', () => researchDone(db, [p], now, p.id));
    if (k === 'agent') await run('agent', () => agentRoundup(db, [p], now, `test:${now.toISOString()}`, p.id));
    if (k === 'pending') await run('pending', () => pushPending(db));
    return new Response(JSON.stringify(results), { headers: { 'Content-Type': 'application/json' } });
  }

  // Every run: things that happen at a moment.
  await run('meetings', () => meetingReminders(db, people, now));
  await run('campaigns', () => campaignNotes(db, people, now));
  await run('research', () => researchDone(db, people, now));
  await run('pending', () => pushPending(db));

  if (topOfHour) {
    const hourKey = `${today}T${String(hour).padStart(2, '0')}`;
    await run('agent', () => agentRoundup(db, people, now, hourKey));
    const perPerson: Record<string, unknown>[] = [];
    for (const p of people) {
      const prefs = p.prefs;
      const done: Record<string, unknown> = { user: p.id };
      try {
        if (prefs.daily && hour === prefs.dailyHour) done.daily = await daily(db, p, today);
        if (prefs.streaks && hour === prefs.dailyHour) done.streaks = await streaks(db, p, today);
        if (prefs.followups && hour === prefs.followupsHour && weekday(today) >= 1 && weekday(today) <= 5) done.followups = await followups(db, p, today);
        // Weekly: Friday at the daily hour (this week, Monday to Friday), or Monday 8 am (last week).
        const fri = prefs.weeklyWhen !== 'mon' && weekday(today) === 5 && hour === prefs.dailyHour;
        const mon = prefs.weeklyWhen === 'mon' && weekday(today) === 1 && hour === 8;
        if (prefs.weekly && (fri || mon)) done.weekly = await weekly(db, p, fri ? weekStart(today) : shiftDay(weekStart(today), -7), true);
      } catch (e) {
        console.error(p.id, e);
        done.error = (e as Error).message;
      }
      if (Object.keys(done).length > 1) perPerson.push(done);
    }
    results.people = perPerson;
  }
  return new Response(JSON.stringify(results), { headers: { 'Content-Type': 'application/json' } });
});
