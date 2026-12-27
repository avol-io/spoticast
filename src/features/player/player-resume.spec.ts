import { clearLog, snapshotLog } from '../../lib/diagnostics/log';
import { useAuth } from '../../lib/spotify/auth';
import * as endpoints from '../../lib/spotify/endpoints';
import type { Device, Episode, PlaybackState } from '../../lib/spotify/types';
import { queueKey, type QueueData } from '../queue/queue';
import { queryClient } from '../../lib/query/query-client';
import { useQueueStore } from '../queue/queue-store';
import * as archive from '../archive/archive-playlist';
import * as lock from '../archive/archive-lock';
import { useArchiveStore, type PendingArchive } from '../archive/archive-store';
import { useToasts } from '../../lib/storage/toasts';
import type { NowPlaying } from './playback';
import { useSettings } from '../../lib/storage/settings';
import {
  answerDevicePrompt,
  archiveSyncDeps,
  initPlayer,
  pause,
  playEpisode,
  resetQueueSync,
  runArchiveSync,
  resume,
  resumeSync,
  seekTo,
  setNowPlaying,
  togglePlay,
  transferTo,
} from './player-controller';
import { usePlayer } from './player-store';

/** Stand-in for the Web Playback SDK: each connect gets a new device id. */
class FakePlayer {
  static last: FakePlayer;
  private listeners = new Map<string, ((arg: unknown) => void)[]>();
  private connects = 0;
  state: unknown = null;
  constructor() {
    FakePlayer.last = this;
  }
  addListener(event: string, cb: (arg: unknown) => void) {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), cb]);
    return true;
  }
  removeListener() {
    return true;
  }
  emit(event: string, arg: unknown) {
    for (const cb of this.listeners.get(event) ?? []) cb(arg);
  }
  connect = vi.fn(async () => {
    this.connects++;
    this.emit('ready', { device_id: `web-${this.connects}` });
    return true;
  });
  disconnect = vi.fn();
  getCurrentState = vi.fn(async () => this.state);
  activateElement = vi.fn(async () => undefined);
  seek = vi.fn(async () => undefined);
  resume = vi.fn(async () => undefined);
  pause = vi.fn(async () => undefined);
  togglePlay = vi.fn(async () => undefined);
  getVolume = vi.fn(async () => 0.8);
  setVolume = vi.fn(async (_volume: number) => undefined);
}

const device = (id: string, type = 'Smartphone') =>
  ({ id, name: id, type, is_active: false, is_restricted: false }) as Device;

