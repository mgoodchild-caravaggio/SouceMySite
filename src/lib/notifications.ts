import { useCallback, useEffect, useState } from 'react';
import { keyBytes, platform } from './pwa';
import { supabase } from './supabase';

/** Hub's VAPID public key (not a secret): browsers use it to accept pushes from Hub. */
export const VAPID_PUBLIC_KEY = 'BIl0ESoap9W8OVZvCNR4h5NO15G9_0Rn5gYMydd6BNuEkFmXYpA3h736ZqPJtY6OCruxj4AirJAGX1nqPnM_OOY';

/** Which notifications a person wants, and when (Toronto time). */
export interface NotifyPrefs {
  /** "How you did today". */
  daily: boolean;
  /** Hour of the day it arrives, 0–23. */
  dailyHour: number;
  /** The weekly summary. */
  weekly: boolean;
  /** Friday afternoon (at the daily hour, about this week) or Monday at 8 am (about last week). */
  weeklyWhen: 'fri' | 'mon';
  /** "5 days in a row with every goal met", at the daily hour on milestones. */
  streaks: boolean;
  /** Weekday mornings: how many follow-ups are due today and overdue. */
  followups: boolean;
  followupsHour: number;
  /** A reminder before meetings booked in Hub. */
  meetings: boolean;
  meetingMinutes: number;
  /** A blast they sent has finished; its opens and clicks a day later. */
  campaigns: boolean;
  /** Research they started has finished. */
  research: boolean;
  /** Someone assigned them a contact. */
  assigned: boolean;
  /** An hourly roundup of an AI agent's (Muse's) changes to their contacts. */
  agent: boolean;
}
export const DEFAULT_NOTIFY: NotifyPrefs = {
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

export interface Notification {
  id: string;
  kind: string;
  title: string;
  body: string;
  url: string;
  createdAt: string;
  readAt?: string;
}

/** The signed-in person's notifications for the bell, newest first; refreshed now and then. */
export function useNotifications() {
  const [items, setItems] = useState<Notification[] | null>(null);
  const load = useCallback(async () => {
    const { data } = await supabase.from('notifications').select('id, kind, title, body, url, created_at, read_at').order('created_at', { ascending: false }).limit(40);
    setItems(
      (data ?? []).map((r) => ({
        id: r.id as string,
        kind: r.kind as string,
        title: r.title as string,
        body: r.body as string,
        url: r.url as string,
        createdAt: r.created_at as string,
        readAt: (r.read_at as string) ?? undefined,
      })),
    );
  }, []);
  useEffect(() => {
    load();
    const t = setInterval(load, 120_000);
    const onFocus = () => document.visibilityState === 'visible' && load();
    document.addEventListener('visibilitychange', onFocus);
    // A push that arrives while Hub is open shows in the bell straight away.
    const onMessage = () => load();
    navigator.serviceWorker?.addEventListener('message', onMessage);
    return () => {
      clearInterval(t);
      document.removeEventListener('visibilitychange', onFocus);
      navigator.serviceWorker?.removeEventListener('message', onMessage);
    };
  }, [load]);

  const markAllRead = async () => {
    const unread = (items ?? []).filter((n) => !n.readAt).map((n) => n.id);
    if (!unread.length) return;
    const now = new Date().toISOString();
    setItems((prev) => prev?.map((n) => (n.readAt ? n : { ...n, readAt: now })) ?? prev);
    await supabase.from('notifications').update({ read_at: now }).in('id', unread);
  };
  const clearAll = async () => {
    const ids = (items ?? []).map((n) => n.id);
    setItems([]);
    if (ids.length) await supabase.from('notifications').delete().in('id', ids);
  };
  return { items, unread: (items ?? []).filter((n) => !n.readAt).length, reload: load, markAllRead, clearAll };
}

/** A short name for this device, shown in Settings next to its push subscription. */
function deviceName() {
  const p = platform();
  const ua = navigator.userAgent;
  const browser = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const what = p === 'ios' ? (/iPad/.test(ua) || navigator.maxTouchPoints > 1 && /Macintosh/.test(ua) ? 'iPad' : 'iPhone') : p === 'android' ? 'Android' : /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : 'Computer';
  return `${what} · ${browser}`;
}

/** This device's push subscription, if it has one. */
export async function currentSubscription() {
  const reg = await navigator.serviceWorker?.getRegistration();
  return (await reg?.pushManager.getSubscription()) ?? null;
}

/** Asks permission (if needed), subscribes this device to Hub's pushes and saves it. */
export async function enablePush(): Promise<void> {
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') throw new Error(permission === 'denied' ? 'denied' : 'Notifications weren’t allowed.');
  const reg = (await navigator.serviceWorker.getRegistration()) ?? (await navigator.serviceWorker.register('/sw.js'));
  await navigator.serviceWorker.ready;
  const sub = (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(VAPID_PUBLIC_KEY) }));
  const json = sub.toJSON() as { endpoint: string; keys: { p256dh: string; auth: string } };
  // The same device may have been subscribed by someone else signed in before: it now belongs to this person.
  await supabase.from('push_subscriptions').delete().eq('endpoint', json.endpoint);
  const { error } = await supabase.from('push_subscriptions').insert({ endpoint: json.endpoint, p256dh: json.keys.p256dh, auth: json.keys.auth, device: deviceName() });
  if (error) throw new Error(error.message);
}

/** Stops pushes to this device. */
export async function disablePush(): Promise<void> {
  const sub = await currentSubscription();
  if (!sub) return;
  await supabase.from('push_subscriptions').delete().eq('endpoint', sub.endpoint);
  await sub.unsubscribe().catch(() => {});
}

export interface PushDevice {
  id: string;
  device: string;
  endpoint: string;
  createdAt: string;
  lastSuccessAt?: string;
}
export async function myDevices(): Promise<PushDevice[]> {
  const { data } = await supabase.from('push_subscriptions').select('id, device, endpoint, created_at, last_success_at').order('created_at');
  return (data ?? []).map((r) => ({ id: r.id as string, device: r.device as string, endpoint: r.endpoint as string, createdAt: r.created_at as string, lastSuccessAt: (r.last_success_at as string) ?? undefined }));
}
export const removeDevice = (id: string) => supabase.from('push_subscriptions').delete().eq('id', id);
