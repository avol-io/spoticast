import { emptyCriteria, type FilterCriteria } from '../../lib/filters/engine';
import {
  decodeDescription,
  describeSmartList,
} from '../../lib/filters/smart-list-codec';
import { queryClient } from '../../lib/query/query-client';
import * as endpoints from '../../lib/spotify/endpoints';
import type {
  Paging,
  SimplifiedEpisode,
  SimplifiedShow,
} from '../../lib/spotify/types';
import {
  savedPodcastFilter,
  useFilters,
  type SmartList,
} from '../../lib/storage/filters';
import { useLibraryPrefs } from '../../lib/storage/library-prefs';
import { useToasts } from '../../lib/storage/toasts';
import { libraryKeys } from '../library/queries';
import {
  clearPodcastFilter,
  commitPodcastFilter,
  followPodcastSort,
  savePodcastFilter,
  setPodcastCriteria,
  unsavePodcastFilter,
} from './podcast-filter';
import {
  PODCAST_FILTER_SIZE,
  reconcileSmartLists,
  syncSmartPlaylist,
} from './smart-lists';

const SHOW = 'show1';
const unplayed: FilterCriteria = {
  ...emptyCriteria,
  statuses: ['not-started'],
};

/** Episode `n` of the podcast, 0 = the oldest. */
const ep = (n: number, played: boolean) =>
  ({
    id: `e${n}`,
    uri: `spotify:episode:e${n}`,
    name: `e${n}`,
    description: '',
    release_date: '2024-01-01',
    duration_ms: 60_000,
    resume_point: { fully_played: played, resume_position_ms: 0 },
  }) as SimplifiedEpisode;

/**
 * Mocks a podcast of `total` episodes where the oldest `played` are done;
 * returns the [offset, limit] of every page read.
 */
function mockPodcast(total: number, played: number) {
  const newestFirst = Array.from({ length: total }, (_, i) =>
    ep(total - 1 - i, total - 1 - i < played),
  );
  const reads: [number, number][] = [];
  vi.spyOn(endpoints, 'getShowEpisodes').mockImplementation(
    async (_id, offset = 0, _signal, limit = 50) => {
      reads.push([offset, limit]);
      return {
        items: newestFirst.slice(offset, offset + limit),
        total,
        offset,
        limit,
      } as unknown as Paging<SimplifiedEpisode>;
    },
  );
  return reads;
}

const saved = (patch: Partial<SmartList> = {}): SmartList => ({
  id: 'f1',
  kind: 'podcast',
  name: 'Show',
  criteria: unplayed,
  showIds: [SHOW],
  sort: 'newest',
  spotifyPlaylist: true,
  playlistId: 'pl',
  playlistName: 'Spoticast - Show',
  playlistDescription: null,
  updatedAt: 100,
  ...patch,
});

function mockPlaylistWrites() {
  vi.spyOn(endpoints, 'libraryContains').mockResolvedValue([true]);
  vi.spyOn(endpoints, 'updatePlaylistDetails').mockResolvedValue(undefined);
  return vi
    .spyOn(endpoints, 'replacePlaylistItems')
    .mockResolvedValue({ snapshot_id: '' });
}

const written = (replace: ReturnType<typeof mockPlaylistWrites>) =>
  replace.mock.calls[0][1].map((uri: string) => uri.split(':')[2]);

beforeEach(() => {
  queryClient.setQueryData(libraryKeys.show(SHOW), {
    id: SHOW,
    name: 'Show',
    media_type: 'audio',
  } as SimplifiedShow);
  useLibraryPrefs.setState({ episodeSort: {} });
  useFilters.setState({ podcast: {}, smartLists: [] });
});

afterEach(() => {
  vi.restoreAllMocks();
  queryClient.clear();
});

