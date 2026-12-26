import { clearLog, snapshotLog } from '../../lib/diagnostics/log';
import { queryClient } from '../../lib/query/query-client';
import { SpotifyApiError } from '../../lib/spotify/client';
import * as endpoints from '../../lib/spotify/endpoints';
import type { Device, Episode } from '../../lib/spotify/types';
import { usePositions } from '../../lib/storage/positions';
import { useSettings } from '../../lib/storage/settings';
import { useToasts } from '../../lib/storage/toasts';
import {
  moveInQueue,
  queueKey,
  resetQueuePlaylistCache,
  type QueueData,
} from '../queue/queue';
import { useQueueStore } from '../queue/queue-store';
import type { NowPlaying } from './playback';
import {
  PLAY_ALL_LIMIT,
  answerDevicePrompt,
  playAll,
  playEpisode,
  resetQueueSync,
  savePlaybackPosition,
  seekTo,
  setNowPlaying,
  switchToSpotify,
  togglePlay,
  watchQueue,
} from './player-controller';
import { usePlayer } from './player-store';

const ep = (id: string) =>
  ({
    id,
    uri: `spotify:episode:${id}`,
    type: 'episode',
    resume_point: { fully_played: false, resume_position_ms: 5000 },
  }) as Episode;

const playing = (id: string, patch: Partial<NowPlaying> = {}): NowPlaying => ({
  uri: `spotify:episode:${id}`,
  id,
  type: 'episode',
  name: id,
  showName: 'Show',
  durationMs: 3_600_000,
  positionMs: 60_000,
  updatedAt: Date.now(),
  paused: false,
  contextUri: 'spotify:playlist:pl',
  // A Connect device: the sync must work without the SDK.
  deviceId: 'speaker',
  deviceName: 'Speaker',
  isLocal: false,
  video: false,
  ...patch,
});

