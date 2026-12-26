import { onlineManager, useQuery } from '@tanstack/react-query';
import i18n from '../../i18n';
import { diag, shortId } from '../../lib/diagnostics/log';
import { queryClient } from '../../lib/query/query-client';
import { SpotifyApiError } from '../../lib/spotify/client';
import {
  addPlaylistItems,
  createPlaylist,
  getMe,
  getMyPlaylists,
  getPlaylistItems,
  libraryContains,
  removePlaylistItems,
  reorderPlaylistItem,
  saveToLibrary,
} from '../../lib/spotify/endpoints';
import {
  readResumePoints,
  withKnownResumePoints,
} from '../../lib/spotify/resume-points';
import type { Episode } from '../../lib/spotify/types';
import { toast } from '../../lib/storage/toasts';
import { isArchivedIn, useArchiveStore } from '../archive/archive-store';
import { usePlayer } from '../player/player-store';
import { applyMove, moveRequest, playNextPosition } from './queue-logic';
import { QUEUE_PLAYLIST_NAME, useQueueStore } from './queue-store';

export interface QueueData {
  episodes: Episode[];
  /** Songs added to the playlist from other apps: kept, but not shown. */
  otherCount: number;
}

export const queueKey = ['queue'] as const;

let ensuring: Promise<string> | null = null;

/** Finds or creates the user's private "Spoticast" playlist (once per session). */
export function ensureQueuePlaylist(): Promise<string> {
  ensuring ??= (async () => {
    const { playlistId, setPlaylist } = useQueueStore.getState();
    if (playlistId) {
      const uri = `spotify:playlist:${playlistId}`;
      try {
        // A "deleted" playlist is only unfollowed: follow it again.
        const [followed] = await libraryContains([uri]);
        if (!followed) await saveToLibrary([uri]);
        diag('queue', 'playlist ready', { followedAgain: !followed });
        return playlistId;
      } catch (error) {
        if (!(error instanceof SpotifyApiError && error.status === 404))
          throw error;
        diag('queue', 'playlist gone');
      }
    }
    const me = await getMe();
    const existing = (await getMyPlaylists()).find(
      (p) => p.name === QUEUE_PLAYLIST_NAME && p.owner.id === me.id,
    );
    const playlist =
      existing ??
      (await createPlaylist(
        QUEUE_PLAYLIST_NAME,
        'Up Next · managed by Spoticast',
      ));
    setPlaylist(playlist.id, me.id);
    diag('queue', existing ? 'playlist found' : 'playlist created');
    return playlist.id;
  })().catch((error) => {
    ensuring = null;
    throw error;
  });
  return ensuring;
}

/** Test hook: forget the memoized playlist lookup. */
export function resetQueuePlaylistCache() {
  ensuring = null;
  lastWriteAt = 0;
}

export async function loadQueue(signal?: AbortSignal): Promise<QueueData> {
  const id = await ensureQueuePlaylist();
  const items = await getPlaylistItems(id, signal);
  const episodes = items
    .map((entry) => entry.item)
    .filter((item): item is Episode => item?.type === 'episode');
  return {
    episodes: withKnownResumePoints(episodes),
    otherCount: items.length - episodes.length,
  };
}

/** How long a read of Up Next counts as current. */
const QUEUE_STALE_MS = 30_000;
/** How long a change waits for that read before using the copy it has. */
const QUEUE_WAIT_MS = 3_000;

export function useQueue() {
  return useQuery({
    queryKey: queueKey,
    queryFn: ({ signal }) => loadQueue(signal),
    staleTime: QUEUE_STALE_MS,
  });
}

export function useIsInQueue(uri: string): boolean {
  const { data } = useQueue();
  return !!data?.episodes.some((ep) => ep.uri === uri);
}

/**
 * Up Next as it is now. The app opens with the copy saved last time, and
 * Spotify refuses moves (or moves the wrong episode) based on old positions:
 * wait for a fresh read, unless Spotify is slow or can't be reached.
 */
async function currentQueue(): Promise<QueueData> {
  const cached = () => queryClient.getQueryData<QueueData>(queueKey);
  const saved = cached();
  // Offline the read would wait for the network instead of failing.
  if (saved && !onlineManager.isOnline()) return saved;
  const read = queryClient.fetchQuery({
    queryKey: queueKey,
    queryFn: ({ signal }) => loadQueue(signal),
    staleTime: QUEUE_STALE_MS,
  });
  if (!saved) return read;
  const late = new Promise<null>((resolve) =>
    setTimeout(() => resolve(null), QUEUE_WAIT_MS),
  );
  return (
    (await Promise.race([read.catch(() => null), late])) ?? cached() ?? saved
  );
}

