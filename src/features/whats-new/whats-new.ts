import { useQuery } from '@tanstack/react-query';
import { APP_BUILD } from '../../lib/build-info';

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

/**
 * `fresh` reads the file again even when the saved copy is recent: that copy
 * may be older than the version being announced.
 */
export function useWhatsNew({ fresh = false, enabled = true } = {}) {
  return useQuery({
    queryKey: ['whats-new'],
    queryFn: fetchWhatsNew,
    enabled,
    ...(fresh && { staleTime: 0, refetchOnMount: 'always' as const }),
  });
}

const TAG = /^v(\d+)\.(\d+)\.(\d+)(?:-beta\.(\d+))?$/;

/**
 * Order of two release tags (negative: `a` is older); a stable version comes
 * after its betas. Undefined when either is a local build.
 */
export function compareVersions(a: string, b: string): number | undefined {
  const [ma, mb] = [TAG.exec(a), TAG.exec(b)];
  if (!ma || !mb) return undefined;
  for (let i = 1; i <= 4; i++) {
    const [na, nb] = [ma[i], mb[i]].map((n) =>
      n === undefined ? Number.MAX_SAFE_INTEGER : Number(n),
    );
    if (na !== nb) return na - nb;
  }
  return 0;
}

/**
 * Notes after the version `seen` up to `target` included, newest first.
 * Versions without notes aren't in the file, so neither has to be listed.
 */
export function unseenVersions(
  versions: VersionNotes[],
  seen: string,
  target: string,
): VersionNotes[] {
  const from = [seen, APP_BUILD.version].find(
    (v) => compareVersions(v, target) !== undefined,
  );
  // A local build has no place in the order: only the latest version.
  if (from === undefined) return versions.slice(0, 1);
  return versions.filter(
    ({ version }) =>
      (compareVersions(version, from) ?? 0) > 0 &&
      (compareVersions(version, target) ?? 1) <= 0,
  );
}

/** Text of a change in the UI language (English for any other language). */
export function changeText(change: Change, language: string): string {
  return language.startsWith('it') ? change.it : change.en;
}
