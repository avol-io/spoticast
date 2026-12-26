import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { useAuth } from './auth';
import { getEpisode } from './endpoints';
import type { ResumePoint, SimplifiedEpisode } from './types';

/**
 * Spotify leaves `resume_point` out of playlist items: only an episode read
 * on its own (or in its show's list) has it. These helpers read it one by
 * one, for a limited number of episodes, and remember it for a while.
 */
const FRESH_MS = 5 * 60_000;
/** Most episodes read at a time (one request each). */
export const MAX_RESUME_POINTS = 50;

const known = new Map<string, { point: ResumePoint; at: number }>();

/** Fills in the resume points read so far; the same objects when none. */
export function withKnownResumePoints<T extends SimplifiedEpisode>(
  episodes: T[],
): T[] {
  return episodes.map((ep) => {
    const entry = known.get(ep.id);
    return entry ? { ...ep, resume_point: entry.point } : ep;
  });
}

/** Reads the resume points that are missing or old; failures are skipped. */
export async function readResumePoints(
  episodes: SimplifiedEpisode[],
): Promise<void> {
  const stale = episodes
    .filter((ep) => Date.now() - (known.get(ep.id)?.at ?? 0) > FRESH_MS)
    .slice(0, MAX_RESUME_POINTS);
  await Promise.all(
    stale.map(async ({ id }) => {
      const fresh = await getEpisode(id).catch(() => null);
      if (fresh?.resume_point)
        known.set(id, { point: fresh.resume_point, at: Date.now() });
    }),
  );
}

/** Playlist episodes with their listening state, once it has been read. */
export function useResumePoints<T extends SimplifiedEpisode>(
  episodes: T[],
): T[] {
  const ids = episodes.map((ep) => ep.id).join();
  const { data } = useQuery({
    queryKey: ['resume-points', ids],
    queryFn: async () => {
      await readResumePoints(episodes);
      return Object.fromEntries(
        withKnownResumePoints(episodes).map((ep) => [ep.id, ep.resume_point]),
      );
    },
    enabled: episodes.length > 0,
    staleTime: FRESH_MS,
    gcTime: FRESH_MS,
  });
  return useMemo(
    () =>
      data
        ? episodes.map((ep) =>
            data[ep.id] ? { ...ep, resume_point: data[ep.id] } : ep,
          )
        : episodes,
    [data, episodes],
  );
}

// Another account listened to other things.
useAuth.subscribe((state, prev) => {
  if (prev.tokens && !state.tokens) known.clear();
});

/** Test hook. */
export function resetResumePoints() {
  known.clear();
}
