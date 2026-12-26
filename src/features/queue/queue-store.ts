import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { useAuth } from '../../lib/spotify/auth';

export const QUEUE_PLAYLIST_NAME = 'Spoticast';

interface QueueStoreState {
  /** The user's "Spoticast" playlist backing Up Next. */
  playlistId: string | null;
  userId: string | null;
  /**
   * Uris queued although already listened to: the cleanup of finished
   * episodes leaves them, until they leave Up Next.
   */
  kept: string[];
  keep: (uris: string[]) => void;
  release: (uris: string[]) => void;
  setPlaylist: (playlistId: string | null, userId: string | null) => void;
}

export const useQueueStore = create<QueueStoreState>()(
  persist(
    (set) => ({
      playlistId: null,
      userId: null,
      kept: [],
      keep: (uris) =>
        set((s) => {
          const added = uris.filter((uri) => !s.kept.includes(uri));
          return added.length ? { kept: [...s.kept, ...added] } : s;
        }),
      release: (uris) =>
        set((s) =>
          s.kept.some((uri) => uris.includes(uri))
            ? { kept: s.kept.filter((uri) => !uris.includes(uri)) }
            : s,
        ),
      setPlaylist: (playlistId, userId) => set({ playlistId, userId }),
    }),
    { name: 'spoticast.queue', version: 1 },
  ),
);

useAuth.subscribe((state, prev) => {
  if (prev.tokens && !state.tokens)
    useQueueStore.setState({ playlistId: null, userId: null, kept: [] });
});