describe('Up Next sync', () => {
  let play: ReturnType<typeof vi.spyOn>;
  let stopWatching: () => void;

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    resetQueuePlaylistCache();
    resetQueueSync();
    useQueueStore.setState({ playlistId: 'pl', userId: 'me' });
    vi.spyOn(endpoints, 'libraryContains').mockResolvedValue([true]);
    vi.spyOn(endpoints, 'reorderPlaylistItem').mockResolvedValue({
      snapshot_id: 's',
    });
    vi.spyOn(endpoints, 'removePlaylistItems').mockResolvedValue({
      snapshot_id: 's',
    });
    // Keep the poll from replacing the state set by the tests.
    vi.spyOn(endpoints, 'getPlaybackState').mockReturnValue(
      new Promise(() => undefined),
    );
    play = vi.spyOn(endpoints, 'startPlayback').mockResolvedValue();
    vi.spyOn(endpoints, 'pausePlayback').mockResolvedValue();
    vi.spyOn(endpoints, 'getEpisode').mockRejectedValue(new Error('offline'));
    usePositions.setState({ positions: {} });
    queryClient.setQueryData<QueueData>(queueKey, {
      episodes: [ep('a'), ep('b'), ep('c'), ep('d')],
      otherCount: 0,
    });
    usePlayer.setState({ nowPlaying: null, localDeviceId: undefined });
    stopWatching = watchQueue();
  });

  afterEach(() => {
    stopWatching();
    vi.useRealTimers();
    vi.restoreAllMocks();
    queryClient.clear();
  });

  /** Starts `a` on the speaker so the loaded order is known. */
  async function startA() {
    usePlayer.setState({ nowPlaying: playing('z') });
    await playEpisode(ep('a'));
    play.mockClear();
    usePlayer.setState({ nowPlaying: playing('a') });
  }

  it('reloads at once when the next episode changes while playing', async () => {
    await startA();
    await moveInQueue(2, 1);
    await vi.advanceTimersByTimeAsync(2500);
    expect(play).toHaveBeenCalledWith(
      expect.objectContaining({
        deviceId: 'speaker',
        contextUri: 'spotify:playlist:pl',
        offsetUri: 'spotify:episode:a',
      }),
    );
  });

  it('waits for the next episode when only later ones change', async () => {
    await startA();
    await moveInQueue(3, 2);
    await vi.advanceTimersByTimeAsync(2500);
    expect(play).not.toHaveBeenCalled();

    // The device moves on to b with the old order: reload it on b.
    setNowPlaying(playing('b', { positionMs: 0 }));
    await vi.advanceTimersByTimeAsync(1100);
    expect(play).toHaveBeenCalledWith(
      expect.objectContaining({ offsetUri: 'spotify:episode:b' }),
    );
  });

  it('resumes with the new order after a change while paused', async () => {
    await startA();
    usePlayer.setState({ nowPlaying: playing('a', { paused: true }) });
    await moveInQueue(2, 1);
    await vi.advanceTimersByTimeAsync(2500);
    expect(play).not.toHaveBeenCalled();

    await togglePlay();
    expect(play).toHaveBeenCalledWith(
      expect.objectContaining({
        contextUri: 'spotify:playlist:pl',
        offsetUri: 'spotify:episode:a',
        positionMs: 60_000,
      }),
    );
  });

  it('starts the episode Up Next wants when the device moved to another', async () => {
    await startA();
    usePlayer.setState({ nowPlaying: playing('a', { paused: true }) });
    await moveInQueue(2, 1);
    await vi.advanceTimersByTimeAsync(2500);

    // Resumed elsewhere and reached the end: the device picked b, not c.
    setNowPlaying(playing('b', { positionMs: 0 }));
    await vi.advanceTimersByTimeAsync(1100);
    expect(play).toHaveBeenCalledWith(
      expect.objectContaining({
        offsetUri: 'spotify:episode:c',
        positionMs: 5000,
      }),
    );
  });

  it('drops the episode the device moved on from', async () => {
    const remove = vi.mocked(endpoints.removePlaylistItems);
    await startA();
    setNowPlaying(playing('b', { positionMs: 0 }));
    await vi.advanceTimersByTimeAsync(100);
    expect(remove).toHaveBeenCalledWith('pl', ['spotify:episode:a']);
  });

  it('keeps the episode the user switched away from', async () => {
    const remove = vi.mocked(endpoints.removePlaylistItems);
    await startA();
    await playEpisode(ep('c'));
    setNowPlaying(playing('c', { positionMs: 0 }));
    await vi.advanceTimersByTimeAsync(100);
    expect(remove).not.toHaveBeenCalled();
  });

  it('retries on the preferred device when Spotify lost the target', async () => {
    useSettings.setState({
      preferredDevice: {
        kind: 'remote',
        id: 'phone',
        name: 'Pixel',
        type: 'Smartphone',
      },
    });
    vi.spyOn(endpoints, 'getDevices').mockResolvedValue([
      { id: 'phone', name: 'Pixel', type: 'Smartphone' } as Device,
    ]);
    await startA();
    play.mockRejectedValueOnce(new SpotifyApiError(404, 'Device not found'));
    await playEpisode(ep('b'));
    expect(play.mock.calls.map(([options]) => options.deviceId)).toEqual([
      'speaker',
      'phone',
    ]);
  });

  it('asks where to play when Spotify lost the target and no preferred device is there', async () => {
    useSettings.setState({ preferredDevice: null });
    vi.spyOn(endpoints, 'getDevices').mockResolvedValue([
      { id: 'phone', name: 'Pixel', type: 'Smartphone' } as Device,
    ]);
    await startA();
    play.mockRejectedValueOnce(new SpotifyApiError(404, 'Device not found'));
    const started = playEpisode(ep('b'));
    await vi.waitFor(() =>
      expect(usePlayer.getState().devicePrompt).toBe(true),
    );
    expect(play).toHaveBeenCalledTimes(1);
    answerDevicePrompt({ kind: 'device', id: 'phone' });
    await started;
    expect(play.mock.calls.map(([options]) => options.deviceId)).toEqual([
      'speaker',
      'phone',
    ]);
  });

  it('fails without asking when a reload of its own lost the device', async () => {
    useSettings.setState({ preferredDevice: null });
    vi.spyOn(endpoints, 'getDevices').mockResolvedValue([]);
    await startA();
    play.mockRejectedValue(new SpotifyApiError(404, 'Device not found'));
    // Up Next changes under the playing episode: the controller reloads.
    await moveInQueue(1, 3);
    await vi.advanceTimersByTimeAsync(2500);
    expect(play).toHaveBeenCalled();
    expect(usePlayer.getState().devicePrompt).toBe(false);
  });

  it('leaves the device alone when the order is unchanged', async () => {
    await startA();
    setNowPlaying(playing('b', { positionMs: 0 }));
    await vi.advanceTimersByTimeAsync(2500);
    expect(play).not.toHaveBeenCalled();
  });
});

