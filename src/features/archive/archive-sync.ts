import { canAttempt, type PendingArchive } from './archive-store';

/** How many ms before the end playback starts when forcing completion. */
export const TAIL_MS = 3000;

/** What Spotify says about an episode. */
export interface EpisodeCheck {
  done: boolean;
  showId?: string;
}

/** Everything the sync touches, injected so the state machine is testable. */
export interface ArchiveSyncDeps {
  pending: () => PendingArchive[];
  /** True when nothing plays anywhere and the in-browser player is ready. */
  isIdle: () => Promise<boolean>;
  /** Whether Spotify counts it as completed already. */
  check: (id: string) => Promise<EpisodeCheck>;
  /** Spotify is known not to count this show from a browser. */
  isUncountedShow: (showId: string) => boolean;
  getVolume: () => Promise<number>;
  setVolume: (volume: number) => Promise<void>;
  /** Plays `uri` from `positionMs` on this browser. */
  playSilently: (uri: string, positionMs: number) => Promise<void>;
  /** Follows `uri` to the end of the audio; false when it didn't get there. */
  playToEnd: (uri: string) => Promise<boolean>;
  pause: () => Promise<void>;
  /** Asks Spotify, after giving it time, whether it counts now. */
  verify: (id: string) => Promise<boolean>;
  /** The failure is about this episode, not the connection or the device. */
  isEpisodeError: (error: unknown) => boolean;
  /** The browser refused to start audio without a tap. */
  blocked: () => boolean;
  markSynced: (id: string) => void;
  markAttempt: (
    id: string,
    result: { ended: boolean; showId?: string },
  ) => void;
  markUncounted: (id: string) => void;
  /** True once the user started doing something with the player. */
  aborted: () => boolean;
  /** The episode being completed, or null when done with it. */
  setSyncing: (episode: PendingArchive | null) => void;
}

export type SyncResult =
  | 'idle'
  | 'busy'
  | 'synced'
  | 'retry'
  /** Of a show Spotify doesn't count: left as it is. */
  | 'skipped'
  | 'aborted'
  /** The browser wants a tap before playing audio. */
  | 'blocked'
  /** Offline or no device: nothing wrong with the episode. */
  | 'unavailable';

/**
 * Forces Spotify to mark one archived episode as completed: with the volume
 * at 0 it plays the last seconds on this browser and checks the resume
 * point. Runs only while playback is stopped. What was loaded before stays
 * on screen and is loaded again when the user plays it (see `parked` in
 * player-controller): loading it here would start it audibly.
 */
export async function syncNextArchived(
  deps: ArchiveSyncDeps,
): Promise<SyncResult> {
  const next = deps.pending().find((p) => canAttempt(p));
  if (!next) return 'idle';
  if (!(await deps.isIdle())) return 'busy';
  const { done, showId } = await deps
    .check(next.id)
    .catch((): EpisodeCheck => ({ done: false }));
  if (done) {
    deps.markSynced(next.id);
    return 'synced';
  }
  if (showId && deps.isUncountedShow(showId)) {
    deps.markUncounted(next.id);
    return 'skipped';
  }
  // The checks took a moment: the user may have pressed play meanwhile.
  if (deps.aborted()) return 'aborted';

  let failure: unknown;
  let ended = false;
  deps.setSyncing(next);
  try {
    const volume = await deps.getVolume();
    try {
      await deps.setVolume(0);
      await deps.playSilently(next.uri, Math.max(0, next.durationMs - TAIL_MS));
      ended = await deps.playToEnd(next.uri);
      if (!deps.aborted()) await deps.pause();
    } finally {
      // Taken over by the user: the controller raises the volume again once
      // their episode replaces this one.
      if (!deps.aborted()) await deps.setVolume(volume);
    }
  } catch (error) {
    failure = error;
  } finally {
    deps.setSyncing(null);
  }
  if (deps.aborted()) return 'aborted';
  if (deps.blocked()) return 'blocked';
  if (failure && !deps.isEpisodeError(failure)) return 'unavailable';

  try {
    if (await deps.verify(next.id)) {
      deps.markSynced(next.id);
      return 'synced';
    }
  } catch {
    return 'unavailable';
  }
  deps.markAttempt(next.id, { ended, showId });
  return 'retry';
}