describe('saved podcast filter playlist', () => {
  it('reads newest first until 50 episodes match', async () => {
    const reads = mockPodcast(300, 0);
    const replace = mockPlaylistWrites();
    useFilters.setState({ smartLists: [saved()] });

    await syncSmartPlaylist(saved());

    expect(reads).toEqual([[0, 50]]);
    expect(written(replace)).toHaveLength(PODCAST_FILTER_SIZE);
    expect(written(replace)[0]).toBe('e299');
  });

  it('stops after 10 pages', async () => {
    // Nothing matches: the whole podcast is played.
    const reads = mockPodcast(1000, 1000);
    const replace = mockPlaylistWrites();

    await syncSmartPlaylist(saved());

    expect(reads).toHaveLength(10);
    expect(written(replace)).toEqual([]);
  });

  it('reads oldest first from the end and remembers where matches start', async () => {
    useLibraryPrefs.setState({ episodeSort: { [SHOW]: 'oldest' } });
    // The oldest 120 are played: matches start in the third page.
    const reads = mockPodcast(300, 120);
    const replace = mockPlaylistWrites();
    useFilters.setState({ smartLists: [saved()] });

    await syncSmartPlaylist(saved());

    // Total first, then pages from the oldest end.
    expect(reads).toEqual([
      [0, 1],
      [250, 50],
      [200, 50],
      [150, 50],
      [100, 50],
    ]);
    expect(written(replace)).toEqual(
      Array.from({ length: 50 }, (_, i) => `e${120 + i}`),
    );
    // Matches started in the page from 100: next time one page earlier.
    expect(useFilters.getState().smartLists[0].scan).toMatchObject({
      from: 50,
      updatedAt: 100,
    });
  });

  it('starts from where matches began on the same day', async () => {
    useLibraryPrefs.setState({ episodeSort: { [SHOW]: 'oldest' } });
    const reads = mockPodcast(300, 120);
    mockPlaylistWrites();
    const day = new Date();
    const list = saved({
      scan: {
        from: 50,
        updatedAt: 100,
        day: `${day.getFullYear()}-${day.getMonth() + 1}-${day.getDate()}`,
      },
    });
    useFilters.setState({ smartLists: [list] });

    await syncSmartPlaylist(list);

    expect(reads.slice(1)).toEqual([
      [200, 50],
      [150, 50],
      [100, 50],
    ]);
  });

  it('scans from the start after an edit or on a new day', async () => {
    useLibraryPrefs.setState({ episodeSort: { [SHOW]: 'oldest' } });
    mockPlaylistWrites();
    for (const scan of [
      { from: 50, updatedAt: 99, day: '2099-1-1' },
      { from: 50, updatedAt: 100, day: '2000-1-1' },
    ]) {
      const reads = mockPodcast(300, 120);
      await syncSmartPlaylist(saved({ scan }));
      expect(reads[1]).toEqual([250, 50]);
      vi.mocked(endpoints.getShowEpisodes).mockRestore();
    }
  });
});