describe('a start after a queue change', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    queryClient.clear();
    usePlayer.setState({ nowPlaying: null });
  });

  it('gives Spotify a moment to apply the new order', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    resetQueuePlaylistCache();
    resetQueueSync();
    useQueueStore.setState({ playlistId: 'pl', userId: 'me' });
    vi.spyOn(endpoints, 'libraryContains').mockResolvedValue([true]);
    vi.spyOn(endpoints, 'getEpisode').mockRejectedValue(new Error('offline'));
    vi.spyOn(endpoints, 'getPlaybackState').mockReturnValue(
      new Promise(() => undefined),
    );
    let movedAt = 0;
    vi.spyOn(endpoints, 'reorderPlaylistItem').mockImplementation(async () => {
      movedAt = Date.now();
      return { snapshot_id: 's' };
    });
    let startedAt = 0;
    vi.spyOn(endpoints, 'startPlayback').mockImplementation(async () => {
      startedAt = Date.now();
    });
    queryClient.setQueryData<QueueData>(queueKey, {
      episodes: [ep('a'), ep('b')],
      otherCount: 0,
    });
    usePlayer.setState({ nowPlaying: playing('z') });
    const started = playEpisode(ep('b'));
    await vi.advanceTimersByTimeAsync(1500);
    await started;
    expect(startedAt - movedAt).toBeGreaterThanOrEqual(1000);
  });

  it('is not overtaken by a reload of the episode it replaces', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    resetQueuePlaylistCache();
    resetQueueSync();
    useQueueStore.setState({ playlistId: 'pl', userId: 'me' });
    vi.spyOn(endpoints, 'libraryContains').mockResolvedValue([true]);
    // A slow answer: the queue has changed long before the start goes out.
    vi.spyOn(endpoints, 'getEpisode').mockImplementation(
      () => new Promise(() => undefined),
    );
    vi.spyOn(endpoints, 'getPlaybackState').mockReturnValue(
      new Promise(() => undefined),
    );
    vi.spyOn(endpoints, 'reorderPlaylistItem').mockResolvedValue({
      snapshot_id: 's',
    });
    const play = vi.spyOn(endpoints, 'startPlayback').mockResolvedValue();
    queryClient.setQueryData<QueueData>(queueKey, {
      episodes: [ep('a'), ep('b'), ep('c')],
      otherCount: 0,
    });
    const stop = watchQueue();
    usePlayer.setState({ nowPlaying: playing('z') });
    const first = playEpisode(ep('a'));
    await vi.advanceTimersByTimeAsync(4000);
    await first;
    usePlayer.setState({ nowPlaying: playing('a') });
    play.mockClear();
    const second = playEpisode(ep('c'));
    await vi.advanceTimersByTimeAsync(6000);
    await second;
    expect(play.mock.calls.map(([o]) => o.offsetUri)).toEqual([
      'spotify:episode:c',
    ]);
    stop();
  });
});

