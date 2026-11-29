import { queryClient } from '../../lib/query/query-client';
import * as endpoints from '../../lib/spotify/endpoints';
import type {
  Episode,
  PlaylistItem,
  SavedShow,
  SimplifiedPlaylist,
} from '../../lib/spotify/types';
import { useLibraryPrefs } from '../../lib/storage/library-prefs';
import { useSettings } from '../../lib/storage/settings';
import { libraryKeys } from '../library/queries';
import {
  decodeSettings,
  describeSettings,
  type SettingsPayload,
} from './settings-codec';
import {
  ensureSettingsPlaylist,
  flushSettings,
  resetSettingsSync,
  syncSettings,
  useSettingsSync,
} from './settings-sync';

const episode = (showId: string, n = 1) =>
  ({
    id: `${showId}e${n}`,
    uri: `spotify:episode:${showId}e${n}`,
    type: 'episode',
    show: { id: showId },
  }) as Episode;
const item = (showId: string | null): PlaylistItem => ({
  added_at: null,
  is_local: false,
  item: showId ? episode(showId) : null,
});
const playlist = (id: string, description: string, owner = 'me') =>
  ({
    id,
    name: 'whatever',
    description,
    owner: { id: owner, display_name: null },
  }) as SimplifiedPlaylist;

const remote = (over: Partial<SettingsPayload> = {}): SettingsPayload => ({
  updatedAt: 5000,
  prefs: {
    theme: 'light',
    language: 'en',
    skipBackSeconds: 5,
    skipForwardSeconds: 60,
    chartsMarket: 'us',
    view: 'list',
    sort: 'manual',
  },
  items: 3,
  placed: 2,
  oldest: [false, true, true],
  ...over,
});

function seedLibrary(showIds: string[]) {
  queryClient.setQueryData(
    libraryKeys.savedShows,
    showIds.map((id) => ({ added_at: '', show: { id } }) as SavedShow),
  );
  for (const id of showIds)
    queryClient.setQueryData(libraryKeys.latestEpisodes(id), {
      items: [episode(id, 9)],
    });
}

function mockRemote(description: string, items: PlaylistItem[]) {
  vi.spyOn(endpoints, 'getPlaylist').mockResolvedValue(
    playlist('set', description),
  );
  vi.spyOn(endpoints, 'getPlaylistItems').mockResolvedValue(items);
}

