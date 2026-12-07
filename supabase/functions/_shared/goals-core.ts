/**
 * Daily productivity goals: the parts shared by the app (src/lib/goals.ts) and the notification sender
 * (notify-worker), so both count and word things the same way. No imports, so it runs in both.
 *
 * Goals are counted from the activities a person creates in Hub: calls and notes they log, emails sent or
 * logged, meetings booked or logged, follow-ups marked done and contacts added, separately per business.
 */
export const GOAL_METRICS = [
  { kind: 'call', label: 'Calls', one: 'call', many: 'calls' },
  { kind: 'email', label: 'Emails', one: 'email', many: 'emails' },
  { kind: 'meeting', label: 'Meetings', one: 'meeting', many: 'meetings' },
  { kind: 'follow_up_done', label: 'Follow-ups done', one: 'follow-up', many: 'follow-ups' },
  { kind: 'note', label: 'Notes', one: 'note', many: 'notes' },
  { kind: 'created', label: 'Contacts added', one: 'contact added', many: 'contacts added' },
] as const;
export type GoalKind = (typeof GOAL_METRICS)[number]['kind'];

export type Goals = Partial<Record<GoalKind, number>> & { weekdaysOnly?: boolean };
/** Goals are set separately for each business. */
export type GoalsByBusiness = Partial<Record<'Real Estate' | 'Staging', Goals>>;

/** The goals that are set (a target above zero), in display order. */
export const activeGoals = (g: Goals) => GOAL_METRICS.filter((m) => (g[m.kind] ?? 0) > 0);

/** Hub works in Ontario: days are Toronto calendar days, the same in the browser and on the server. */
export const TIME_ZONE = 'America/Toronto';
const DAY_FMT = new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' });
/** The Toronto calendar day (YYYY-MM-DD) of a moment, today by default. */
export const localDay = (d: Date = new Date()) => DAY_FMT.format(d);
export const shiftDay = (day: string, n: number) => {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const weekdayOf = (day: string) => new Date(`${day}T12:00:00Z`).getUTCDay();
/** Monday of the week a day is in. */
export const weekStart = (day: string) => shiftDay(day, -((weekdayOf(day) + 6) % 7));
export const isWeekday = (day: string) => {
  const w = weekdayOf(day);
  return w !== 0 && w !== 6;
};
/** Does a day carry goals? (Weekends don't, when goals are for weekdays only.) */
export const goalDay = (g: Goals, day: string) => !g.weekdaysOnly || isWeekday(day);

/** Counts by day and activity kind: counts[day][kind]. */
export type DayCounts = Record<string, Partial<Record<GoalKind, number>>>;

export interface WeekResult {
  start: string;
  days: string[];
  /** Goal days in the week (all of them for a past week; for this week, so far including today). */
  goalDays: number;
  rows: { kind: GoalKind; label: string; one: string; many: string; done: number; target: number; perDay: number[] }[];
  /** Days where every daily goal was met. */
  perfectDays: number;
}

/** A week's totals against its goals. With `upTo`, only days up to then count toward the target. */
export function weekResult(goals: Goals, counts: DayCounts, start: string, upTo?: string): WeekResult {
  const days = Array.from({ length: 7 }, (_, i) => shiftDay(start, i));
  const counted = days.filter((d) => goalDay(goals, d) && (!upTo || d <= upTo));
  const rows = activeGoals(goals).map((m) => {
    const perDay = days.map((d) => counts[d]?.[m.kind] ?? 0);
    return { kind: m.kind, label: m.label, one: m.one, many: m.many, done: perDay.reduce((a, b) => a + b, 0), target: (goals[m.kind] ?? 0) * counted.length, perDay };
  });
  const perfectDays = counted.filter((d) => rows.length > 0 && rows.every((r) => (counts[d]?.[r.kind] ?? 0) >= (goals[r.kind] ?? 0))).length;
  return { start, days, goalDays: counted.length, rows, perfectDays };
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * A few warm, specific sentences about a week. For the current week, targets are "so far" (goal days up
 * to today), so it talks about pace rather than the whole week.
 */
export function encouragement(w: WeekResult, finished: boolean, firstName: string): string {
  const name = firstName ? `, ${firstName}` : '';
  if (!w.rows.length) return '';
  if (!finished && w.goalDays === 0) return `No goal days yet this week${name}. Anything you do now is a head start.`;
  const total = w.rows.reduce((a, r) => a + r.done, 0);
  if (total === 0) {
    return finished
      ? `A quiet week${name}. A fresh one starts now, and the first call is always the hardest. One at a time, you’ve got this.`
      : `Nothing logged yet this week${name}. Start with one call: momentum builds from there.`;
  }
  const ratio = (r: WeekResult['rows'][number]) => r.done / Math.max(r.target, 1);
  const met = w.rows.filter((r) => r.done >= r.target);
  const short = w.rows.filter((r) => r.done < r.target).sort((a, b) => ratio(a) - ratio(b));
  const list = (rows: WeekResult['rows']) => rows.map((r) => `${r.done} of ${r.target} ${r.many}`).join(' and ');
  const parts: string[] = [];

  if (!short.length) {
    parts.push(finished ? `You hit every goal this week${name}. That kind of consistency is what fills a pipeline.` : `Right on pace${name}: every goal is on track so far this week.`);
    const over = w.rows.filter((r) => r.done > r.target);
    if (over.length) parts.push(`You went past your target on ${over.map((r) => r.many).join(' and ')}.`);
  } else {
    if (met.length) {
      parts.push(finished ? `Nice work on ${met.map((r) => r.many).join(' and ')}${name}: goal met.` : `You’re on pace for ${met.map((r) => r.many).join(' and ')}${name}.`);
    } else if (short.every((r) => ratio(r) >= 0.8)) {
      parts.push(`${finished ? 'So close this week' : 'Nearly on pace'}${name}: ${list(short)}.`);
    } else {
      parts.push(`${finished ? 'This week' : 'So far this week'}${name}: ${list(short)}.`);
    }
    const gap = short[0];
    const left = gap.target - gap.done;
    parts.push(
      finished
        ? `${gap.label} ended ${left} short, so that’s a good one to lead with next week.`
        : `You’re ${plural(left, gap.one, gap.many)} behind pace. A few before lunch will catch you up.`,
    );
  }
  if (w.perfectDays >= 2) parts.push(`${w.perfectDays} days with every goal met${finished ? '' : ' so far'}.`);
  return parts.join(' ');
}

/** One line about a day against its goals, e.g. "4 of 5 calls, 6 of 6 emails ✓". */
export function dayLine(goals: Goals, counts: Partial<Record<GoalKind, number>>) {
  return activeGoals(goals)
    .map((m) => {
      const done = counts[m.kind] ?? 0;
      const target = goals[m.kind] ?? 0;
      return `${done} of ${target} ${m.many}${done >= target ? ' ✓' : ''}`;
    })
    .join(', ');
}

/** How many of the day's goals were met. */
export const goalsMet = (goals: Goals, counts: Partial<Record<GoalKind, number>>) => activeGoals(goals).filter((m) => (counts[m.kind] ?? 0) >= (goals[m.kind] ?? 0)).length;
