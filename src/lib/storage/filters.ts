import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { useAuth } from '../spotify/auth';
import {
  legacyStatuses,
  type EpisodeSort,
  type FilterCriteria,
  type LegacyStatus,
} from '../filters/engine';

export interface FilterPreset {
  id: string;
  name: string;
  criteria: FilterCriteria;
}

/**
 * Where the last rebuild of a saved podcast filter found its first match,
 * oldest first: the next one starts there (local to the device).
 */
export interface PodcastScan {
  /** Index from the oldest episode where the scan starts. */
  from: number;
  /** The config it was found with: an edit scans from the start again. */
  updatedAt: number;
  /** Local day (YYYY-MM-DD): the first rebuild of a day scans everything. */
  day: string;
}

/**
 * Smart playlist: a filter across podcasts. A saved podcast filter is one
 * too (`kind: 'podcast'`, a single show): it shows in its podcast only.
 */
export interface SmartList {
  id: string;
  kind?: 'podcast';
  name: string;
  criteria: FilterCriteria;
  /** null = every followed podcast. */
  showIds: string[] | null;
  sort: EpisodeSort;
  /** Mirror into a "Spoticast - <name>" playlist rebuilt on startup. */
  spotifyPlaylist: boolean;
  playlistId: string | null;
  /** Name the playlist currently has on Spotify (to detect renames). */
  playlistName: string | null;
  /** Description the playlist has on Spotify: it carries the synced config. */
  playlistDescription: string | null;
  /** Last edit of the config, compared with the synced copy (ms). */
  updatedAt: number;
  scan?: PodcastScan;
}

interface FiltersState {
  /** Active filter of each podcast detail, by show id. */
  podcast: Record<string, FilterCriteria>;
  presets: FilterPreset[];
  smartLists: SmartList[];
  setPodcastFilter: (showId: string, criteria: FilterCriteria | null) => void;
  savePreset: (name: string, criteria: FilterCriteria) => FilterPreset;
  deletePreset: (id: string) => void;
  /** Saves a user edit, stamping `updatedAt`. */
  saveSmartList: (list: SmartList) => SmartList;
  /** Saves a list as synced from Spotify, keeping its `updatedAt`. */
  applyRemoteSmartList: (list: SmartList) => void;
  deleteSmartList: (id: string) => void;
  setPodcastScan: (listId: string, scan: PodcastScan) => void;
  setSmartPlaylist: (
    listId: string,
    playlistId: string | null,
    playlistName: string | null,
    playlistDescription: string | null,
  ) => void;
}

type LegacyCriteria = Omit<FilterCriteria, 'statuses'> & {
  status?: LegacyStatus;
};

function migrateStatuses(
  state: Pick<FiltersState, 'smartLists' | 'presets' | 'podcast'>,
) {
  // Podcast filters had no archived switch: the page has an Archived tab.
  const convert = (c: FilterCriteria): FilterCriteria => {
    const { status, ...rest } = c as LegacyCriteria;
    return { ...rest, statuses: status && status !== 'any' ? [status] : [] };
  };
  state.presets = (state.presets ?? []).map((p) => ({
    ...p,
    criteria: convert(p.criteria),
  }));
  state.podcast = Object.fromEntries(
    Object.entries(state.podcast ?? {}).map(([id, c]) => [id, convert(c)]),
  );
  state.smartLists = (state.smartLists ?? []).map((l) => {
    const { includeArchived, ...list } = l as SmartList & {
      includeArchived?: boolean;
    };
    if (!list.criteria) return list;
    const { status, ...criteria } = list.criteria as LegacyCriteria;
    return {
      ...list,
      criteria: {
        ...criteria,
        statuses: legacyStatuses(status, !!includeArchived),
      },
    };
  });
}

const newId = () => crypto.randomUUID().slice(0, 8);

const upsert = (lists: SmartList[], list: SmartList) =>
  lists.some((l) => l.id === list.id)
    ? lists.map((l) => (l.id === list.id ? list : l))
    : [...lists, list];

export const useFilters = create<FiltersState>()(
  persist(
    (set) => ({
      podcast: {},
      presets: [],
      smartLists: [],
      setPodcastFilter: (showId, criteria) =>
        set((s) => {
          const podcast = { ...s.podcast };
          if (criteria) podcast[showId] = criteria;
          else delete podcast[showId];
          return { podcast };
        }),
      savePreset: (name, criteria) => {
        const preset = { id: newId(), name, criteria };
        set((s) => ({ presets: [...s.presets, preset] }));
        return preset;
      },
      deletePreset: (id) =>
        set((s) => ({ presets: s.presets.filter((p) => p.id !== id) })),
      saveSmartList: (list) => {
        const saved = { ...list, updatedAt: Date.now() };
        set((s) => ({ smartLists: upsert(s.smartLists, saved) }));
        return saved;
      },
      applyRemoteSmartList: (list) =>
        set((s) => ({ smartLists: upsert(s.smartLists, list) })),
      deleteSmartList: (id) =>
        set((s) => ({ smartLists: s.smartLists.filter((l) => l.id !== id) })),
      setPodcastScan: (listId, scan) =>
        set((s) => ({
          smartLists: s.smartLists.map((l) =>
            l.id === listId ? { ...l, scan } : l,
          ),
        })),
      setSmartPlaylist: (
        listId,
        playlistId,
        playlistName,
        playlistDescription,
      ) =>
        set((s) => ({
          smartLists: s.smartLists.map((l) =>
            l.id === listId
              ? { ...l, playlistId, playlistName, playlistDescription }
              : l,
          ),
        })),
    }),
    {
      name: 'spoticast.filters',
      version: 3,
      migrate: (persisted, version) => {
        const state = persisted as Pick<
          FiltersState,
          'smartLists' | 'presets' | 'podcast'
        >;
        if (version < 2) {
          // Lists from before sync: any copy found on Spotify wins over them.
          state.smartLists = (state.smartLists ?? []).map((l) => ({
            ...l,
            playlistDescription: null,
            updatedAt: 0,
          }));
        }
        if (version < 3) migrateStatuses(state);
        return state as FiltersState;
      },
    },
  ),
);

export function newSmartListId() {
  return newId();
}

/** The saved filter of a podcast, if any. */
export const savedPodcastFilter = (
  lists: SmartList[],
  showId: string,
): SmartList | undefined =>
  lists.find((l) => l.kind === 'podcast' && l.showIds?.[0] === showId);

useAuth.subscribe((state, prev) => {
  // Playlist ids belong to the previous account.
  if (prev.tokens && !state.tokens) {
    useFilters.setState((s) => ({
      smartLists: s.smartLists.map((l) => ({
        ...l,
        playlistId: null,
        playlistName: null,
        playlistDescription: null,
      })),
    }));
  }
});
