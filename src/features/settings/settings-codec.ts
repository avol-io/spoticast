import { supportedLanguages, type Language } from '../../i18n';
import type { LibrarySort, LibraryView } from '../../lib/storage/library-prefs';
import type { ThemePreference } from '../../lib/storage/settings';

/**
 * The settings shared across devices travel in the description of the
 * "Spoticast · Settings" playlist: a readable prefix, then `scs1:` and the
 * fields separated by dots. The playlist items hold one episode per podcast,
 * in the library order; the description says how many of them the user
 * placed and which podcasts list their episodes oldest first (a bitmap over
 * the items).
 */
export const SETTINGS_DESCRIPTION_PREFIX = 'Spoticast settings, do not edit · ';
/** Spotify's limit for playlist descriptions. */
const MAX_DESCRIPTION = 300;
const MARKER = 'scs1:';
// Spotify HTML-escapes descriptions on read; these chars never get escaped.
const TOKEN = /scs1:([A-Za-z0-9_.-]+)/;
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

export interface SyncedPrefs {
  theme: ThemePreference;
  language: Language | 'auto';
  skipBackSeconds: number;
  skipForwardSeconds: number;
  chartsMarket: string | null;
  view: LibraryView;
  sort: LibrarySort;
}

export interface SettingsPayload {
  /** Last edit of the shared settings (ms). */
  updatedAt: number;
  prefs: SyncedPrefs;
  /** Items written to the playlist (to tell if someone else changed it). */
  items: number;
  /** The first `placed` items are the user's manual order. */
  placed: number;
  /** Oldest-first flag of each item; null when it didn't fit. */
  oldest: boolean[] | null;
}

export type DecodedSettings =
  | { kind: 'none' }
  | { kind: 'invalid' }
  | { kind: 'valid'; payload: SettingsPayload };

const themeCodes: Record<ThemePreference, string> = {
  dark: 'd',
  light: 'l',
  auto: 'a',
};
const viewCodes: Record<LibraryView, string> = { grid: 'g', list: 'l' };
const sortCodes: Record<LibrarySort, string> = {
  latest: 'l',
  alpha: 'a',
  manual: 'm',
};
const reverse = <T extends string>(codes: Record<T, string>) =>
  Object.fromEntries(Object.entries(codes).map(([k, v]) => [v, k])) as Record<
    string,
    T | undefined
  >;
const themeByCode = reverse(themeCodes);
const viewByCode = reverse(viewCodes);
const sortByCode = reverse(sortCodes);

export function encodeBits(bits: boolean[]): string {
  let out = '';
  for (let i = 0; i < bits.length; i += 6) {
    let value = 0;
    for (let j = 0; j < 6; j++) if (bits[i + j]) value |= 1 << j;
    out += B64[value];
  }
  return out;
}

export function decodeBits(text: string, length: number): boolean[] | null {
  const bits: boolean[] = [];
  for (const char of text) {
    const value = B64.indexOf(char);
    if (value < 0) return null;
    for (let j = 0; j < 6; j++) bits.push((value & (1 << j)) !== 0);
  }
  return bits.length >= length ? bits.slice(0, length) : null;
}

function token(payload: SettingsPayload, withBits: boolean): string {
  const { prefs } = payload;
  return [
    payload.updatedAt.toString(36),
    themeCodes[prefs.theme],
    prefs.language,
    prefs.skipBackSeconds,
    prefs.skipForwardSeconds,
    prefs.chartsMarket ?? '',
    viewCodes[prefs.view],
    sortCodes[prefs.sort],
    payload.items.toString(36),
    payload.placed.toString(36),
    withBits && payload.oldest ? encodeBits(payload.oldest) : '',
  ].join('.');
}

/** The description for the payload; the bitmap is dropped if too long. */
export function describeSettings(payload: SettingsPayload): string {
  const full = SETTINGS_DESCRIPTION_PREFIX + MARKER + token(payload, true);
  return full.length <= MAX_DESCRIPTION
    ? full
    : SETTINGS_DESCRIPTION_PREFIX + MARKER + token(payload, false);
}

export const hasSettingsMarker = (description: string | null | undefined) =>
  !!description?.includes(MARKER);

const int = (text: string, radix = 10) =>
  /^[0-9a-z]+$/.test(text) ? parseInt(text, radix) : NaN;

export function decodeSettings(
  description: string | null | undefined,
): DecodedSettings {
  if (!hasSettingsMarker(description)) return { kind: 'none' };
  const match = TOKEN.exec(description ?? '');
  const fields = match?.[1].split('.');
  if (!fields || fields.length !== 11) return { kind: 'invalid' };
  const [u, th, lang, back, forward, market, view, sort, items, placed, bits] =
    fields;
  const payload = {
    updatedAt: int(u, 36),
    items: int(items, 36),
    placed: int(placed, 36),
  };
  const prefs = {
    theme: themeByCode[th],
    language:
      lang === 'auto' || supportedLanguages.includes(lang as Language)
        ? (lang as Language | 'auto')
        : undefined,
    skipBackSeconds: int(back),
    skipForwardSeconds: int(forward),
    chartsMarket: market || null,
    view: viewByCode[view],
    sort: sortByCode[sort],
  };
  if (
    Object.values(payload).some((n) => !Number.isFinite(n)) ||
    payload.placed > payload.items ||
    !prefs.theme ||
    !prefs.language ||
    !prefs.view ||
    !prefs.sort ||
    !Number.isFinite(prefs.skipBackSeconds) ||
    !Number.isFinite(prefs.skipForwardSeconds)
  )
    return { kind: 'invalid' };
  return {
    kind: 'valid',
    payload: {
      ...payload,
      prefs: prefs as SyncedPrefs,
      oldest: bits ? decodeBits(bits, payload.items) : null,
    },
  };
}
