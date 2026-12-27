import { useAuth } from '../../lib/spotify/auth';
import * as endpoints from '../../lib/spotify/endpoints';
import type {
  Episode,
  PlaylistItem,
  SimplifiedEpisode,
  SimplifiedPlaylist,
} from '../../lib/spotify/types';
import {
  ARCHIVE_DESCRIPTION,
  ensureArchivePlaylist,
  flushArchive,
  recheckArchive,
  resetArchivePlaylistCache,
  syncArchive,
} from './archive-playlist';
import { queryClient } from '../../lib/query/query-client';
import { useArchiveStore } from './archive-store';

const ep = (id: string, played = false) =>
  ({
    id,
    uri: `spotify:episode:${id}`,
    type: 'episode',
    name: id,
    duration_ms: 1000,
    resume_point: { fully_played: played, resume_position_ms: 0 },
  }) as Episode;
const item = (episode: Episode): PlaylistItem => ({
  added_at: '2026-01-01T00:00:00Z',
  is_local: false,
  item: episode,
});
const playlist = (id: string, description: string, owner = 'me') =>
  ({
    id,
    name: 'whatever',
    description,
    owner: { id: owner, display_name: null },
  }) as SimplifiedPlaylist;

describe('archive playlist', () => {
  beforeEach(() => {
    resetArchivePlaylistCache();
    useArchiveStore.setState({
      pending: {},
      removed: {},
      restored: {},
      playlistId: 'arc',
      cursor: null,
    });
    vi.spyOn(endpoints, 'getPlaylistSnapshot').mockResolvedValue('s1');
    vi.spyOn(endpoints, 'libraryContains').mockResolvedValue([true]);
  });

  afterEach(() => vi.restoreAllMocks());

  it('finds the playlist by its marker, else creates it', async () => {
    useArchiveStore.setState({ playlistId: null });
    vi.spyOn(endpoints, 'getMe').mockResolvedValue({ id: 'me' } as never);
    vi.spyOn(endpoints, 'getMyPlaylists').mockResolvedValue([
      playlist('other', ARCHIVE_DESCRIPTION, 'someone'),
      playlist('mine', `Renamed · ${ARCHIVE_DESCRIPTION}`),
    ]);
    expect(await ensureArchivePlaylist()).toBe('mine');
    expect(useArchiveStore.getState().playlistId).toBe('mine');

    resetArchivePlaylistCache();
    useArchiveStore.setState({ playlistId: null });
    vi.spyOn(endpoints, 'getMyPlaylists').mockResolvedValue([]);
    const create = vi
      .spyOn(endpoints, 'createPlaylist')
      .mockResolvedValue(playlist('new', ARCHIVE_DESCRIPTION));
    expect(await ensureArchivePlaylist()).toBe('new');
    expect(create).toHaveBeenCalledWith(
      'Spoticast · Archive',
      ARCHIVE_DESCRIPTION,
    );
  });

  it('writes removals, then additions', async () => {
    const calls: string[] = [];
    vi.spyOn(endpoints, 'removePlaylistItems').mockImplementation(
      async (_id, uris) => {
        calls.push(`remove ${uris.join()}`);
        return { snapshot_id: 's' };
      },
    );
    vi.spyOn(endpoints, 'addPlaylistItems').mockImplementation(
      async (_id, uris) => {
        calls.push(`add ${uris.join()}`);
        return { snapshot_id: 's' };
      },
    );
    const { archive, restore } = useArchiveStore.getState();
    archive(ep('a') as SimplifiedEpisode);
    useArchiveStore.setState({ removed: { b: 'spotify:episode:b' } });
    restore(ep('c') as SimplifiedEpisode);

    await flushArchive();
    expect(calls).toEqual([
      'remove spotify:episode:b',
      'add spotify:episode:a',
    ]);
    const state = useArchiveStore.getState();
    expect(state.removed).toEqual({});
    expect(state.pending.a.sharedAt).not.toBeNull();
  });

  it('takes out again what was undone while it was being written', async () => {
    let written: () => void = () => undefined;
    vi.spyOn(endpoints, 'addPlaylistItems').mockReturnValue(
      new Promise((resolve) => {
        written = () => resolve({ snapshot_id: 's' });
      }),
    );
    const remove = vi
      .spyOn(endpoints, 'removePlaylistItems')
      .mockResolvedValue({ snapshot_id: 's' });
    const { archive, restore } = useArchiveStore.getState();
    archive(ep('a') as SimplifiedEpisode);
    const flushing = flushArchive();
    await vi.waitFor(() =>
      expect(endpoints.addPlaylistItems).toHaveBeenCalled(),
    );
    restore(ep('a') as SimplifiedEpisode);
    written();
    await flushing;
    await flushArchive();
    expect(remove).toHaveBeenCalledWith('arc', ['spotify:episode:a']);
    expect(useArchiveStore.getState()).toMatchObject({
      pending: {},
      removed: {},
    });
  });

  it('keeps unsent changes when Spotify is out of reach', async () => {
    vi.spyOn(endpoints, 'addPlaylistItems').mockRejectedValue(
      new Error('offline'),
    );
    useArchiveStore.getState().archive(ep('a') as SimplifiedEpisode);
    await expect(flushArchive()).rejects.toThrow('offline');
    expect(useArchiveStore.getState().pending.a.sharedAt).toBeNull();
  });

  it('picks up the archive of other devices and drops completed episodes', async () => {
    vi.spyOn(endpoints, 'getPlaylistItems').mockResolvedValue([
      item(ep('other')),
      item(ep('played', true)),
    ]);
    const remove = vi
      .spyOn(endpoints, 'removePlaylistItems')
      .mockResolvedValue({ snapshot_id: 's' });
    await syncArchive();
    const state = useArchiveStore.getState();
    expect(Object.keys(state.pending)).toEqual(['other']);
    expect(remove).toHaveBeenCalledWith('arc', ['spotify:episode:played']);
    expect(state.removed).toEqual({});
  });

  describe('reading only what is new', () => {
    /** The playlist on Spotify: each edit gives it a new snapshot. */
    let list: string[];
    let edits: number;
    let read: ReturnType<typeof vi.fn>;
    const edit = (next: string[]) => {
      list = next;
      edits++;
    };
    const pending = () => Object.keys(useArchiveStore.getState().pending);

    beforeEach(async () => {
      list = ['a', 'b', 'c'];
      edits = 0;
      vi.spyOn(endpoints, 'getPlaylistSnapshot').mockImplementation(
        async () => `s${edits}`,
      );
      read = vi
        .spyOn(endpoints, 'getPlaylistItems')
        .mockImplementation(async (_id, _signal, offset = 0) =>
          list.slice(offset).map((id) => item(ep(id))),
        );
      await syncArchive();
      expect(pending()).toEqual(['a', 'b', 'c']);
      read.mockClear();
    });

    it('reads nothing when the playlist did not change', async () => {
      await syncArchive();
      expect(read).not.toHaveBeenCalled();
    });

    it('reads only the end after an episode was added', async () => {
      edit(['a', 'b', 'c', 'd']);
      await syncArchive();
      expect(read.mock.calls.map((call) => call[2])).toEqual([2]);
      expect(pending()).toEqual(['a', 'b', 'c', 'd']);
      read.mockClear();
      edit(['a', 'b', 'c', 'd', 'e']);
      await syncArchive();
      expect(read.mock.calls.map((call) => call[2])).toEqual([3]);
      expect(pending()).toEqual(['a', 'b', 'c', 'd', 'e']);
    });

    it.each([
      ['the first', ['b', 'c']],
      ['the last', ['a', 'b']],
      ['one, with another added', ['a', 'c', 'd']],
      ['all', []],
    ])('reads it all when %s was taken out elsewhere', async (_, next) => {
      edit(next);
      await syncArchive();
      expect(read).toHaveBeenCalledTimes(2);
      expect(pending().sort()).toEqual(next);
      read.mockClear();
      await syncArchive();
      expect(read).not.toHaveBeenCalled();
    });

    it('keeps looking for an episode written here that is not there', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      vi.spyOn(endpoints, 'addPlaylistItems').mockImplementation(async () => {
        // Restored on another device right away.
        edits += 2;
        return { snapshot_id: 'x' };
      });
      useArchiveStore.getState().archive(ep('mine') as SimplifiedEpisode);
      await syncArchive();
      // It may just not show up yet.
      expect(pending()).toContain('mine');
      expect(useArchiveStore.getState().cursor).toBeNull();
      vi.advanceTimersByTime(120_000);
      await syncArchive();
      expect(pending()).toEqual(['a', 'b', 'c']);
      vi.useRealTimers();
    });

    it('forgets where it was on logout', () => {
      useAuth.setState({ tokens: {} as never });
      useAuth.setState({ tokens: null });
      expect(useArchiveStore.getState().cursor).toBeNull();
    });

    it('starts over with another playlist', () => {
      const { setPlaylistId } = useArchiveStore.getState();
      setPlaylistId('arc');
      expect(useArchiveStore.getState().cursor).not.toBeNull();
      setPlaylistId('new');
      expect(useArchiveStore.getState().cursor).toBeNull();
    });
  });

  describe('checking again', () => {
    const of = (id: string, show: string, played?: boolean) => {
      const { resume_point, ...episode } = ep(id, played);
      return {
        ...episode,
        show: { id: show },
        ...(played !== undefined && { resume_point }),
      } as unknown as Episode;
    };
    let remove: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      remove = vi
        .spyOn(endpoints, 'removePlaylistItems')
        .mockResolvedValue({ snapshot_id: 's' });
      // Known already: it reads everything all the same.
      useArchiveStore.setState({
        cursor: { snapshot: 's1', count: 6, lastUri: 'x', at: 1 },
      });
    });
    afterEach(() => queryClient.clear());

    it('takes out what is played on Spotify, asking by show', async () => {
      vi.spyOn(endpoints, 'getPlaylistItems').mockResolvedValue([
        ...['a', 'b', 'c', 'd'].map((id) => item(of(id, 'big'))),
        item(of('e', 'small')),
      ]);
      const list = vi
        .spyOn(endpoints, 'getShowEpisodes')
        .mockResolvedValueOnce({
          items: [of('new', 'big', false), of('a', 'big', true)],
          next: 'more',
        } as never)
        .mockResolvedValueOnce({
          items: [of('b', 'big', false), of('c', 'big', false)],
          next: null,
        } as never);
      // `d` is no longer in the list of the show.
      const one = vi
        .spyOn(endpoints, 'getEpisode')
        .mockImplementation(async (id) => of(id, 'any', id === 'e'));
      expect(await recheckArchive()).toEqual({ completed: 2, failed: 0 });
      expect(list.mock.calls.map((call) => call[1])).toEqual([0, 2]);
      expect(one.mock.calls.map(([id]) => id).sort()).toEqual(['d', 'e']);
      expect(Object.keys(useArchiveStore.getState().pending)).toEqual([
        'b',
        'c',
        'd',
      ]);
      expect(remove).toHaveBeenCalledWith('arc', [
        'spotify:episode:a',
        'spotify:episode:e',
      ]);
    });

    it('leaves in the archive what it cannot check', async () => {
      vi.spyOn(endpoints, 'getPlaylistItems').mockResolvedValue([
        item(of('a', 'one')),
        item(of('b', 'two')),
      ]);
      vi.spyOn(endpoints, 'getEpisode').mockImplementation(async (id) => {
        if (id === 'a') throw new Error('offline');
        return of(id, 'two', false);
      });
      expect(await recheckArchive()).toEqual({ completed: 0, failed: 1 });
      expect(Object.keys(useArchiveStore.getState().pending)).toEqual([
        'a',
        'b',
      ]);
    });
  });
});
