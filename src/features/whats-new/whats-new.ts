import { useQuery } from '@tanstack/react-query';

export type ChangeType = 'new' | 'improved' | 'fixed';

export interface Change {
  type: ChangeType;
  en: string;
  it: string;
}

/** One version of the deployed whats-new.json (scripts/whats-new.mjs). */
export interface VersionNotes {
  version: string;
  date?: string;
  changes: Change[];
}

/**
 * Reads the deployed file, not the running build's: once a new version is
 * waiting, its notes are already there.
 */
export async function fetchWhatsNew(): Promise<VersionNotes[]> {
  const res = await fetch(`${import.meta.env.BASE_URL}whats-new.json`, {
    cache: 'no-cache',
  });
  if (!res.ok) throw new Error(`whats-new.json: HTTP ${res.status}`);
  const versions: unknown = await res.json();
  if (!Array.isArray(versions)) throw new Error('whats-new.json: not a list');
  return versions as VersionNotes[];
}

export function useWhatsNew() {
  return useQuery({ queryKey: ['whats-new'], queryFn: fetchWhatsNew });
}

/** Text of a change in the UI language (English for any other language). */
export function changeText(change: Change, language: string): string {
  return language.startsWith('it') ? change.it : change.en;
}