describe('playAll', () => {
  beforeEach(() => {
    resetQueuePlaylistCache();
    resetQueueSync();
    useQueueStore.setState({ playlistId: 'pl', userId: 'me' });
    vi.spyOn(endpoints, 'libraryContains').mockResolvedValue([true]);
    vi.spyOn(endpoints, 'getPlaybackState').mockReturnValue(
      new Promise(() => undefined),
    );
    vi.spyOn(endpoints, 'getEpisode').mockRejectedValue(new Error('offline'));
    usePositions.setState({ positions: {} });
    queryClient.setQueryData<QueueData>(queueKey, {
      episodes: [ep('a')],
      otherCount: 0,
    });
    // Playing on the speaker: the start stays there.
    usePlayer.setState({ nowPlaying: playing('a') });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    queryClient.clear();
    usePlayer.setState({ nowPlaying: null });
  });

  it('queues at most the limit and plays the first episode', async () => {
    const add = vi
      .spyOn(endpoints, 'addPlaylistItems')
      .mockResolvedValue({ snapshot_id: 's' });
    const play = vi.spyOn(endpoints, 'startPlayback').mockResolvedValue();
    const many = Array.from({ length: PLAY_ALL_LIMIT + 5 }, (_, i) =>
      ep(`e${i}`),
    );
    await playAll(many);
    expect(add.mock.calls[0][1]).toHaveLength(PLAY_ALL_LIMIT);
    expect(play).toHaveBeenCalledWith(
      expect.objectContaining({
        deviceId: 'speaker',
        contextUri: 'spotify:playlist:pl',
        offsetUri: 'spotify:episode:e0',
        positionMs: 5000,
      }),
    );
  });
});

describe('a start in flight', () => {
  beforeEach(() => {
    resetQueuePlaylistCache();
    resetQueueSync();
    useQueueStore.setState({ playlistId: 'pl', userId: 'me' });
    useSettings.setState({
      preferredDevice: {
        kind: 'remote',
        id: 'speaker',
        name: 'Speaker',
        type: 'Speaker',
      },
    });
    vi.spyOn(endpoints, 'libraryContains').mockResolvedValue([true]);
    vi.spyOn(endpoints, 'getPlaybackState').mockReturnValue(
      new Promise(() => undefined),
    );
    vi.spyOn(endpoints, 'getEpisode').mockRejectedValue(new Error('offline'));
    vi.spyOn(endpoints, 'getDevices').mockResolvedValue([
      { id: 'speaker', name: 'Speaker', type: 'Speaker' } as Device,
    ]);
    queryClient.setQueryData<QueueData>(queueKey, {
      episodes: [],
      otherCount: 0,
    });
    usePlayer.setState({ nowPlaying: null, localDeviceId: undefined });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    queryClient.clear();
  });

  it('is not started again by play before anything is loaded', async () => {
    vi.spyOn(endpoints, 'addPlaylistItems').mockResolvedValue({
      snapshot_id: 's',
    });
    const play = vi.spyOn(endpoints, 'startPlayback').mockResolvedValue();
    await playAll([ep('a'), ep('b')]);
    // Started, but the device has not reported it yet: play again.
    await togglePlay();
    expect(play).toHaveBeenCalledTimes(1);
  });
});