describe('podcast filter actions', () => {
  it('saves the local filter as a single-show smart list', async () => {
    mockPodcast(10, 0);
    const replace = mockPlaylistWrites();
    vi.spyOn(endpoints, 'getMe').mockResolvedValue({ id: 'me' } as never);
    vi.spyOn(endpoints, 'getMyPlaylists').mockResolvedValue([]);
    vi.spyOn(endpoints, 'createPlaylist').mockResolvedValue({
      id: 'new',
    } as never);
    useLibraryPrefs.setState({ episodeSort: { [SHOW]: 'oldest' } });
    setPodcastCriteria(SHOW, unplayed);

    const list = savePodcastFilter(SHOW, 'Show');

    expect(list).toMatchObject({
      kind: 'podcast',
      showIds: [SHOW],
      criteria: unplayed,
      sort: 'oldest',
      spotifyPlaylist: true,
    });
    expect(useFilters.getState().podcast[SHOW]).toBeUndefined();
    await vi.waitFor(() => expect(replace).toHaveBeenCalled());
    expect(useFilters.getState().smartLists[0].playlistId).toBe('new');
  });

  it('edits a saved filter and writes it when the sheet closes', async () => {
    useFilters.setState({ smartLists: [saved()] });
    mockPodcast(10, 0);
    const replace = mockPlaylistWrites();

    setPodcastCriteria(SHOW, { ...unplayed, maxMinutes: 30 });
    const edited = savedPodcastFilter(useFilters.getState().smartLists, SHOW);
    expect(edited?.criteria.maxMinutes).toBe(30);
    expect(useFilters.getState().podcast[SHOW]).toBeUndefined();

    commitPodcastFilter(SHOW, 100);
    await vi.waitFor(() => expect(replace).toHaveBeenCalled());
  });

  it('does nothing on close when the saved filter did not change', () => {
    useFilters.setState({ smartLists: [saved()] });
    const replace = mockPlaylistWrites();
    commitPodcastFilter(SHOW, 100);
    expect(replace).not.toHaveBeenCalled();
  });

  it('removes a saved filter emptied in the sheet, with its playlist', async () => {
    useFilters.setState({ smartLists: [saved()] });
    const drop = vi
      .spyOn(endpoints, 'removeFromLibrary')
      .mockResolvedValue(undefined);
    setPodcastCriteria(SHOW, emptyCriteria);

    commitPodcastFilter(SHOW, 100);

    expect(useFilters.getState().smartLists).toEqual([]);
    expect(drop).toHaveBeenCalledWith(['spotify:playlist:pl']);
  });

  it('clears and unsaves', () => {
    const drop = vi
      .spyOn(endpoints, 'removeFromLibrary')
      .mockResolvedValue(undefined);
    useFilters.setState({ smartLists: [saved()] });
    unsavePodcastFilter(SHOW);
    expect(useFilters.getState().smartLists).toEqual([]);
    expect(useFilters.getState().podcast[SHOW]).toEqual(unplayed);

    clearPodcastFilter(SHOW);
    expect(useFilters.getState().podcast[SHOW]).toBeUndefined();
    expect(drop).toHaveBeenCalledTimes(1);
  });

  it('follows the order of the podcast', async () => {
    useFilters.setState({ smartLists: [saved()] });
    mockPodcast(10, 0);
    const replace = mockPlaylistWrites();
    useLibraryPrefs.setState({ episodeSort: { [SHOW]: 'oldest' } });

    followPodcastSort(SHOW);

    expect(useFilters.getState().smartLists[0].sort).toBe('oldest');
    await vi.waitFor(() => expect(replace).toHaveBeenCalled());
  });
});

describe('saved podcast filters across devices', () => {
  const playlist = (id: string, name: string, description: string) =>
    ({ id, name, description, owner: { id: 'me' } }) as never;
  const setup = (playlists: unknown[]) => {
    vi.spyOn(endpoints, 'getMe').mockResolvedValue({ id: 'me' } as never);
    vi.spyOn(endpoints, 'getMyPlaylists').mockResolvedValue(playlists as never);
    vi.spyOn(endpoints, 'libraryContains').mockResolvedValue([]);
    queryClient.setQueryData(libraryKeys.savedShows, []);
  };

  it('travel with their own marker and the whole show id', () => {
    const description = describeSmartList(saved());
    expect(description).toMatch(/^Spoticast podcast filter · scf1:/);
    // Versions that only know smart lists don't see it.
    expect(description).not.toContain('sc1:');
    expect(decodeDescription(description)).toMatchObject({
      kind: 'valid',
      podcast: true,
      config: { showIds: [SHOW], criteria: unplayed },
    });
  });

  it('are added from another device, once per podcast', async () => {
    useToasts.setState({ toasts: [] });
    const description = describeSmartList(saved());
    setup([
      playlist('p1', 'Spoticast - Show', description),
      playlist('p2', 'Spoticast - Show', description),
    ]);

    await reconcileSmartLists();

    const lists = useFilters.getState().smartLists;
    expect(lists).toHaveLength(1);
    expect(lists[0]).toMatchObject({
      kind: 'podcast',
      showIds: [SHOW],
      playlistId: 'p1',
    });
  });

  it('are not taken for a smart list with the same name', async () => {
    const smart: SmartList = {
      ...saved(),
      id: 's1',
      kind: undefined,
      showIds: null,
      playlistId: null,
    };
    useFilters.setState({ smartLists: [smart] });
    setup([playlist('p1', 'Spoticast - Show', describeSmartList(saved()))]);

    await reconcileSmartLists();

    const lists = useFilters.getState().smartLists;
    expect(lists.find((l) => l.id === 's1')?.playlistId).toBeNull();
    expect(lists.find((l) => l.kind === 'podcast')?.playlistId).toBe('p1');
  });
});
