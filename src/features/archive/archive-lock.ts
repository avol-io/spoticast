import { diag } from '../../lib/diagnostics/log';
import {
  getPlaylist,
  updatePlaylistDetails,
} from '../../lib/spotify/endpoints';
import { ARCHIVE_DESCRIPTION, ensureArchivePlaylist } from './archive-playlist';
import { useArchiveStore } from './archive-store';

/**
 * Only one Spoticast at a time completes the shared archive. Between devices
 * the lock is in the description of the archive playlist: who works on it and
 * until when. Spotify has no conditional writes, so a rare overlap is still
 * possible; it only completes an episode twice.
 */

/** Without a renewal the lock is free again after this long. */
export const LOCK_MS = 5 * 60_000;
/** Renewed when less than this is left: an episode takes about a minute. */
const RENEW_MS = 3 * 60_000;
/** How far the clocks of two devices may be apart. */
const CLOCK_SKEW_MS = 60_000;
/** Time for a competing write to land before checking who won. */
const SETTLE_MS = 3000;
const REREAD_MS = 1000;
const READS = 3;

export interface ArchiveLock {
  id: string;
  until: number;
}

export const describeLock = ({ id, until }: ArchiveLock) =>
  `${ARCHIVE_DESCRIPTION} · lock:${id}.${until.toString(36)}`;

/** The lock in force; null when free, expired or from a wrong clock. */
export function decodeLock(
  description: string | null | undefined,
  now = Date.now(),
): ArchiveLock | null {
  const match = /lock:([a-z0-9]+)\.([a-z0-9]+)/.exec(description ?? '');
  if (!match) return null;
  const until = parseInt(match[2], 36);
  if (until <= now || until > now + LOCK_MS + CLOCK_SKEW_MS) return null;
  return { id: match[1], until };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const readLock = async (playlistId: string) =>
  decodeLock((await getPlaylist(playlistId)).description);

/** One per browser, kept: after a reload it knows its own lock. */
function ownId(): string {
  const { lockId } = useArchiveStore.getState();
  if (lockId) return lockId;
  const id = crypto.randomUUID().slice(0, 8);
  useArchiveStore.setState({ lockId: id });
  return id;
}

/** The playlist whose lock this tab wrote and didn't release yet. */
let heldOn: string | null = null;

const writeLock = (playlistId: string, id: string) =>
  updatePlaylistDetails(playlistId, {
    description: describeLock({ id, until: Date.now() + LOCK_MS }),
  });

/** Whether another device is working on the archive. */
export async function isArchiveLockedElsewhere(): Promise<boolean> {
  const lock = await readLock(await ensureArchivePlaylist());
  return !!lock && lock.id !== ownId();
}

/**
 * Takes the lock, or checks (and renews) the one already held. To be called
 * before each episode.
 */
export async function holdArchiveLock(): Promise<
  'acquired' | 'held' | 'elsewhere'
> {
  const id = ownId();
  const playlistId = await ensureArchivePlaylist();
  const elsewhere = (lock: ArchiveLock) => {
    diag('archive', 'lock elsewhere', {
      by: lock.id,
      s: Math.round((lock.until - Date.now()) / 1000),
    });
    heldOn = null;
    return 'elsewhere' as const;
  };

  const current = await readLock(playlistId);
  if (current && current.id !== id) return elsewhere(current);
  if (current && heldOn === playlistId) {
    if (current.until - Date.now() < RENEW_MS) {
      await writeLock(playlistId, id);
      diag('archive', 'lock renewed');
    }
    return 'held';
  }

  heldOn = playlistId;
  await writeLock(playlistId, id);
  // Someone else may have found it free too: the last write wins.
  for (let read = 0; read < READS; read++) {
    await sleep(read ? REREAD_MS : SETTLE_MS);
    const lock = await readLock(playlistId);
    if (lock?.id === id) break;
    if (lock) return elsewhere(lock);
    // Not visible yet: after a few reads go on, rather than never archiving.
  }
  diag('archive', 'lock acquired', { id });
  return 'acquired';
}

/** Frees the lock, if this tab still has it. Never fails: it expires. */
export async function releaseArchiveLock(): Promise<void> {
  const playlistId = heldOn;
  if (!playlistId) return;
  heldOn = null;
  try {
    if ((await readLock(playlistId))?.id !== ownId()) return;
    await updatePlaylistDetails(playlistId, {
      description: ARCHIVE_DESCRIPTION,
    });
    diag('archive', 'lock released');
  } catch {
    diag('archive', 'lock not released');
  }
}

/** Another tab checking whether there is work to do is done by then. */
const TAB_WAIT_MS = 2000;

/**
 * Runs `run` in one tab of this browser at a time (tabs share the lock id).
 * False when another tab is at work.
 */
export async function withTabLock(run: () => Promise<void>): Promise<boolean> {
  if (!navigator.locks) {
    await run();
    return true;
  }
  const waiting = new AbortController();
  const timer = setTimeout(() => waiting.abort(), TAB_WAIT_MS);
  let granted = false;
  try {
    await navigator.locks.request(
      'spoticast.archive',
      { signal: waiting.signal },
      () => {
        granted = true;
        clearTimeout(timer);
        return run();
      },
    );
  } catch (error) {
    if (granted || !waiting.signal.aborted) throw error;
  } finally {
    clearTimeout(timer);
  }
  return granted;
}