describe('settings sync', () => {
  let replace: ReturnType<typeof vi.spyOn>;
  let details: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    queryClient.clear();
    useSettingsSync.setState({ playlistId: 'set', updatedAt: 0, writtenAt: 0 });
    resetSettingsSync();
    vi.spyOn(endpoints, 'libraryContains').mockResolvedValue([true]);
    replace = vi
      .spyOn(endpoints, 'replacePlaylistItems')
      .mockResolvedValue({ snapshot_id: '' });
    details = vi
      .spyOn(endpoints, 'updatePlaylistDetails')
      .mockResolvedValue(undefined);
  });

  afterEach(() => vi.restoreAllMocks());

  it('finds the playlist by its marker, else creates it', async () => {
    useSettingsSync.setState({ playlistId: null });
    vi.spyOn(endpoints, 'getMe').mockResolvedValue({ id: 'me' } as never);
    const mine = describeSettings(remote());
    vi.spyOn(endpoints, 'getMyPlaylists').mockResolvedValue([
      playlist('other', mine, 'someone'),
      playlist('mine', `Renamed ${mine.split('· ')[1]}`),
    ]);
    expect(await ensureSettingsPlaylist()).toBe('mine');
    expect(useSettingsSync.getState().playlistId).toBe('mine');

    resetSettingsSync();
    useSettingsSync.setState({ playlistId: null });
    vi.spyOn(endpoints, 'getMyPlaylists').mockResolvedValue([]);
    const create = vi
      .spyOn(endpoints, 'createPlaylist')
      .mockResolvedValue(playlist('new', ''));
    expect(await ensureSettingsPlaylist()).toBe('new');
    expect(create).toHaveBeenCalledWith(
      'Spoticast · Settings',
      'Spoticast settings, do not edit · ',
    );
  });

  it('applies a newer copy: settings, manual order and episode order', async () => {
    useLibraryPrefs.setState({ episodeSort: { x: 'oldest' } });
    useSettingsSync.setState({ updatedAt: 0 });
    mockRemote(describeSettings(remote()), [item('b'), item('a'), item('c')]);

    await syncSettings();

    expect(useSettings.getState()).toMatchObject({
      theme: 'light',
      language: 'en',
      skipBackSeconds: 5,
      skipForwardSeconds: 60,
      chartsMarket: 'us',
    });
    expect(useLibraryPrefs.getState()).toMatchObject({
      view: 'list',
      sort: 'manual',
      manualOrder: ['b', 'a'],
      episodeSort: { a: 'oldest', c: 'oldest' },
    });
    expect(useSettingsSync.getState()).toMatchObject({
      updatedAt: 5000,
      writtenAt: 5000,
    });
    // Applying is not an edit: nothing to write back.
    await flushSettings();
    expect(details).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });

  it('puts a show whose episode is gone last', async () => {
    useSettingsSync.setState({ updatedAt: 0 });
    mockRemote(describeSettings(remote()), [item('b'), item(null), item('c')]);

    await syncSettings();

    expect(useLibraryPrefs.getState()).toMatchObject({
      manualOrder: ['b'],
      episodeSort: { c: 'oldest' },
    });
  });

  it('keeps the local episode order when the items changed elsewhere', async () => {
    useLibraryPrefs.setState({ episodeSort: { x: 'oldest' } });
    useSettingsSync.setState({ updatedAt: 0 });
    // An item was removed in Spotify: the flags no longer line up.
    mockRemote(describeSettings(remote()), [item('b'), item('c')]);

    await syncSettings();

    expect(useLibraryPrefs.getState()).toMatchObject({
      manualOrder: ['b', 'c'],
      episodeSort: { x: 'oldest' },
    });
  });

  it('writes the local copy when it is newer', async () => {
    seedLibrary(['a', 'b', 'c']);
    useSettings.setState({ theme: 'dark', skipBackSeconds: 15 });
    useLibraryPrefs.setState({
      sort: 'manual',
      manualOrder: ['c', 'gone', 'a'],
      episodeSort: { a: 'oldest' },
    });
    const { updatedAt } = useSettingsSync.getState();
    expect(updatedAt).toBeGreaterThan(5000);
    mockRemote(describeSettings(remote({ updatedAt: 1000 })), [item('b')]);

    await syncSettings();

    // Placed shows first (unfollowed ones skipped), then the others.
    expect(replace).toHaveBeenCalledWith('set', [
      'spotify:episode:ce9',
      'spotify:episode:ae9',
      'spotify:episode:be1',
    ]);
    const written = decodeSettings(details.mock.calls[0][1].description);
    expect(written).toMatchObject({
      kind: 'valid',
      payload: {
        updatedAt,
        items: 3,
        placed: 2,
        oldest: [false, true, false],
        prefs: { theme: 'dark', skipBackSeconds: 15, sort: 'manual' },
      },
    });
    expect(useSettingsSync.getState().writtenAt).toBe(updatedAt);
  });

  it('reuses the episodes already in the playlist', async () => {
    seedLibrary(['a', 'b']);
    useLibraryPrefs.setState({ manualOrder: ['b', 'a'] });
    mockRemote(describeSettings(remote({ updatedAt: 1 })), [
      item('b'),
      item('a'),
    ]);

    await syncSettings();

    expect(replace).not.toHaveBeenCalled();
    expect(details).toHaveBeenCalledTimes(1);
  });

  it('writes a first copy into an empty playlist', async () => {
    seedLibrary([]);
    mockRemote('Spoticast settings, do not edit · ', []);

    await syncSettings();

    expect(details).toHaveBeenCalledTimes(1);
    expect(useSettingsSync.getState().updatedAt).toBeGreaterThan(0);
    expect(useSettingsSync.getState().writtenAt).toBe(
      useSettingsSync.getState().updatedAt,
    );
  });

  it('leaves a copy it already wrote alone', async () => {
    useSettingsSync.setState({ updatedAt: 5000, writtenAt: 5000 });
    // A stale read still shows the previous edit.
    mockRemote(describeSettings(remote({ updatedAt: 4000 })), []);

    await syncSettings();

    expect(details).not.toHaveBeenCalled();
  });

  it('looks the playlist up again when it is gone', async () => {
    vi.spyOn(endpoints, 'getMe').mockResolvedValue({ id: 'me' } as never);
    vi.spyOn(endpoints, 'getMyPlaylists').mockResolvedValue([
      playlist('again', describeSettings(remote())),
    ]);
    vi.spyOn(endpoints, 'getPlaylist')
      .mockRejectedValueOnce(
        new (await import('../../lib/spotify/client')).SpotifyApiError(
          404,
          'gone',
        ),
      )
      .mockResolvedValue(playlist('again', describeSettings(remote())));
    vi.spyOn(endpoints, 'getPlaylistItems').mockResolvedValue([]);

    await syncSettings();

    expect(useSettingsSync.getState().playlistId).toBe('again');
    expect(useSettings.getState().theme).toBe('light');
  });
});
