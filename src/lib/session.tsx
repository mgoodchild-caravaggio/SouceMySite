import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import type { Session } from '@supabase/supabase-js';
import { supabase } from './supabase';
import type { Business } from '../types';
import type { Goals, GoalsByBusiness } from './goals';
import { DEFAULT_NOTIFY, type NotifyPrefs } from './notifications';

export interface Profile {
  id: string;
  email: string;
  displayName: string;
  role: 'admin' | 'member';
  currentBusiness: Business;
  /** Added to the end of Real Estate emails sent from Hub. */
  signature: string;
  /** Added to the end of Staging emails (a different company and mailbox). */
  signatureStaging: string;
  /** An AI agent (e.g. Muse) working through Hub's MCP server: it can't sign in or be assigned work. */
  isAgent: boolean;
  /** Daily productivity goals for each business (see lib/goals.ts). */
  goals: GoalsByBusiness;
  /** Which notifications they want, and when. */
  notify: NotifyPrefs;
}

/** The signature for emails about one business. */
export const signatureFor = (p: Profile, b: Business) => (b === 'Staging' ? p.signatureStaging : p.signature);

interface SessionValue {
  session: Session;
  profile: Profile;
  /** Everyone's profiles, for "assigned to" and "by whom". */
  people: Profile[];
  business: Business;
  setBusiness: (b: Business) => void;
  /** Saves the signed-in user's display name. Returns an error message, or '' on success. */
  rename: (name: string) => Promise<string>;
  /** Saves the signed-in user's email signature for one business. Returns an error message, or '' on success. */
  saveSignature: (signature: string, business: Business) => Promise<string>;
  /** Saves the signed-in user's daily goals for one business. Returns an error message, or '' on success. */
  saveGoals: (business: Business, goals: Goals) => Promise<string>;
  /** Saves the signed-in user's notification choices. */
  saveNotify: (notify: NotifyPrefs) => Promise<string>;
}

const SessionContext = createContext<SessionValue | null>(null);

interface ProfileRow {
  id: string;
  email: string;
  display_name: string;
  role: 'admin' | 'member';
  current_business: Business;
  signature: string;
  signature_staging: string;
  is_agent: boolean;
  goals: GoalsByBusiness | null;
  notify: Partial<NotifyPrefs> | null;
}

const fromRow = (r: ProfileRow): Profile => ({
  id: r.id,
  email: r.email,
  displayName: r.display_name || r.email,
  role: r.role,
  currentBusiness: r.current_business,
  signature: r.signature ?? '',
  signatureStaging: r.signature_staging ?? '',
  isAgent: !!r.is_agent,
  goals: r.goals ?? {},
  notify: { ...DEFAULT_NOTIFY, ...(r.notify ?? {}) },
});

/** Loads the signed-in user's profile and the team list, and remembers the business switch per user. */
export function SessionProvider({ session, children }: { session: Session; children: ReactNode }) {
  const [people, setPeople] = useState<Profile[] | null>(null);
  const [business, setBusinessState] = useState<Business>('Real Estate');
  const [error, setError] = useState('');

  useEffect(() => {
    supabase
      .from('profiles')
      .select('id, email, display_name, role, current_business, signature, signature_staging, is_agent, goals, notify')
      .order('display_name')
      .then(({ data, error }) => {
        if (error) return setError(error.message);
        const list = (data as ProfileRow[]).map(fromRow);
        setPeople(list);
        const me = list.find((p) => p.id === session.user.id);
        if (me) setBusinessState(me.currentBusiness);
      });
  }, [session.user.id]);

  const setBusiness = useCallback(
    (b: Business) => {
      setBusinessState(b);
      supabase.from('profiles').update({ current_business: b }).eq('id', session.user.id).then(() => {});
    },
    [session.user.id],
  );

  const rename = async (name: string) => {
    const { error: e } = await supabase.from('profiles').update({ display_name: name }).eq('id', session.user.id);
    if (e) return e.message;
    setPeople((prev) => prev?.map((p) => (p.id === session.user.id ? { ...p, displayName: name || p.email } : p)) ?? prev);
    return '';
  };

  const saveGoals = async (b: Business, goals: Goals) => {
    const me = people?.find((p) => p.id === session.user.id);
    const all: GoalsByBusiness = { ...(me?.goals ?? {}), [b]: goals };
    const { error: e } = await supabase.from('profiles').update({ goals: all }).eq('id', session.user.id);
    if (e) return e.message;
    setPeople((prev) => prev?.map((p) => (p.id === session.user.id ? { ...p, goals: all } : p)) ?? prev);
    return '';
  };

  const saveNotify = async (notify: NotifyPrefs) => {
    const { error: e } = await supabase.from('profiles').update({ notify }).eq('id', session.user.id);
    if (e) return e.message;
    setPeople((prev) => prev?.map((p) => (p.id === session.user.id ? { ...p, notify } : p)) ?? prev);
    return '';
  };

  const saveSignature = async (signature: string, b: Business) => {
    const staging = b === 'Staging';
    const { error: e } = await supabase
      .from('profiles')
      .update(staging ? { signature_staging: signature } : { signature })
      .eq('id', session.user.id);
    if (e) return e.message;
    setPeople((prev) => prev?.map((p) => (p.id === session.user.id ? { ...p, ...(staging ? { signatureStaging: signature } : { signature }) } : p)) ?? prev);
    return '';
  };

  if (error) {
    return (
      <div className="auth-screen">
        <p className="auth-error">Couldn't load your profile: {error}</p>
      </div>
    );
  }
  if (!people) {
    return (
      <div className="auth-screen">
        <span className="spinner" aria-label="Loading" />
      </div>
    );
  }

  // A brand-new user's profile is created by the database; fall back to the session until it appears.
  const profile = people.find((p) => p.id === session.user.id) ?? {
    id: session.user.id,
    email: session.user.email ?? '',
    displayName: session.user.email ?? '',
    role: 'member' as const,
    currentBusiness: business,
    signature: '',
    signatureStaging: '',
    isAgent: false,
    goals: {},
    notify: DEFAULT_NOTIFY,
  };

  return (
    <SessionContext.Provider value={{ session, profile, people, business, setBusiness, rename, saveSignature, saveGoals, saveNotify }}>{children}</SessionContext.Provider>
  );
}

export function useSession() {
  const value = useContext(SessionContext);
  if (!value) throw new Error('useSession must be used inside SessionProvider');
  return value;
}
