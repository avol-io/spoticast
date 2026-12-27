import { useEffect } from 'react';
import { onForeground } from '../../lib/pwa/foreground';
import { useSettings } from '../../lib/storage/settings';
import { syncArchive } from '../archive/archive-playlist';
import { SILENT_COMPLETION } from '../archive/archive-sync';
import { useArchiveStore } from '../archive/archive-store';
import { ensureQueuePlaylist, pruneFinishedFromQueue } from '../queue/queue';
import {
  USER_COMMAND_MS,
  initPlayer,
  next,
  pause,
  resume,
  resumeSync,
  runArchiveSync,
  savePlaybackPosition,
  seekTo,
  skip,
  startPolling,
  watchQueue,
} from './player-controller';
import DevicePromptSheet from './device-prompt-sheet';
import { usePlayer } from './player-store';

/** Lock screen / notification controls for playback in this browser. */
function useMediaSession() {
  const np = usePlayer((s) => s.nowPlaying);
  const { skipBackSeconds, skipForwardSeconds } = useSettings();
  const local = !!np?.isLocal;

  useEffect(() => {
    if (!('mediaSession' in navigator)) return;
    const session = navigator.mediaSession;
    if (!np || !local) {
      session.metadata = null;
      session.playbackState = 'none';
      return;
    }
    session.metadata = new MediaMetadata({
      title: np.name,
      artist: np.showName,
      album: 'Spoticast',
      artwork: np.image
        ? [{ src: np.image, sizes: '300x300', type: 'image/jpeg' }]
        : [],
    });
    session.playbackState = np.paused ? 'paused' : 'playing';
    try {
      session.setPositionState({
        duration: np.durationMs / 1000,
        position: Math.min(np.durationMs, np.positionMs) / 1000,
        playbackRate: 1,
      });
    } catch {
      // Unsupported or inconsistent values: the position just won't show.
    }
  }, [np, local]);

  useEffect(() => {
    if (!('mediaSession' in navigator) || !local) return;
    const session = navigator.mediaSession;
    const handlers: [MediaSessionAction, MediaSessionActionHandler][] = [
      // iOS may repeat them: play and pause, never a toggle.
      ['play', () => void resume()],
      ['pause', () => void pause()],
      ['seekbackward', (d) => void skip(-(d.seekOffset ?? skipBackSeconds))],
      ['seekforward', (d) => void skip(d.seekOffset ?? skipForwardSeconds)],
      [
        'seekto',
        (d) => d.seekTime !== undefined && void seekTo(d.seekTime * 1000),
      ],
      ['nexttrack', () => void next()],
    ];
    for (const [action, handler] of handlers) {
      try {
        session.setActionHandler(action, handler);
      } catch {
        // Action not supported by this browser.
      }
    }
    return () => {
      for (const [action] of handlers) {
        try {
          session.setActionHandler(action, null);
        } catch {
          // ignore
        }
      }
    };
  }, [local, skipBackSeconds, skipForwardSeconds]);
}

/**
 * Completes archived episodes on Spotify whenever the player is idle: when
 * something gets archived, playback pauses, the player connects, and every
 * 30 seconds as a fallback. Off for now (see `SILENT_COMPLETION`).
 */
function useArchiveSync() {
  const pendingCount = useArchiveStore(
    (s) => Object.values(s.pending).filter((p) => !p.uncounted).length,
  );
  const sdkReady = usePlayer((s) => s.sdkStatus === 'ready');
  const paused = usePlayer((s) => s.nowPlaying?.paused ?? true);

  useEffect(() => {
    if (!SILENT_COMPLETION || !pendingCount || !sdkReady || !paused) return;
    // Give a just-paused player a moment, in case the user resumes: a sync
    // this soon after a command would only find the player busy.
    const soon = setTimeout(() => void runArchiveSync(), USER_COMMAND_MS + 500);
    const fallback = setInterval(() => void runArchiveSync(), 30_000);
    return () => {
      clearTimeout(soon);
      clearInterval(fallback);
    };
  }, [pendingCount, sdkReady, paused]);
}

/**
 * Starts the player, device polling, the Up Next playlist and its sync with
 * the device; renders the device prompt.
 */
export function PlayerRuntime() {
  useEffect(() => {
    void initPlayer();
    const stopPolling = startPolling();
    const stopWatching = watchQueue();
    const stopResume = onForeground((event) => void resumeSync(event));
    // The app may be closed or killed while hidden: remember where it was.
    const onHidden = () => document.hidden && savePlaybackPosition();
    document.addEventListener('visibilitychange', onHidden);
    window.addEventListener('pagehide', savePlaybackPosition);
    // Archived elsewhere first: pruning Up Next then drops those too.
    syncArchive()
      .catch(() => undefined)
      .then(() => ensureQueuePlaylist())
      .then(() => pruneFinishedFromQueue())
      .catch(() => undefined);
    return () => {
      stopPolling();
      stopWatching();
      stopResume();
      document.removeEventListener('visibilitychange', onHidden);
      window.removeEventListener('pagehide', savePlaybackPosition);
    };
  }, []);
  useMediaSession();
  useArchiveSync();
  return <DevicePromptSheet />;
}

export default PlayerRuntime;