describe('start position', () => {
  let play: ReturnType<typeof vi.spyOn>;
  let getEpisode: ReturnType<typeof vi.spyOn>;

  /** `id` as Spotify has it now, with its resume point at `seconds`. */
  const onSpotify = (id: string, seconds: number, fully_played = false) =>
    ({
      ...ep(id),
      resume_point: { fully_played, resume_position_ms: seconds * 1000 },
    }) as Episode;

  beforeEach(() => {
    resetQueuePlaylistCache();
    resetQueueSync();
    useQueueStore.setState({ playlistId: 'pl', userId: 'me' });
    useSettings.setState({ preferredDevice: null });
    vi.spyOn(endpoints, 'libraryContains').mockResolvedValue([true]);
    vi.spyOn(endpoints, 'getPlaybackState').mockReturnValue(
      new Promise(() => undefined),
    );
    vi.spyOn(endpoints, 'reorderPlaylistItem').mockResolvedValue({
      snapshot_id: 's',
    });
    vi.spyOn(endpoints, 'pausePlayback').mockResolvedValue();
    play = vi.spyOn(endpoints, 'startPlayback').mockResolvedValue();
    getEpisode = vi.spyOn(endpoints, 'getEpisode');
    usePositions.setState({ positions: {} });
    // A stale cache: the resume point from before the last listen.
    queryClient.setQueryData<QueueData>(queueKey, {
      episodes: [onSpotify('a', 0), ep('b')],
      otherCount: 0,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    queryClient.clear();
    usePlayer.setState({ nowPlaying: null, localDeviceId: undefined });
  });

  const startedAt = () => play.mock.calls.at(-1)?.[0].positionMs;

  describe.each([
    ['a Connect device', { deviceId: 'speaker', isLocal: false }],
    ['this browser', { deviceId: 'sdk', isLocal: true }],
  ])('on %s', (_, device) => {
    beforeEach(() => {
      // Nothing plays: the start goes to the preferred device.
      useSettings.setState({
        preferredDevice: device.isLocal
          ? { kind: 'local' }
          : { kind: 'remote', id: 'speaker', name: 'Speaker', type: 'Speaker' },
      });
      vi.spyOn(endpoints, 'getDevices').mockResolvedValue([
        { id: 'speaker', name: 'Speaker', type: 'Speaker' } as Device,
      ]);
      usePlayer.setState({
        sdkStatus: device.isLocal ? 'ready' : 'idle',
        localDeviceId: device.isLocal ? 'sdk' : undefined,
        nowPlaying: playing('z', { paused: true, ...device }),
      });
    });

    it('reads the resume point fresh instead of the cached one', async () => {
      getEpisode.mockResolvedValue(onSpotify('a', 120));
      await playEpisode(onSpotify('a', 0));
      expect(startedAt()).toBe(120_000);
    });

    it('starts where the app saw it last when Spotify lags behind', async () => {
      getEpisode.mockResolvedValue(onSpotify('a', 120));
      // Paused at 5 minutes, then something else played.
      setNowPlaying(
        playing('a', { positionMs: 300_000, paused: true, ...device }),
      );
      setNowPlaying(playing('z', { paused: true, ...device }));
      await playEpisode(onSpotify('a', 0));
      expect(startedAt()).toBe(300_000);
    });

    it('starts further on when listened elsewhere meanwhile', async () => {
      usePositions.getState().remember('spotify:episode:a', 60_000);
      getEpisode.mockResolvedValue(onSpotify('a', 900));
      await playEpisode(onSpotify('a', 0));
      expect(startedAt()).toBe(900_000);
    });

    it('falls back to the cache and the saved position offline', async () => {
      getEpisode.mockRejectedValue(new Error('offline'));
      usePositions.getState().remember('spotify:episode:a', 60_000);
      await playEpisode(onSpotify('a', 30));
      expect(startedAt()).toBe(60_000);
    });

    it('starts a finished episode from the beginning', async () => {
      usePositions.getState().remember('spotify:episode:a', 60_000);
      getEpisode.mockResolvedValue(onSpotify('a', 0, true));
      await playEpisode(onSpotify('a', 0));
      expect(startedAt()).toBe(0);
    });

    it('goes on with a finished episode being listened to again', async () => {
      getEpisode.mockResolvedValue({
        ...onSpotify('a', 3166, true),
        duration_ms: 6_300_000,
      });
      await playEpisode(onSpotify('a', 0));
      expect(startedAt()).toBe(3_166_000);
    });
  });

  it('remembers the episode switched away from', async () => {
    getEpisode.mockRejectedValue(new Error('offline'));
    usePlayer.setState({ nowPlaying: playing('a', { positionMs: 90_000 }) });
    setNowPlaying(playing('b', { positionMs: 0 }));
    expect(usePositions.getState().positions['spotify:episode:a'].ms).toBe(
      90_000,
    );
  });

  it('remembers where playback is when the app is hidden', () => {
    usePlayer.setState({
      nowPlaying: playing('a', { positionMs: 42_000, paused: true }),
    });
    savePlaybackPosition();
    expect(usePositions.getState().positions['spotify:episode:a'].ms).toBe(
      42_000,
    );
  });

  it('remembers the position on pause', async () => {
    usePlayer.setState({
      nowPlaying: playing('a', { positionMs: 75_000, updatedAt: Date.now() }),
    });
    await togglePlay();
    expect(
      usePositions.getState().positions['spotify:episode:a'].ms,
    ).toBeGreaterThanOrEqual(75_000);
  });
});

describe('diagnostics log', () => {
  beforeEach(() => {
    clearLog();
    vi.spyOn(endpoints, 'getPlaybackState').mockReturnValue(
      new Promise(() => undefined),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    usePlayer.setState({ nowPlaying: null });
  });

  it('logs commands sent to a Connect device', async () => {
    usePlayer.setState({ nowPlaying: playing('a') });
    vi.spyOn(endpoints, 'seekPlayback').mockResolvedValue();
    await seekTo(120_000);
    expect(snapshotLog()).toContainEqual(
      expect.objectContaining({
        a: 'cmd',
        e: 'seek',
        d: expect.objectContaining({
          target: 'remote',
          device: 'speaker',
          to: 120,
        }),
      }),
    );
  });

  it('logs the retry when the device is gone', async () => {
    useSettings.setState({
      preferredDevice: {
        kind: 'remote',
        id: 'phone',
        name: 'Phone',
        type: 'Smartphone',
      },
    });
    usePlayer.setState({
      nowPlaying: playing('a', { paused: true, contextUri: null }),
    });
    vi.spyOn(endpoints, 'startPlayback')
      .mockRejectedValueOnce(new SpotifyApiError(404, 'Device not found'))
      .mockResolvedValue();
    vi.spyOn(endpoints, 'getDevices').mockResolvedValue([
      { id: 'phone', name: 'Phone', type: 'Smartphone' } as Device,
    ]);
    await togglePlay();
    const events = snapshotLog().map((entry) => [entry.e, entry.d?.device]);
    expect(events).toEqual(
      expect.arrayContaining([
        ['resume', 'speaker'],
        ['device not found', 'speaker'],
        ['retry', 'phone'],
      ]),
    );
  });
});

describe('switchToSpotify', () => {
  const device = (id: string, type: string) =>
    ({ id, type, name: id, is_active: false, is_restricted: false }) as Device;

  beforeEach(() => {
    vi.spyOn(endpoints, 'getPlaybackState').mockReturnValue(
      new Promise(() => undefined),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    usePlayer.setState({ nowPlaying: null, localDeviceId: undefined });
    useToasts.setState({ toasts: [] });
  });

  it('keeps a paused episode paused on the Spotify app', async () => {
    vi.spyOn(window, 'matchMedia').mockReturnValue({
      matches: true,
    } as MediaQueryList);
    usePlayer.setState({
      localDeviceId: 'web',
      nowPlaying: playing('a', {
        paused: true,
        deviceId: 'web',
        isLocal: true,
      }),
    });
    vi.spyOn(endpoints, 'getDevices').mockResolvedValue([
      device('web', 'Computer'),
      device('phone', 'Smartphone'),
    ]);
    const transfer = vi
      .spyOn(endpoints, 'transferPlayback')
      .mockResolvedValue();
    await switchToSpotify('pl');
    expect(transfer).toHaveBeenCalledWith('phone', false);
  });

  it('does not move playback to a computer from a phone', async () => {
    vi.spyOn(window, 'matchMedia').mockReturnValue({
      matches: true,
    } as MediaQueryList);
    usePlayer.setState({
      localDeviceId: 'web',
      nowPlaying: playing('a', { deviceId: 'web', isLocal: true }),
    });
    vi.spyOn(endpoints, 'getDevices').mockResolvedValue([
      device('web', 'Smartphone'),
      device('pc', 'Computer'),
    ]);
    const transfer = vi.spyOn(endpoints, 'transferPlayback');
    await switchToSpotify('pl');
    expect(transfer).not.toHaveBeenCalled();
    expect(useToasts.getState().toasts.at(-1)?.message).toBe(
      'Press Play in Spotify to continue.',
    );
  });

  it('tells the user to press Play when the app is not reachable', async () => {
    usePlayer.setState({ localDeviceId: 'web', nowPlaying: playing('a') });
    vi.spyOn(endpoints, 'getDevices').mockResolvedValue([
      device('web', 'Computer'),
    ]);
    const transfer = vi.spyOn(endpoints, 'transferPlayback');
    await switchToSpotify('pl');
    expect(transfer).not.toHaveBeenCalled();
    expect(useToasts.getState().toasts.at(-1)?.message).toBe(
      'Press Play in Spotify to continue.',
    );
  });
});
