import { useCallback, useEffect, useState } from 'react';
import { supabase } from './supabase';
import { GOAL_METRICS, localDay, shiftDay, weekStart, type DayCounts, type GoalKind } from '../../supabase/functions/_shared/goals-core';
import type { Business } from '../types';

// The goal logic is shared with the notification sender; see goals-core.ts.
export * from '../../supabase/functions/_shared/goals-core';

/** The signed-in person's goal activity in one business, from the start of last week until now. */
export function useGoalCounts(userId: string, business: Business, refreshKey = 0) {
  const [counts, setCounts] = useState<DayCounts | null>(null);
  const load = useCallback(async () => {
    const from = new Date(`${shiftDay(weekStart(localDay()), -8)}T12:00:00Z`);
    const { data } = await supabase
      .from('activities')
      .select('kind, occurred_at, contacts!inner(business)')
      .eq('created_by', userId)
      .eq('contacts.business', business)
      .in('kind', GOAL_METRICS.map((m) => m.kind))
      .gte('occurred_at', from.toISOString())
      .limit(10000);
    const out: DayCounts = {};
    for (const r of data ?? []) {
      const day = localDay(new Date(r.occurred_at as string));
      const k = r.kind as GoalKind;
      (out[day] ??= {})[k] = (out[day][k] ?? 0) + 1;
    }
    setCounts(out);
  }, [userId, business]);
  useEffect(() => {
    setCounts(null);
    load();
  }, [load, refreshKey]);
  // Keep it current when coming back to the tab.
  useEffect(() => {
    const onFocus = () => document.visibilityState === 'visible' && load();
    document.addEventListener('visibilitychange', onFocus);
    return () => document.removeEventListener('visibilitychange', onFocus);
  }, [load]);
  return counts;
}
