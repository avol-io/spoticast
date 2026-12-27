import { canAttempt, type PendingArchive } from './archive-store';

/**
 * Silent completion is off for now: the archive lives in Spoticast only.
 * Spotify records nothing of some podcasts played from a browser (not even
 * from its own web player), and iPhones ignore the volume, so the "silent"
 * seconds are heard there. The code below works for the other podcasts: to
 * turn it on again, set this to true and leave iPhone and iPad out.
 */
export const SILENT_COMPLETION = false as boolean;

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
  /**
   * Makes sure no other Spoticast works on the archive. `acquired`: only
   * now, so what is pending was read again and time has passed.
   */
  hold: () => Promise<'acquired' | 'held' | 'elsewhere'>;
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
  /** Another device is completing the archive. */
  | 'elsewhere'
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
  const pick = () => deps.pending().find((p) => canAttempt(p));
  if (!pick()) return 'idle';
  if (!(await deps.isIdle())) return 'busy';
  let lock;
  try {
    lock = await deps.hold();
  } catch {
    return 'unavailable';
  }
  if (lock === 'elsewhere') return 'elsewhere';
  if (lock === 'acquired' && !(await deps.isIdle())) return 'busy';
  const next = pick();
  if (!next) return 'idle';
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
      if (deps.aborted()) return 'aborted';
      await deps.playSilently(next.uri, Math.max(0, next.durationMs - TAIL_MS));
      ended = await deps.playToEnd(next.uri);
      if (!deps.aborted()) await deps.pause();
    } finally {
      // Taken over by the user: the controller has raised it already.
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
