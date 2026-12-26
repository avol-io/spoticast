import { queryClient } from '../../lib/query/query-client';
import * as endpoints from '../../lib/spotify/endpoints';
import type { Episode } from '../../lib/spotify/types';
import {
  addToQueue,
  ensureQueuePlaylist,
  moveInQueue,
  clearQueue,
  insertIntoQueue,
  moveToHead,
  prependToQueue,
  pruneFinishedFromQueue,
  removeManyFromQueue,
  queueKey,
  removeFromQueue,
  resetQueuePlaylistCache,
  type QueueData,
} from './queue';
import { resetResumePoints } from '../../lib/spotify/resume-points';
import type { NowPlaying } from '../player/playback';
import { usePlayer } from '../player/player-store';
import { useArchiveStore } from '../archive/archive-store';
import { useQueueStore } from './queue-store';

const ep = (id: string) =>
  ({ id, uri: `spotify:episode:${id}`, type: 'episode' }) as Episode;
const uris = () =>
  queryClient.getQueryData<QueueData>(queueKey)?.episodes.map((e) => e.id);

describe('queue', () => {
  beforeEach(() => {
    resetQueuePlaylistCache();
    useQueueStore.setState({ playlistId: 'pl', userId: 'me' });
    vi.spyOn(endpoints, 'libraryContains').mockResolvedValue([true]);
    queryClient.setQueryData<QueueData>(queueKey, {
      episodes: [ep('a'), ep('b'), ep('c')],
      otherCount: 0,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    queryClient.clear();
  });

  it('inserts "play next" after the playing head', async () => {
    const add = vi
      .spyOn(endpoints, 'addPlaylistItems')
      .mockResolvedValue({ snapshot_id: 's' });
    await addToQueue(ep('x'), 'next', 'spotify:episode:a');
    expect(add).toHaveBeenCalledWith('pl', ['spotify:episode:x'], 1);
    expect(uris()).toEqual(['a', 'x', 'b', 'c']);
  });

  it('moves an already queued episode to the end for "play last"', async () => {
    const reorder = vi
      .spyOn(endpoints, 'reorderPlaylistItem')
      .mockResolvedValue({ snapshot_id: 's' });
    await addToQueue(ep('a'), 'last');
    expect(reorder).toHaveBeenCalledWith('pl', 0, 3);
    expect(uris()).toEqual(['b', 'c', 'a']);
  });

  it('moves the played episode to the head', async () => {
    const reorder = vi
      .spyOn(endpoints, 'reorderPlaylistItem')
      .mockResolvedValue({ snapshot_id: 's' });
    await moveToHead(ep('c'));
    expect(reorder).toHaveBeenCalledWith('pl', 2, 0);
    expect(uris()).toEqual(['c', 'a', 'b']);
  });

  it('puts a list at the head without duplicates', async () => {
    const remove = vi
      .spyOn(endpoints, 'removePlaylistItems')
      .mockResolvedValue({ snapshot_id: 's' });
    const add = vi
      .spyOn(endpoints, 'addPlaylistItems')
      .mockResolvedValue({ snapshot_id: 's' });
    await prependToQueue([ep('x'), ep('c'), ep('x')]);
    expect(remove).toHaveBeenCalledWith('pl', ['spotify:episode:c']);
    expect(add).toHaveBeenCalledWith(
      'pl',
      ['spotify:episode:x', 'spotify:episode:c'],
      0,
    );
    expect(uris()).toEqual(['x', 'c', 'a', 'b']);
  });

  it('inserts a batch after the playing head or at the end', async () => {
    vi.spyOn(endpoints, 'removePlaylistItems').mockResolvedValue({
      snapshot_id: 's',
    });
    const add = vi
      .spyOn(endpoints, 'addPlaylistItems')
      .mockResolvedValue({ snapshot_id: 's' });
    await insertIntoQueue([ep('x'), ep('y')], 'next', 'spotify:episode:a');
    expect(add).toHaveBeenLastCalledWith(
      'pl',
      ['spotify:episode:x', 'spotify:episode:y'],
      1,
    );
    expect(uris()).toEqual(['a', 'x', 'y', 'b', 'c']);
    await insertIntoQueue([ep('a'), ep('z')], 'last');
    expect(add).toHaveBeenLastCalledWith(
      'pl',
      ['spotify:episode:a', 'spotify:episode:z'],
      4,
    );
    expect(uris()).toEqual(['x', 'y', 'b', 'c', 'a', 'z']);
  });

  it('removes several episodes in one write', async () => {
    const remove = vi
      .spyOn(endpoints, 'removePlaylistItems')
      .mockResolvedValue({ snapshot_id: 's' });
    await removeManyFromQueue(['spotify:episode:a', 'spotify:episode:q']);
    expect(remove).toHaveBeenCalledWith('pl', ['spotify:episode:a']);
    expect(uris()).toEqual(['b', 'c']);
  });

  it('clears every episode without archiving', async () => {
    const remove = vi
      .spyOn(endpoints, 'removePlaylistItems')
      .mockResolvedValue({ snapshot_id: 's' });
    await clearQueue();
    expect(remove).toHaveBeenCalledWith('pl', [
      'spotify:episode:a',
      'spotify:episode:b',
      'spotify:episode:c',
    ]);
    expect(uris()).toEqual([]);
    expect(useArchiveStore.getState().pending).toEqual({});
  });

  it('runs writes in order', async () => {
    const calls: string[] = [];
    vi.spyOn(endpoints, 'addPlaylistItems').mockImplementation(
      async (_id, [uri], pos) => {
        await new Promise((r) => setTimeout(r, 5));
        calls.push(`${uri}@${pos}`);
        return { snapshot_id: 's' };
      },
    );
    await Promise.all([
      addToQueue(ep('x'), 'last'),
      addToQueue(ep('y'), 'last'),
    ]);
    expect(calls).toEqual(['spotify:episode:x@3', 'spotify:episode:y@4']);
  });

  it('rolls back when Spotify rejects the change', async () => {
    vi.spyOn(endpoints, 'removePlaylistItems').mockRejectedValue(
      new Error('boom'),
    );
    vi.spyOn(endpoints, 'getPlaylistItems').mockResolvedValue([]);
    await expect(removeFromQueue('spotify:episode:b')).rejects.toThrow('boom');
    expect(uris()).toEqual(['a', 'b', 'c']);
  });

  it('reorders with Spotify insert-before semantics', async () => {
    const reorder = vi
      .spyOn(endpoints, 'reorderPlaylistItem')
      .mockResolvedValue({ snapshot_id: 's' });
    await moveInQueue(0, 2);
    expect(reorder).toHaveBeenCalledWith('pl', 0, 3);
    expect(uris()).toEqual(['b', 'c', 'a']);
  });
});

describe('Up Next against Spotify', () => {
  const played = (id: string, resume_position_ms = 0) =>
    ({
      ...ep(id),
      resume_point: { fully_played: true, resume_position_ms },
    }) as Episode;
  const onSpotify = (...ids: string[]) =>
    vi.spyOn(endpoints, 'getPlaylistItems').mockResolvedValue(
      ids.map((id) => ({
        added_at: '2026-01-01T00:00:00Z',
        is_local: false,
        item: ep(id),
      })),
    );

  beforeEach(() => {
    resetQueuePlaylistCache();
    resetResumePoints();
    useQueueStore.setState({ playlistId: 'pl', userId: 'me', kept: [] });
    vi.spyOn(endpoints, 'libraryContains').mockResolvedValue([true]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    queryClient.clear();
    usePlayer.setState({ nowPlaying: null });
  });

  it('drops finished episodes although playlists do not tell', async () => {
    onSpotify('done', 'again', 'playing', 'new');
    vi.spyOn(endpoints, 'getEpisode').mockImplementation(async (id) =>
      id === 'new' ? ep(id) : played(id, id === 'again' ? 90_000 : 0),
    );
    usePlayer.setState({
      nowPlaying: { uri: 'spotify:episode:playing' } as NowPlaying,
    });
    const remove = vi
      .spyOn(endpoints, 'removePlaylistItems')
      .mockResolvedValue({ snapshot_id: 's' });
    await pruneFinishedFromQueue();
    expect(remove).toHaveBeenCalledWith('pl', ['spotify:episode:done']);
    expect(uris()).toEqual(['again', 'playing', 'new']);
  });

  it('keeps a finished episode queued on purpose, until it leaves', async () => {
    onSpotify('a');
    vi.spyOn(endpoints, 'addPlaylistItems').mockResolvedValue({
      snapshot_id: 's',
    });
    const remove = vi
      .spyOn(endpoints, 'removePlaylistItems')
      .mockResolvedValue({ snapshot_id: 's' });
    vi.spyOn(endpoints, 'getEpisode').mockImplementation(async (id) =>
      id === 'done' ? played(id) : ep(id),
    );
    await addToQueue(played('done'), 'last');
    await pruneFinishedFromQueue();
    expect(remove).not.toHaveBeenCalled();
    await removeFromQueue('spotify:episode:done');
    expect(useQueueStore.getState().kept).toEqual([]);
  });

  it('reads Up Next again before moving episodes of an old copy', async () => {
    queryClient.setQueryData<QueueData>(
      queueKey,
      { episodes: [ep('gone'), ep('a'), ep('b')], otherCount: 0 },
      { updatedAt: Date.now() - 3_600_000 },
    );
    onSpotify('a', 'b');
    const reorder = vi
      .spyOn(endpoints, 'reorderPlaylistItem')
      .mockResolvedValue({ snapshot_id: 's' });
    await moveToHead(ep('b'));
    expect(reorder).toHaveBeenCalledWith('pl', 1, 0);
    expect(uris()).toEqual(['b', 'a']);
  });
});

describe('ensureQueuePlaylist', () => {
  beforeEach(() => {
    resetQueuePlaylistCache();
    useQueueStore.setState({ playlistId: null, userId: null });
  });
  afterEach(() => vi.restoreAllMocks());

  it('reuses an existing "Spoticast" playlist owned by the user', async () => {
    vi.spyOn(endpoints, 'getMe').mockResolvedValue({ id: 'me' } as never);
    vi.spyOn(endpoints, 'getMyPlaylists').mockResolvedValue([
      { id: 'other', name: 'Spoticast', owner: { id: 'someone' } },
      { id: 'mine', name: 'Spoticast', owner: { id: 'me' } },
    ] as never);
    const create = vi.spyOn(endpoints, 'createPlaylist');
    expect(await ensureQueuePlaylist()).toBe('mine');
    expect(create).not.toHaveBeenCalled();
    expect(useQueueStore.getState().playlistId).toBe('mine');
  });

  it('creates it once when missing', async () => {
    vi.spyOn(endpoints, 'getMe').mockResolvedValue({ id: 'me' } as never);
    vi.spyOn(endpoints, 'getMyPlaylists').mockResolvedValue([]);
    const create = vi
      .spyOn(endpoints, 'createPlaylist')
      .mockResolvedValue({ id: 'new' } as never);
    const [a, b] = await Promise.all([
      ensureQueuePlaylist(),
      ensureQueuePlaylist(),
    ]);
    expect([a, b]).toEqual(['new', 'new']);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith('Spoticast', expect.any(String));
  });

  it('follows the stored playlist again if the user removed it', async () => {
    useQueueStore.setState({ playlistId: 'kept', userId: 'me' });
    vi.spyOn(endpoints, 'libraryContains').mockResolvedValue([false]);
    const save = vi.spyOn(endpoints, 'saveToLibrary').mockResolvedValue();
    expect(await ensureQueuePlaylist()).toBe('kept');
    expect(save).toHaveBeenCalledWith(['spotify:playlist:kept']);
  });
});