/** Already listened to, but queued on purpose: see `kept` in the store. */
function keepListened(episodes: Episode[]) {
  const archive = useArchiveStore.getState();
  const uris = episodes
    .filter((ep) => isArchivedIn(ep, archive))
    .map((ep) => ep.uri);
  if (uris.length) useQueueStore.getState().keep(uris);
}

function setQueue(update: (episodes: Episode[]) => Episode[]) {
  queryClient.setQueryData<QueueData>(queueKey, (data) =>
    data ? { ...data, episodes: update(data.episodes) } : data,
  );
}

// Positions depend on the previous operation: run queue writes one at a time.
let chain: Promise<unknown> = Promise.resolve();

function serial<T>(operation: () => Promise<T>): Promise<T> {
  const run = chain.then(operation, operation);
  chain = run.catch(() => undefined);
  return run;
}

/**
 * Spotify needs a moment to apply a write: a start right after one is
 * ignored at times, or plays the episode that was there before.
 */
const WRITE_SETTLE_MS = 1000;
let lastWriteAt = 0;

/** Resolves once the queue writes issued so far reached Spotify. */
export function queueSettled(): Promise<void> {
  return chain.then(() => undefined);
}

/** Like `queueSettled`, and devices can start the new order. */
export async function queuePlayable(): Promise<void> {
  await queueSettled();
  const wait = lastWriteAt + WRITE_SETTLE_MS - Date.now();
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
}

/** Applies an optimistic change, rolls it back and resyncs on failure. */
async function mutate(
  op: string,
  optimistic: (episodes: Episode[]) => Episode[],
  write: (playlistId: string) => Promise<unknown>,
) {
  const playlistId = await ensureQueuePlaylist();
  // A read already on its way would undo the change on screen.
  await queryClient.cancelQueries({ queryKey: queueKey });
  const previous = queryClient.getQueryData<QueueData>(queueKey);
  setQueue(optimistic);
  try {
    await write(playlistId);
    lastWriteAt = Date.now();
    diag('queue', op, {
      count: queryClient.getQueryData<QueueData>(queueKey)?.episodes.length,
    });
  } catch (error) {
    diag('queue', `${op} failed, rolled back`, {
      status: error instanceof SpotifyApiError ? error.status : undefined,
      message: error instanceof Error ? error.message : String(error),
    });
    queryClient.setQueryData(queueKey, previous);
    void queryClient.invalidateQueries({ queryKey: queueKey });
    toast(i18n.t('errors.generic'), { tone: 'error' });
    throw error;
  }
}

/** Moves (or inserts) an episode to `target`, keeping a single copy. */
async function placeAt(episode: Episode, target: number) {
  keepListened([episode]);
  const { episodes } = await currentQueue();
  const index = episodes.findIndex((ep) => ep.uri === episode.uri);
  if (index === target) return;
  if (index === -1) {
    await mutate(
      `add ${shortId(episode.uri)} at ${target}`,
      (list) => [...list.slice(0, target), episode, ...list.slice(target)],
      (id) => addPlaylistItems(id, [episode.uri], target),
    );
    return;
  }
  const to = Math.min(target, episodes.length - 1);
  const { rangeStart, insertBefore } = moveRequest(index, to);
  await mutate(
    `move ${shortId(episode.uri)} ${index}→${to}`,
    (list) => applyMove(list, index, to),
    (id) => reorderPlaylistItem(id, rangeStart, insertBefore),
  );
}

export function addToQueue(
  episode: Episode,
  where: 'next' | 'last',
  nowPlayingUri?: string,
) {
  return serial(async () => {
    const { episodes } = await currentQueue();
    if (where === 'next') {
      await placeAt(
        episode,
        playNextPosition(
          episodes.map((ep) => ep.uri),
          nowPlayingUri,
        ),
      );
    } else {
      const inQueue = episodes.some((ep) => ep.uri === episode.uri);
      await placeAt(episode, inQueue ? episodes.length - 1 : episodes.length);
    }
    toast(i18n.t(where === 'next' ? 'episode.addedNext' : 'episode.addedLast'));
  });
}

/** Puts the episode at the head of Up Next (before playing it). */
export function moveToHead(episode: Episode) {
  return serial(() => placeAt(episode, 0));
}

export type QueuePlace = 'head' | 'next' | 'last';

/**
 * Inserts `episodes` in order, moving the ones already queued: at the head,
 * after the playing head ("Play next") or at the end. Two writes at most.
 */
