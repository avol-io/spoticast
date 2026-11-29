import { useQuery } from '@tanstack/react-query';
import { NOTICES_URL } from '../../lib/build-info';
import type { BuildInfo } from '../../lib/build-info';

export interface Localized {
  en: string;
  it: string;
}

/** One entry of notices/notices.json (checked by scripts/check-notices.mjs). */
export interface Notice {
  id: string;
  /** ISO date shown in the dialog. */
  date: string;
  title: Localized;
  body: Localized;
  /** Channels that show it; both when missing. */
  channels?: BuildInfo['channel'][];
  /** ISO date from which it is no longer shown. */
  until?: string;
}

const isText = (v: unknown): v is string =>
  typeof v === 'string' && v.trim() !== '';

const isLocalized = (v: unknown): v is Localized =>
  typeof v === 'object' &&
  v !== null &&
  isText((v as Localized).en) &&
  isText((v as Localized).it);

const isDate = (v: unknown): v is string =>
  typeof v === 'string' && !Number.isNaN(Date.parse(v));

function isNotice(v: unknown): v is Notice {
  if (typeof v !== 'object' || v === null) return false;
  const n = v as Notice;
  return (
    isText(n.id) &&
    isDate(n.date) &&
    isLocalized(n.title) &&
    isLocalized(n.body) &&
    (n.channels === undefined || Array.isArray(n.channels)) &&
    (n.until === undefined || isDate(n.until))
  );
}

/** Reads the published notices, skipping malformed entries. */
export async function fetchNotices(): Promise<Notice[]> {
  const res = await fetch(NOTICES_URL, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`notices.json: HTTP ${res.status}`);
  const list: unknown = await res.json();
  if (!Array.isArray(list)) throw new Error('notices.json: not a list');
  return list.filter(isNotice);
}

export function useNotices() {
  return useQuery({
    queryKey: ['notices'],
    queryFn: fetchNotices,
    retry: false,
  });
}

/**
 * Notices to show on this channel: not read, not expired, oldest first. New
 * users get the ones still valid too.
 */
export function pendingNotices(
  notices: Notice[],
  read: string[],
  channel: BuildInfo['channel'],
  now = Date.now(),
): Notice[] {
  return notices
    .filter(
      (n) =>
        !read.includes(n.id) &&
        (!n.channels || n.channels.includes(channel)) &&
        (!n.until || Date.parse(n.until) > now),
    )
    .sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
}

/** Text in the UI language (English for any other language). */
export function localized(text: Localized, language: string): string {
  return language.startsWith('it') ? text.it : text.en;
}
