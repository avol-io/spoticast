import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { useAuth } from '../../lib/spotify/auth';
import type { SimplifiedEpisode } from '../../lib/spotify/types';

/** Automatic attempts in a row before giving the episode a rest. */
export const MAX_ARCHIVE_ATTEMPTS = 3;
/** Then it is tried again after this long, without the user asking. */
export const ARCHIVE_RETRY_MS = 24 * 60 * 60 * 1000;

export interface PendingArchive {
  id: string;
  uri: string;
  name: string;
  durationMs: number;
  archivedAt: number;
  /** Attempts made on this device. */
  attempts: number;
  /** When this device last tried (missing: before this was recorded). */
  attemptedAt?: number;
  /** Attempts that played to the very end without Spotify counting them. */
  ended?: number;
  /**
   * Spotify doesn't record listening to this one from a browser (it happens
   * with whole podcasts): it stays archived in Spoticast only.
   */
  uncounted?: true;
  /** When it was written to the archive playlist; null: not yet. */
  sharedAt: number | null;
}

/** Out of attempts and still resting. */
export const isResting = (entry: PendingArchive, now = Date.now()) =>
  entry.attempts >= MAX_ARCHIVE_ATTEMPTS &&
  now - (entry.attemptedAt ?? 0) < ARCHIVE_RETRY_MS;

export const canAttempt = (entry: PendingArchive, now = Date.now()) =>
  !entry.uncounted && !isResting(entry, now);

/** Full plays Spotify ignored before leaving an episode alone. */
export const MAX_ENDED = 2;
/** Episodes of a show ignored before leaving the whole show alone. */
export const MAX_UNCOUNTED_OF_SHOW = 2;

/** Up to where the archive playlist was read, to read only what is new. */
export interface ArchiveCursor {
  snapshot: string;
  /** Items in the playlist, and the last one. */
  count: number;
  lastUri: string;
  /** When it was read. */
  at: number;
}

/** An episode found in the archive playlist on Spotify. */
export interface RemoteArchive {
  id: string;
  uri: string;
  name: string;
  durationMs: number;
  archivedAt: number;
  /** Spotify already counts it as completed. */
  done: boolean;
}

interface ArchiveState {
  /**
   * Archived, not yet completed on Spotify: a copy of the archive playlist
   * shared by every device, plus what this device didn't write there yet.
   */
  pending: Record<string, PendingArchive>;
  /** Left the archive here, still to be removed from the playlist (uri by id). */
  removed: Record<string, string>;
  /** Completed on Spotify but restored by the user (local override). */
  restored: Record<string, true>;
  /** Uncounted episodes by show id, seen by this device. */
  uncountedShows: Record<string, string[]>;
  /** The archive playlist on Spotify. */
  playlistId: string | null;
  /** Null: read the whole playlist next time. */
  cursor: ArchiveCursor | null;
  /** This browser in the lock of the archive (see `archive-lock.ts`). */
  lockId: string | null;
  archive: (episode: SimplifiedEpisode) => void;
  restore: (episode: SimplifiedEpisode) => void;
  markSynced: (id: string) => void;
  /** `ended`: it played to the end, and Spotify still doesn't count it. */
  markAttempt: (
    id: string,
    result?: { ended: boolean; showId?: string },
  ) => void;
  /** Of a show Spotify doesn't count: don't even try. */
  markUncounted: (id: string) => void;
  retryFailed: () => void;
  /** Gives the uncounted ones another chance. */
  retryUncounted: () => void;
  setPlaylistId: (playlistId: string | null) => void;
  /** These additions (uri by id) reached the playlist. */
  markShared: (added: Record<string, string>) => void;
  /** These removals reached the playlist. */
  clearRemoved: (ids: string[]) => void;
  /**
   * Aligns with the playlist read at `since`: adds what other devices
   * archived and drops what left it (completed or restored elsewhere).
   * `partial`: only its last items were read, so nothing is dropped.
   */
  applyRemote: (
    items: RemoteArchive[],
    since: number,
    options?: { partial?: boolean },
  ) => void;
}

/** Takes an episode out of `pending`, to be removed from the playlist too. */
function leave(
  s: Pick<ArchiveState, 'pending' | 'removed'>,
  id: string,
): Pick<ArchiveState, 'pending' | 'removed'> {
  const entry = s.pending[id];
  if (!entry) return s;
  const pending = { ...s.pending };
  delete pending[id];
  return {
    pending,
    removed:
      entry.sharedAt !== null ? { ...s.removed, [id]: entry.uri } : s.removed,
  };
}