export function insertIntoQueue(
  episodes: Episode[],
  where: QueuePlace,
  nowPlayingUri?: string,
) {
  return serial(async () => {
    const batch = [...new Map(episodes.map((ep) => [ep.uri, ep])).values()];
    if (batch.length === 0) return;
    keepListened(batch);
    const uris = new Set(batch.map((ep) => ep.uri));
    const { episodes: queued } = await currentQueue();
    const duplicates = queued
      .filter((ep) => uris.has(ep.uri))
      .map((ep) => ep.uri);
    const rest = queued.filter((ep) => !uris.has(ep.uri));
    const position =
      where === 'head'
        ? 0
        : where === 'next'
          ? playNextPosition(
              rest.map((ep) => ep.uri),
              nowPlayingUri,
            )
          : rest.length;
    await mutate(
      `insert ${batch.length} ${where} at ${position}`,
      (list) => {
        const others = list.filter((ep) => !uris.has(ep.uri));
        return [
          ...others.slice(0, position),
          ...batch,
          ...others.slice(position),
        ];
      },
      async (id) => {
        if (duplicates.length) await removePlaylistItems(id, duplicates);
        await addPlaylistItems(id, [...uris], position);
      },
    );
  });
}

/** Puts `episodes` at the head of Up Next, in order, without duplicates. */
export const prependToQueue = (episodes: Episode[]) =>
  insertIntoQueue(episodes, 'head');

export function removeFromQueue(uri: string, { silent = false } = {}) {
  return serial(async () => {
    const { episodes } = await currentQueue();
    if (!episodes.some((ep) => ep.uri === uri)) return;
    await mutate(
      `remove ${shortId(uri)}`,
      (list) => list.filter((ep) => ep.uri !== uri),
      (id) => removePlaylistItems(id, [uri]),
    );
    useQueueStore.getState().release([uri]);
    if (!silent) toast(i18n.t('episode.removedFromQueue'));
  });
}

/** Removes several episodes in one write (missing ones are ignored). */
export function removeManyFromQueue(uris: string[], { silent = false } = {}) {
  return serial(async () => {
    const { episodes } = await currentQueue();
    const drop = new Set(uris);
    const present = episodes.filter((ep) => drop.has(ep.uri));
    if (present.length === 0) return;
    await mutate(
      `remove ${present.length}`,
      (list) => list.filter((ep) => !drop.has(ep.uri)),
      (id) =>
        removePlaylistItems(
          id,
          present.map((ep) => ep.uri),
        ),
    );
    useQueueStore.getState().release(uris);
    if (!silent) toast(i18n.t('queue.removedMany', { count: present.length }));
  });
}

/**
 * Empties Up Next, the playing episode included; nothing gets archived and
 * songs added from other apps stay.
 */
export async function clearQueue() {
  const { episodes } = await currentQueue();
  await removeManyFromQueue(
    episodes.map((ep) => ep.uri),
    { silent: true },
  );
  toast(i18n.t('queue.cleared'));
}

export function moveInQueue(from: number, to: number) {
  return serial(async () => {
    if (from === to) return;
    const { rangeStart, insertBefore } = moveRequest(from, to);
    await mutate(
      `move ${from}→${to}`,
      (list) => applyMove(list, from, to),
      (id) => reorderPlaylistItem(id, rangeStart, insertBefore),
    );
  });
}

/** Startup cleanup: drop completed or archived episodes. */
export async function pruneFinishedFromQueue() {
  // Playlist items don't say what was listened to: ask for each episode.
  await readResumePoints((await currentQueue()).episodes);
  setQueue(withKnownResumePoints);
  const { episodes } = await currentQueue();
  const archive = useArchiveStore.getState();
  const { kept } = useQueueStore.getState();
  const playing = usePlayer.getState().nowPlaying?.uri;
  const finished = episodes
    .filter(
      (ep) =>
        isArchivedIn(ep, archive) &&
        // Being listened to again: finished episodes go back to 0.
        !(ep.resume_point?.resume_position_ms && !archive.pending[ep.id]) &&
        ep.uri !== playing &&
        !kept.includes(ep.uri),
    )
    .map((ep) => ep.uri);
  if (finished.length === 0) return;
  await serial(() =>
    mutate(
      `prune ${finished.length} finished`,
      (list) => list.filter((ep) => !finished.includes(ep.uri)),
      (id) => removePlaylistItems(id, finished),
    ),
  );
}

export function playlistUri(): string | null {
  const id = useQueueStore.getState().playlistId;
  return id ? `spotify:playlist:${id}` : null;
}
