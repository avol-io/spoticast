import { create } from 'zustand';
import { persist } from 'zustand/middleware';

export type LibraryView = 'grid' | 'list';
export type LibrarySort = 'latest' | 'alpha' | 'manual';
/** Episode order in a podcast detail. */
export type PodcastSort = 'newest' | 'oldest';

interface LibraryPrefsState {
  view: LibraryView;
  sort: LibrarySort;
  /** Show ids in the user's drag-and-drop order. */
  manualOrder: string[];
  /** Podcasts listed from the oldest episode, by show id (newest otherwise). */
  episodeSort: Record<string, 'oldest'>;
  setView: (view: LibraryView) => void;
  setSort: (sort: LibrarySort) => void;
  setManualOrder: (ids: string[]) => void;
  setEpisodeSort: (showId: string, sort: PodcastSort) => void;
}

export const useLibraryPrefs = create<LibraryPrefsState>()(
  persist(
    (set) => ({
      view: 'grid',
      sort: 'latest',
      manualOrder: [],
      episodeSort: {},
      setView: (view) => set({ view }),
      setSort: (sort) => set({ sort }),
      setManualOrder: (manualOrder) => set({ manualOrder }),
      setEpisodeSort: (showId, sort) =>
        set(({ episodeSort }) => {
          const { [showId]: _, ...rest } = episodeSort;
          return {
            episodeSort: sort === 'oldest' ? { ...rest, [showId]: sort } : rest,
          };
        }),
    }),
    { name: 'spoticast.library', version: 1 },
  ),
);