export const useArchiveStore = create<ArchiveState>()(
  persist(
    (set) => ({
      pending: {},
      removed: {},
      restored: {},
      uncountedShows: {},
      playlistId: null,
      cursor: null,
      lockId: null,
      archive: (episode) =>
        set((s) => {
          const restored = { ...s.restored };
          delete restored[episode.id];
          // Already completed on Spotify: nothing to sync.
          if (episode.resume_point?.fully_played) return { restored };
          if (s.pending[episode.id]) return { restored };
          // A removal may still be on its way: write it again (duplicates
          // in the playlist are harmless).
          const removed = { ...s.removed };
          delete removed[episode.id];
          return {
            restored,
            removed,
            pending: {
              ...s.pending,
              [episode.id]: {
                id: episode.id,
                uri: episode.uri,
                name: episode.name,
                durationMs: episode.duration_ms,
                archivedAt: Date.now(),
                attempts: 0,
                sharedAt: null,
              },
            },
          };
        }),
      restore: (episode) =>
        set((s) => ({
          ...leave(s, episode.id),
          ...(episode.resume_point?.fully_played && {
            restored: { ...s.restored, [episode.id]: true },
          }),
        })),
      markSynced: (id) => set((s) => leave(s, id)),
      markAttempt: (id, { ended = false, showId } = { ended: false }) =>
        set((s) => {
          const entry = s.pending[id];
          if (!entry) return s;
          const endedCount = (entry.ended ?? 0) + (ended ? 1 : 0);
          const uncounted = endedCount >= MAX_ENDED;
          const seen = (showId && s.uncountedShows[showId]) || [];
          return {
            pending: {
              ...s.pending,
              [id]: {
                ...entry,
                // A new round after the rest starts counting again.
                attempts:
                  entry.attempts >= MAX_ARCHIVE_ATTEMPTS
                    ? 1
                    : entry.attempts + 1,
                attemptedAt: Date.now(),
                ...(endedCount && { ended: endedCount }),
                ...(uncounted && { uncounted }),
              },
            },
            ...(uncounted &&
              showId &&
              !seen.includes(id) && {
                uncountedShows: {
                  ...s.uncountedShows,
                  [showId]: [...seen, id],
                },
              }),
          };
        }),
      markUncounted: (id) =>
        set((s) =>
          s.pending[id]
            ? {
                pending: {
                  ...s.pending,
                  [id]: { ...s.pending[id], uncounted: true },
                },
              }
            : s,
        ),
      retryFailed: () =>
        set((s) => ({
          pending: Object.fromEntries(
            Object.entries(s.pending).map(([id, p]) => [
              id,
              { ...p, attempts: 0 },
            ]),
          ),
        })),
      retryUncounted: () =>
        set((s) => ({
          uncountedShows: {},
          pending: Object.fromEntries(
            Object.entries(s.pending).map(([id, p]) => {
              if (!p.uncounted) return [id, p];
              const { uncounted: _uncounted, ended: _ended, ...entry } = p;
              return [id, { ...entry, attempts: 0 }];
            }),
          ),
        })),
      setPlaylistId: (playlistId) =>
        set((s) => ({
          playlistId,
          cursor: s.playlistId === playlistId ? s.cursor : null,
        })),
      markShared: (added) =>
        set((s) => {
          const pending = { ...s.pending };
          const removed = { ...s.removed };
          const now = Date.now();
          for (const [id, uri] of Object.entries(added))
            if (pending[id]) pending[id] = { ...pending[id], sharedAt: now };
            // Undone while the write was on its way: take it out again, or
            // the next read would bring the episode back.
            else removed[id] = uri;
          return { pending, removed };
        }),
      clearRemoved: (ids) =>
        set((s) => {
          const removed = { ...s.removed };
          for (const id of ids) delete removed[id];
          return { removed };
        }),
      applyRemote: (items, since, { partial = false } = {}) =>
        set((s) => {
          const pending = { ...s.pending };
          const removed = { ...s.removed };
          const listed = new Set(items.map((item) => item.id));
          // Written well before the read and gone from the playlist: done
          // or restored elsewhere. Fresh writes may not show up yet.
          for (const entry of Object.values(pending))
            if (
              !partial &&
              entry.sharedAt !== null &&
              entry.sharedAt < since &&
              !listed.has(entry.id)
            )
              delete pending[entry.id];
          for (const item of items) {
            if (removed[item.id]) continue;
            if (item.done) {
              delete pending[item.id];
              removed[item.id] = item.uri;
            } else if (!pending[item.id]) {
              const { done: _done, ...entry } = item;
              pending[item.id] = {
                ...entry,
                attempts: 0,
                sharedAt: item.archivedAt,
              };
            } else if (pending[item.id].sharedAt === null) {
              // Already there (written by a flush whose answer got lost).
              pending[item.id] = { ...pending[item.id], sharedAt: Date.now() };
            }
          }
          return { pending, removed };
        }),
    }),
    {
      name: 'spoticast.archive',
      version: 3,
      // v1 kept the archive on this device only: share it.
      migrate: (persisted, version) => {
        const state = persisted as Partial<ArchiveState>;
        if (version < 2)
          state.pending = Object.fromEntries(
            Object.entries(state.pending ?? {}).map(([id, entry]) => [
              id,
              { ...entry, sharedAt: null },
            ]),
          );
        // v2 took audio that stopped early for a full play, and gave up on
        // whole shows: try them again.
        if (version < 3) {
          state.uncountedShows = {};
          state.pending = Object.fromEntries(
            Object.entries(state.pending ?? {}).map(([id, entry]) => {
              if (!entry.ended && !entry.uncounted) return [id, entry];
              const { uncounted: _uncounted, ended: _ended, ...rest } = entry;
              return [id, { ...rest, attempts: 0 }];
            }),
          );
        }
        return state as ArchiveState;
      },
    },
  ),
);

useAuth.subscribe((state, prev) => {
  if (prev.tokens && !state.tokens)
    useArchiveStore.setState({
      pending: {},
      removed: {},
      restored: {},
      uncountedShows: {},
      playlistId: null,
      cursor: null,
    });
});

export type ArchiveStatus = 'played' | 'pending' | 'restored' | null;

/** Archived = completed on Spotify or archived here, unless restored. */
export function archiveStatus(
  episode: SimplifiedEpisode,
  state: Pick<ArchiveState, 'pending' | 'restored'>,
): ArchiveStatus {
  if (state.pending[episode.id]) return 'pending';
  if (episode.resume_point?.fully_played)
    return state.restored[episode.id] ? 'restored' : 'played';
  return null;
}

export const isArchivedIn = (
  episode: SimplifiedEpisode,
  state: Pick<ArchiveState, 'pending' | 'restored'>,
) => {
  const status = archiveStatus(episode, state);
  return status === 'played' || status === 'pending';
};