describe('back from the background', () => {
  beforeAll(async () => {
    window.Spotify = { Player: FakePlayer } as unknown as typeof Spotify;
    await initPlayer();
  });

  beforeEach(() => {
    clearLog();
    useAuth.setState({
      tokens: {
        accessToken: 't',
        refreshToken: 'r',
        expiresAt: Date.now() + 3_600_000,
        scope: '',
      },
    });
    useQueueStore.setState({ playlistId: 'pl', userId: 'me' });
    vi.spyOn(endpoints, 'libraryContains').mockResolvedValue([true]);
    vi.spyOn(endpoints, 'getPlaylistItems').mockResolvedValue([]);
    vi.spyOn(archive, 'syncArchive').mockResolvedValue();
    queryClient.setQueryData<QueueData>(queueKey, {
      episodes: [],
      otherCount: 0,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    usePlayer.setState({ nowPlaying: null });
  });

  it('reconnects the dropped player and shows where playback went', async () => {
    const lostId = usePlayer.getState().localDeviceId;
    // iOS froze the page while it played here; then the phone took over.
    usePlayer.setState({
      nowPlaying: {
        uri: 'spotify:episode:a',
        isLocal: true,
        paused: false,
        deviceId: lostId,
      } as NowPlaying,
    });
    vi.spyOn(endpoints, 'getDevices').mockResolvedValue([device('phone')]);
    vi.spyOn(endpoints, 'getPlaybackState').mockResolvedValue({
      device: device('phone'),
      is_playing: true,
      progress_ms: 1000,
      context: null,
      item: {
        type: 'episode',
        id: 'a',
        uri: 'spotify:episode:a',
        name: 'A',
        duration_ms: 60_000,
        images: [],
        show: { id: 's', name: 'Show', images: [], media_type: 'audio' },
      },
    } as unknown as PlaybackState);

    await resumeSync({ hiddenMs: 60_000, reason: 'visible' });

    expect(FakePlayer.last.disconnect).toHaveBeenCalled();
    expect(snapshotLog().map((entry) => entry.e)).toEqual(
      expect.arrayContaining([
        'resume sync',
        'registered',
        'reconnect',
        'reconnected',
        'resume sync done',
      ]),
    );
    expect(usePlayer.getState().localDeviceId).not.toBe(lostId);
    expect(usePlayer.getState().nowPlaying).toMatchObject({
      deviceId: 'phone',
      isLocal: false,
    });
  });

  it('leaves a player that is still connected alone', async () => {
    const id = usePlayer.getState().localDeviceId as string;
    vi.spyOn(endpoints, 'getDevices').mockResolvedValue([
      device(id, 'Computer'),
    ]);
    vi.spyOn(endpoints, 'getPlaybackState').mockResolvedValue(undefined);
    FakePlayer.last.disconnect.mockClear();
    await resumeSync({ hiddenMs: 60_000 });
    expect(FakePlayer.last.disconnect).not.toHaveBeenCalled();
    expect(usePlayer.getState().localDeviceId).toBe(id);
  });

  it('logs commands played in this browser', async () => {
    const id = usePlayer.getState().localDeviceId;
    usePlayer.setState({
      nowPlaying: {
        uri: 'spotify:episode:a',
        isLocal: true,
        paused: true,
        deviceId: id,
        durationMs: 3_600_000,
        positionMs: 0,
        updatedAt: Date.now(),
      } as NowPlaying,
    });
    await seekTo(30_000);
    expect(FakePlayer.last.seek).toHaveBeenCalledWith(30_000);
    expect(snapshotLog()).toContainEqual(
      expect.objectContaining({
        e: 'seek',
        d: expect.objectContaining({ target: 'local', to: 30 }),
      }),
    );
  });

  it('picks up what other devices archived', async () => {
    vi.spyOn(endpoints, 'getDevices').mockResolvedValue([]);
    vi.spyOn(endpoints, 'getPlaybackState').mockResolvedValue(undefined);
    const sync = vi.spyOn(archive, 'syncArchive').mockResolvedValue();
    await resumeSync({ hiddenMs: 1000 });
    expect(sync).toHaveBeenCalled();
  });

  it('moves playback to this browser even after it lost its id', async () => {
    const lostId = usePlayer.getState().localDeviceId as string;
    vi.spyOn(endpoints, 'getDevices').mockResolvedValue([device('phone')]);
    const transfer = vi
      .spyOn(endpoints, 'transferPlayback')
      .mockResolvedValue();
    await transferTo(lostId);
    const newId = usePlayer.getState().localDeviceId;
    expect(newId).not.toBe(lostId);
    expect(transfer).toHaveBeenCalledWith(newId, false);
  });

  describe('play and pause here', () => {
    const local = (paused: boolean) =>
      usePlayer.setState({
        nowPlaying: {
          uri: 'spotify:episode:a',
          isLocal: true,
          paused,
          deviceId: usePlayer.getState().localDeviceId,
          durationMs: 3_600_000,
          positionMs: 0,
          updatedAt: Date.now(),
        } as NowPlaying,
      });

    it('resumes and pauses explicitly, never toggles', async () => {
      local(true);
      await togglePlay();
      expect(FakePlayer.last.resume).toHaveBeenCalledTimes(1);
      local(false);
      await togglePlay();
      expect(FakePlayer.last.pause).toHaveBeenCalledTimes(1);
      expect(FakePlayer.last.togglePlay).not.toHaveBeenCalled();
    });

    it('pauses again when the player was still loading', async () => {
      resetQueueSync();
      FakePlayer.last.pause.mockClear();
      FakePlayer.last.state = { paused: false, loading: true };
      local(false);
      await togglePlay();
      // The SDK ignored it: it plays once loaded.
      FakePlayer.last.state = { paused: false, loading: false };
      await vi.waitFor(() =>
        expect(FakePlayer.last.pause.mock.calls.length).toBeGreaterThan(2),
      );
      // Play means play from here on.
      await seekTo(1000);
      const calls = FakePlayer.last.pause.mock.calls.length;
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(FakePlayer.last.pause.mock.calls.length).toBeLessThanOrEqual(
        calls + 1,
      );
      FakePlayer.last.state = null;
    });

    it('ignores a repeated play while a stale state says paused', async () => {
      FakePlayer.last.pause.mockClear();
      local(true);
      await resume();
      // An old SDK event lands between two lock screen presses.
      local(true);
      await resume();
      expect(FakePlayer.last.pause).not.toHaveBeenCalled();
      await resume();
      await pause();
      expect(FakePlayer.last.pause).toHaveBeenCalledTimes(1);
    });
  });

  describe.each([
    ['this browser', true],
    ['another device', false],
  ])('an archive sync with an episode paused on %s', (_, isLocal) => {
    let play: ReturnType<typeof vi.spyOn>;
    const localId = () => usePlayer.getState().localDeviceId as string;
    const deviceId = () => (isLocal ? localId() : 'phone');
    const archived: PendingArchive = {
      id: 'arch',
      uri: 'spotify:episode:arch',
      name: 'Arch',
      durationMs: 600_000,
      archivedAt: 0,
      attempts: 0,
      sharedAt: null,
    };
    const sdkState = (id: string, paused: boolean) => ({
      paused,
      loading: false,
      position: 0,
      duration: 600_000,
      context: { uri: null },
      track_window: {
        current_track: {
          uri: `spotify:episode:${id}`,
          id,
          type: 'episode',
          name: id,
          album: { name: 'Show', uri: 'spotify:show:s', images: [] },
          artists: [],
          duration_ms: 600_000,
          media_type: 'audio',
        },
      },
    });

    beforeEach(() => {
      resetQueueSync();
      play = vi.spyOn(endpoints, 'startPlayback').mockResolvedValue();
      vi.spyOn(endpoints, 'getPlaybackState').mockReturnValue(
        new Promise(() => undefined),
      );
      FakePlayer.last.resume.mockClear();
      usePlayer.setState({
        nowPlaying: {
          uri: 'spotify:episode:a',
          contextUri: 'spotify:playlist:other',
          positionMs: 90_000,
          durationMs: 600_000,
          isLocal,
          paused: true,
          deviceId: deviceId(),
          deviceName: 'Device',
        } as NowPlaying,
      });
    });
    afterEach(() => resetQueueSync());

    it('keeps it on screen, paused, and loads nothing', async () => {
      const deps = archiveSyncDeps();
      deps.setSyncing(archived);
      deps.setSyncing(null);
      FakePlayer.last.emit('player_state_changed', sdkState('arch', true));
      expect(play).not.toHaveBeenCalled();
      expect(usePlayer.getState().nowPlaying).toMatchObject({
        uri: 'spotify:episode:a',
        isLocal,
        paused: true,
      });
    });

    it('starts it again where it was, on its device', async () => {
      const deps = archiveSyncDeps();
      deps.setSyncing(archived);
      deps.setSyncing(null);
      await togglePlay();
      expect(FakePlayer.last.resume).not.toHaveBeenCalled();
      expect(play).toHaveBeenCalledWith({
        deviceId: deviceId(),
        contextUri: 'spotify:playlist:other',
        offsetUri: 'spotify:episode:a',
        positionMs: 90_000,
      });
    });

    it('waits for this browser when it is connecting again', async () => {
      if (!isLocal) return;
      const deps = archiveSyncDeps();
      deps.setSyncing(archived);
      deps.setSyncing(null);
      const id = localId();
      usePlayer.setState({ sdkStatus: 'loading', localDeviceId: undefined });
      const started = togglePlay();
      await Promise.resolve();
      expect(play).not.toHaveBeenCalled();
      usePlayer.setState({ sdkStatus: 'ready', localDeviceId: id });
      await started;
      expect(play).toHaveBeenCalledWith(
        expect.objectContaining({ deviceId: id, positionMs: 90_000 }),
      );
    });

    it('gives way to play and has the volume back at once', async () => {
      const deps = archiveSyncDeps();
      deps.setSyncing(archived);
      await deps.getVolume();
      await deps.setVolume(0);
      const started = togglePlay();
      expect(FakePlayer.last.setVolume).toHaveBeenLastCalledWith(0.8);
      await started;
      // A late step of the sync can't mute it again.
      await deps.setVolume(0);
      deps.setSyncing(null);
      expect(deps.aborted()).toBe(true);
      expect(play).toHaveBeenCalled();
      FakePlayer.last.emit('player_state_changed', sdkState('arch', false));
      FakePlayer.last.emit('player_state_changed', sdkState('a', false));
      expect(FakePlayer.last.setVolume).toHaveBeenLastCalledWith(0.8);
      expect(usePlayer.getState().nowPlaying?.uri).toBe('spotify:episode:a');
    });
  });

  it('shows nothing after a sync when nothing was loaded', () => {
    resetQueueSync();
    usePlayer.setState({ nowPlaying: null });
    const deps = archiveSyncDeps();
    deps.setSyncing({ uri: 'spotify:episode:arch' } as PendingArchive);
    deps.setSyncing(null);
    setNowPlaying({
      uri: 'spotify:episode:arch',
      isLocal: true,
      paused: true,
    } as NowPlaying);
    expect(usePlayer.getState().nowPlaying).toBeNull();
    resetQueueSync();
  });

  it('does not show the silently completed episode after a reload', () => {
    resetQueueSync();
    usePlayer.setState({ nowPlaying: null });
    archiveSyncDeps().setSyncing({
      uri: 'spotify:episode:arch',
    } as PendingArchive);
    // Reloaded: the state is gone and this browser has a new device id.
    resetQueueSync();
    const leftover = {
      uri: 'spotify:episode:arch',
      isLocal: false,
      paused: true,
    } as NowPlaying;
    setNowPlaying(leftover);
    expect(usePlayer.getState().nowPlaying).toBeNull();
    // Played on purpose somewhere: it counts.
    setNowPlaying({ ...leftover, paused: false });
    expect(usePlayer.getState().nowPlaying?.uri).toBe('spotify:episode:arch');
  });

  it('goes to the real end of audio longer than declared', async () => {
    resetQueueSync();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const sdk = (patch: object) => ({
      paused: false,
      loading: false,
      position: 57_000,
      duration: 106_000,
      track_window: { current_track: { uri: 'spotify:episode:arch' } },
      ...patch,
    });
    FakePlayer.last.seek.mockClear();
    FakePlayer.last.state = sdk({ loading: true, duration: 58_000 });
    const done = archiveSyncDeps().playToEnd('spotify:episode:arch');
    // Slow to load: longer than the last seconds themselves.
    await vi.advanceTimersByTimeAsync(13_000);
    FakePlayer.last.state = sdk({});
    await vi.advanceTimersByTimeAsync(300);
    expect(FakePlayer.last.seek).toHaveBeenCalledWith(103_000);
    FakePlayer.last.state = sdk({ position: 103_000 });
    await vi.advanceTimersByTimeAsync(600);
    FakePlayer.last.state = sdk({ position: 105_500 });
    await vi.advanceTimersByTimeAsync(300);
    FakePlayer.last.state = sdk({ paused: true, position: 0 });
    await vi.advanceTimersByTimeAsync(300);
    expect(await done).toBe(true);
    FakePlayer.last.state = null;
    vi.useRealTimers();
  });

  it.each([
    ['paused', { paused: true }],
    ['lost', null],
  ])('does not take audio %s before the end for a play', async (_, stop) => {
    resetQueueSync();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const state = {
      paused: false,
      loading: false,
      position: 57_000,
      duration: 60_000,
      track_window: { current_track: { uri: 'spotify:episode:arch' } },
    };
    FakePlayer.last.state = state;
    const done = archiveSyncDeps().playToEnd('spotify:episode:arch');
    await vi.advanceTimersByTimeAsync(600);
    FakePlayer.last.state = stop && { ...state, ...stop };
    await vi.advanceTimersByTimeAsync(300);
    expect(await done).toBe(false);
    FakePlayer.last.state = null;
    vi.useRealTimers();
  });

  describe('when an archive sync may start', () => {
    const state = (patch: object) =>
      vi.spyOn(endpoints, 'getPlaybackState').mockResolvedValue({
        device: device('phone'),
        is_playing: false,
        timestamp: Date.now(),
        item: { type: 'episode' },
        ...patch,
      } as unknown as PlaybackState);

    beforeEach(() => resetQueueSync());
    afterEach(() => resetQueueSync());

    it('leaves alone what was just paused on another device', async () => {
      state({});
      expect(await archiveSyncDeps().isIdle()).toBe(false);
      expect(await archiveSyncDeps({ manual: true }).isIdle()).toBe(true);
      state({ timestamp: Date.now() - 3_600_000 });
      expect(await archiveSyncDeps().isIdle()).toBe(true);
    });

    it('waits after a command Spotify may not report yet', async () => {
      state({ item: null });
      expect(await archiveSyncDeps().isIdle()).toBe(true);
      vi.spyOn(endpoints, 'transferPlayback').mockResolvedValue();
      await transferTo('phone');
      expect(await archiveSyncDeps().isIdle()).toBe(false);
    });

    it('needs a tap once the browser refused to play', async () => {
      state({ item: null });
      const deps = archiveSyncDeps();
      deps.setSyncing({ uri: 'spotify:episode:arch' } as PendingArchive);
      FakePlayer.last.emit('autoplay_failed', undefined);
      deps.setSyncing(null);
      expect(deps.blocked()).toBe(true);
      expect(await deps.isIdle()).toBe(false);
      document.body.click();
      expect(await deps.isIdle()).toBe(true);
    });
  });

  describe('one Spoticast at a time on the archive', () => {
    const arch = {
      id: 'arch',
      uri: 'spotify:episode:arch',
      name: 'arch',
      durationMs: 60_000,
      archivedAt: 0,
      attempts: 0,
      sharedAt: 0,
    };
    let start: ReturnType<typeof vi.spyOn>;
    let release: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      resetQueueSync();
      useToasts.setState({ toasts: [] });
      useArchiveStore.setState({ pending: { arch } });
      usePlayer.setState({ archiveIssue: null });
      vi.spyOn(Math, 'random').mockReturnValue(0);
      vi.spyOn(endpoints, 'getPlaybackState').mockResolvedValue(
        null as unknown as PlaybackState,
      );
      start = vi.spyOn(endpoints, 'startPlayback').mockResolvedValue();
      release = vi.spyOn(lock, 'releaseArchiveLock').mockResolvedValue();
    });
    afterEach(() => {
      useArchiveStore.setState({ pending: {} });
      usePlayer.setState({ archiveIssue: null });
      resetQueueSync();
    });

    it('waits for the other device, and says so only when asked', async () => {
      vi.spyOn(lock, 'holdArchiveLock').mockResolvedValue('elsewhere');
      await runArchiveSync();
      expect(usePlayer.getState().archiveIssue).toBe('elsewhere');
      expect(useToasts.getState().toasts).toHaveLength(0);
      await runArchiveSync({ manual: true });
      expect(useToasts.getState().toasts).toHaveLength(1);
      expect(start).not.toHaveBeenCalled();
      expect(archive.syncArchive).toHaveBeenCalledTimes(2);
    });

    it('says so also while the other device plays an episode', async () => {
      vi.spyOn(endpoints, 'getPlaybackState').mockResolvedValue({
        device: device('phone'),
        is_playing: true,
      } as unknown as PlaybackState);
      vi.spyOn(lock, 'isArchiveLockedElsewhere').mockResolvedValue(true);
      await runArchiveSync({ manual: true });
      expect(usePlayer.getState().archiveIssue).toBe('elsewhere');
      expect(useToasts.getState().toasts).toHaveLength(1);
    });

    it('waits for another tab of this browser', async () => {
      vi.spyOn(lock, 'withTabLock').mockResolvedValue(false);
      const hold = vi.spyOn(lock, 'holdArchiveLock');
      await runArchiveSync({ manual: true });
      expect(usePlayer.getState().archiveIssue).toBe('elsewhere');
      expect(hold).not.toHaveBeenCalled();
    });

    it('frees the lock when the user takes the player', async () => {
      vi.spyOn(endpoints, 'transferPlayback').mockResolvedValue();
      vi.spyOn(lock, 'holdArchiveLock').mockImplementation(async () => {
        await transferTo('phone');
        return 'acquired';
      });
      await runArchiveSync();
      expect(start).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledTimes(1);
    });

    it('frees the lock when the archive is done', async () => {
      vi.spyOn(lock, 'holdArchiveLock').mockImplementation(async () => {
        useArchiveStore.setState({ pending: {} });
        return 'acquired';
      });
      await runArchiveSync();
      expect(release).toHaveBeenCalledTimes(1);
    });
  });

  it('keeps Up Next when episodes fail to play here', async () => {
    resetQueueSync();
    const remove = vi
      .spyOn(endpoints, 'removePlaylistItems')
      .mockResolvedValue({ snapshot_id: 's' });
    const np = (id: string) =>
      ({
        uri: `spotify:episode:${id}`,
        type: 'episode',
        contextUri: 'spotify:playlist:pl',
        durationMs: 600_000,
        positionMs: 0,
        updatedAt: Date.now(),
        paused: false,
        isLocal: true,
        deviceId: usePlayer.getState().localDeviceId,
      }) as NowPlaying;
    queryClient.setQueryData<QueueData>(queueKey, {
      episodes: ['a', 'b', 'c'].map(
        (id) => ({ id, uri: `spotify:episode:${id}` }) as Episode,
      ),
      otherCount: 0,
    });
    usePlayer.setState({ nowPlaying: np('a') });
    for (const id of ['b', 'c']) {
      FakePlayer.last.emit('playback_error', { message: 'Playback error' });
      setNowPlaying(np(id), 'sdk');
    }
    await Promise.resolve();
    expect(usePlayer.getState().nowPlaying).toMatchObject({
      uri: 'spotify:episode:a',
      paused: true,
    });
    expect(remove).not.toHaveBeenCalled();

    // The SDK plays on and ignores pause: only a new connection stops it.
    FakePlayer.last.state = { paused: false, loading: false };
    FakePlayer.last.disconnect.mockClear();
    await vi.waitFor(
      () => expect(FakePlayer.last.disconnect).toHaveBeenCalled(),
      { timeout: 4500 },
    );
    FakePlayer.last.state = null;
    resetQueueSync();
  });

  it('waits for Spotify to report an episode started on another device', async () => {
    resetQueueSync();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const state = (id: string) =>
      ({
        device: device('phone'),
        is_playing: true,
        progress_ms: 0,
        context: { type: 'playlist', uri: 'spotify:playlist:pl' },
        item: {
          type: 'episode',
          id,
          uri: `spotify:episode:${id}`,
          images: [],
          show: { id: 's', name: 'Show', images: [] },
        },
      }) as unknown as PlaybackState;
    usePlayer.setState({
      nowPlaying: {
        uri: 'spotify:episode:old',
        contextUri: null,
        isLocal: false,
        paused: false,
        deviceId: 'phone',
      } as NowPlaying,
    });
    const episode = { id: 'a', uri: 'spotify:episode:a' } as Episode;
    queryClient.setQueryData<QueueData>(queueKey, {
      episodes: [episode],
      otherCount: 0,
    });
    vi.spyOn(endpoints, 'getEpisode').mockResolvedValue(episode);
    vi.spyOn(endpoints, 'startPlayback').mockResolvedValue();
    const read = vi
      .spyOn(endpoints, 'getPlaybackState')
      .mockResolvedValue(state('old'));
    await playEpisode(episode);
    await vi.advanceTimersByTimeAsync(1600);
    expect(read).toHaveBeenCalled();
    read.mockResolvedValue(state('a'));
    await vi.advanceTimersByTimeAsync(1100);
    expect(usePlayer.getState().nowPlaying?.uri).toBe('spotify:episode:a');
    vi.useRealTimers();
    resetQueueSync();
  });

  it('sends a pause again to a device that ignored it', async () => {
    resetQueueSync();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const state = (is_playing: boolean) =>
      ({
        device: device('phone'),
        is_playing,
        progress_ms: 0,
        context: null,
        item: {
          type: 'episode',
          id: 'a',
          uri: 'spotify:episode:a',
          images: [],
          show: { id: 's', name: 'Show', images: [] },
        },
      }) as unknown as PlaybackState;
    usePlayer.setState({
      nowPlaying: {
        uri: 'spotify:episode:a',
        contextUri: null,
        isLocal: false,
        paused: false,
        deviceId: 'phone',
      } as NowPlaying,
    });
    const send = vi.spyOn(endpoints, 'pausePlayback').mockResolvedValue();
    const read = vi
      .spyOn(endpoints, 'getPlaybackState')
      .mockResolvedValue(state(true));
    await pause();
    await vi.advanceTimersByTimeAsync(1600);
    expect(send).toHaveBeenCalledTimes(2);
    expect(usePlayer.getState().nowPlaying?.paused).toBe(true);
    read.mockResolvedValue(state(false));
    await vi.advanceTimersByTimeAsync(1600);
    expect(send).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
    resetQueueSync();
  });

  it('keeps showing the episode until Spotify reports the new device', async () => {
    resetQueueSync();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { localDeviceId } = usePlayer.getState();
    usePlayer.setState({
      nowPlaying: {
        uri: 'spotify:episode:a',
        isLocal: true,
        paused: false,
        deviceId: localDeviceId,
      } as NowPlaying,
    });
    vi.spyOn(endpoints, 'getDevices').mockResolvedValue([device('phone')]);
    vi.spyOn(endpoints, 'transferPlayback').mockResolvedValue();
    const read = vi
      .spyOn(endpoints, 'getPlaybackState')
      .mockResolvedValue(undefined);
    await transferTo('phone');
    await vi.advanceTimersByTimeAsync(1600);
    expect(read).toHaveBeenCalled();
    expect(usePlayer.getState().nowPlaying?.uri).toBe('spotify:episode:a');
    read.mockResolvedValue({
      device: device('phone'),
      is_playing: true,
      progress_ms: 1000,
      context: null,
      item: {
        type: 'episode',
        id: 'a',
        uri: 'spotify:episode:a',
        images: [],
        show: { id: 's', name: 'Show', images: [] },
      },
    } as unknown as PlaybackState);
    await vi.advanceTimersByTimeAsync(1100);
    expect(usePlayer.getState().nowPlaying).toMatchObject({
      deviceId: 'phone',
      isLocal: false,
      paused: false,
    });
    vi.useRealTimers();
    resetQueueSync();
  });

  describe('starting before this browser is connected', () => {
    let readyId: string | undefined;
    let play: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      readyId = usePlayer.getState().localDeviceId;
      useSettings.setState({ preferredDevice: { kind: 'local' } });
      vi.spyOn(endpoints, 'libraryContains').mockResolvedValue([true]);
      vi.spyOn(endpoints, 'getPlaybackState').mockReturnValue(
        new Promise(() => undefined),
      );
      vi.spyOn(endpoints, 'getEpisode').mockRejectedValue(new Error('offline'));
      vi.spyOn(endpoints, 'getDevices').mockResolvedValue([
        device('other', 'Computer'),
      ]);
      play = vi.spyOn(endpoints, 'startPlayback').mockResolvedValue();
      queryClient.setQueryData<QueueData>(queueKey, {
        episodes: [{ id: 'a', uri: 'spotify:episode:a' } as Episode],
        otherCount: 0,
      });
      usePlayer.setState({ sdkStatus: 'loading', localDeviceId: undefined });
    });

    afterEach(() => {
      usePlayer.setState({ sdkStatus: 'ready', localDeviceId: readyId });
      vi.useRealTimers();
    });

    const episode = { id: 'a', uri: 'spotify:episode:a' } as Episode;

    it('waits for it instead of starting on another device', async () => {
      const started = playEpisode(episode);
      await vi.advanceTimersByTimeAsync(1000);
      usePlayer.setState({ sdkStatus: 'ready', localDeviceId: 'web-late' });
      await started;
      expect(play).toHaveBeenCalledWith(
        expect.objectContaining({ deviceId: 'web-late' }),
      );
      expect(snapshotLog()).toContainEqual(
        expect.objectContaining({
          e: 'target device',
          d: expect.objectContaining({ why: 'local' }),
        }),
      );
    });

    it('asks where to play when it never connects', async () => {
      const started = playEpisode(episode);
      await vi.advanceTimersByTimeAsync(10_000);
      await vi.waitFor(() =>
        expect(usePlayer.getState().devicePrompt).toBe(true),
      );
      expect(play).not.toHaveBeenCalled();
      answerDevicePrompt({ kind: 'device', id: 'other' });
      await started;
      expect(play).toHaveBeenCalledWith(
        expect.objectContaining({ deviceId: 'other' }),
      );
      expect(snapshotLog()).toContainEqual(
        expect.objectContaining({
          e: 'ask device',
          d: expect.objectContaining({ why: 'browser unavailable' }),
        }),
      );
    });

    it('opens the Spotify app when the user asks for it', async () => {
      const started = playEpisode(episode);
      await vi.advanceTimersByTimeAsync(10_000);
      await vi.waitFor(() =>
        expect(usePlayer.getState().devicePrompt).toBe(true),
      );
      answerDevicePrompt({ kind: 'spotify' });
      await started;
      expect(play).not.toHaveBeenCalled();
    });

    it('asks at once when this browser cannot play', async () => {
      usePlayer.setState({ sdkStatus: 'error' });
      const started = playEpisode(episode);
      await vi.waitFor(() =>
        expect(usePlayer.getState().devicePrompt).toBe(true),
      );
      answerDevicePrompt(null);
      await started;
      expect(play).not.toHaveBeenCalled();
    });
  });
});
