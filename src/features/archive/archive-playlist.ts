import i18n from '../../i18n';
import { diag } from '../../lib/diagnostics/log';
import { getAccessToken, useAuth } from '../../lib/spotify/auth';
import { SpotifyApiError } from '../../lib/spotify/client';
import {
  addPlaylistItems,
  createPlaylist,
  getEpisode,
  getMe,
  getMyPlaylists,
  getPlaylistItems,
  getPlaylistSnapshot,
  getShowEpisodes,
  libraryContains,
  removePlaylistItems,
  saveToLibrary,
} from '../../lib/spotify/endpoints';
import type { Episode, PlaylistItem } from '../../lib/spotify/types';
import { queryClient } from '../../lib/query/query-client';
import { libraryKeys } from '../library/queries';
import {
  useArchiveStore,
  type ArchiveCursor,
  type RemoteArchive,
} from './archive-store';

/**
 * The archive is shared through a private playlist: every device sees what
 * was archived anywhere (and could complete it, see `archive-sync.ts`).
 * Found by this marker in its description, whatever its name.
 */
export const ARCHIVE_DESCRIPTION = 'Spoticast archive · sca1';
const MARKER = 'sca1';
/** How long a fresh write may take to show up in reads of the playlist. */
const SETTLE_MS = 60_000;

let ensuring: Promise<string> | null = null;

/** Finds or creates the archive playlist (once per session). */
export function ensureArchivePlaylist(): Promise<string> {
  ensuring ??= (async () => {
    const { playlistId, setPlaylistId } = useArchiveStore.getState();
    if (playlistId) {
      const uri = `spotify:playlist:${playlistId}`;
      try {
        // A "deleted" playlist is only unfollowed: follow it again.
        const [followed] = await libraryContains([uri]);
        if (!followed) await saveToLibrary([uri]);
        return playlistId;
      } catch (error) {
        if (!(error instanceof SpotifyApiError && error.status === 404))
          throw error;
      }
    }
    const me = await getMe();
    const existing = (await getMyPlaylists()).find(
      (p) => p.owner.id === me.id && p.description?.includes(MARKER),
    );
    const id =
      existing?.id ??
      (
        await createPlaylist(
          i18n.t('archive.playlistName'),
          ARCHIVE_DESCRIPTION,
        )
      ).id;
    setPlaylistId(id);
    return id;
  })().catch((error) => {
    ensuring = null;
    throw error;
  });
  return ensuring;
}

/** Test hook: forget the memoized playlist lookup. */
export function resetArchivePlaylistCache() {
  ensuring = null;
}

// Writes and reads must not interleave: run them one at a time.
let chain: Promise<unknown> = Promise.resolve();

function serial<T>(operation: () => Promise<T>): Promise<T> {
  const run = chain.then(operation, operation);
  chain = run.catch(() => undefined);
  return run;
}

/** Writes what this device archived or took out of the archive. */
async function flushNow(): Promise<void> {
  const { pending, removed, markShared, clearRemoved } =
    useArchiveStore.getState();
  const removals = Object.entries(removed);
  const additions = Object.values(pending).filter((p) => p.sharedAt === null);
  if (!removals.length && !additions.length) return;
  const id = await ensureArchivePlaylist();
  // Removals first: an episode archived again gets written back after.
  if (removals.length) {
    await removePlaylistItems(
      id,
      removals.map(([, uri]) => uri),
    );
    clearRemoved(removals.map(([episodeId]) => episodeId));
  }
  if (additions.length) {
    await addPlaylistItems(
      id,
      additions.map((p) => p.uri),
    );
    // Logged out meanwhile: another account must not inherit these.
    if (useArchiveStore.getState().playlistId === id)
      markShared(Object.fromEntries(additions.map((p) => [p.id, p.uri])));
  }
}

export const flushArchive = () => serial(flushNow);

const toRemote = (episode: Episode, addedAt: string | null): RemoteArchive => ({
  id: episode.id,
  uri: episode.uri,
  name: episode.name,
  durationMs: episode.duration_ms,
  archivedAt: addedAt ? Date.parse(addedAt) : Date.now(),
  done: !!episode.resume_point?.fully_played,
});

const toRemotes = (items: PlaylistItem[]) =>
  items.flatMap(({ item, added_at }) =>
    item?.type === 'episode' ? [toRemote(item as Episode, added_at)] : [],
  );

/**
 * What was added since the last read; null when that isn't enough and the
 * whole playlist must be read. New episodes go to the end: when the last one
 * known is still in its place, nothing before it was taken out.
 */
async function readNewItems(
  id: string,
  cursor: ArchiveCursor | null,
): Promise<PlaylistItem[] | null> {
  if (!cursor?.lastUri) return null;
  const [last, ...added] = await getPlaylistItems(
    id,
    undefined,
    cursor.count - 1,
  );
  if (last?.item?.uri !== cursor.lastUri) return null;
  // Written here since then and not there: taken out elsewhere meanwhile, or
  // too recent to show up.
  const listed = new Set(added.map(({ item }) => item?.id));
  const missing = Object.values(useArchiveStore.getState().pending).some(
    (p) => (p.sharedAt ?? 0) >= cursor.at && !listed.has(p.id),
  );
  return missing ? null : added;
}

/**
 * Reads the playlist into the store: only what is new, or all of it with
 * `full`. Returns the items when it read them all.
 */
async function readNow({ full = false } = {}): Promise<PlaylistItem[] | null> {
  const store = useArchiveStore;
  const id = await ensureArchivePlaylist();
  const at = Date.now();
  // Before the items: a change in between is then picked up next time.
  const snapshot = await getPlaylistSnapshot(id);
  const { cursor } = store.getState();
  if (!full && cursor?.snapshot === snapshot) return null;
  const added = full ? null : await readNewItems(id, cursor);
  const items = added ?? (await getPlaylistItems(id));
  diag('archive', 'shared archive read', {
    items: items.length,
    partial: !!added,
  });
  // Logged out meanwhile: another account must not inherit these.
  if (store.getState().playlistId !== id) return null;
  store
    .getState()
    .applyRemote(toRemotes(items), at - SETTLE_MS, { partial: !!added });
  const listed = new Set(items.map(({ item }) => item?.id));
  const unsettled =
    !added &&
    Object.values(store.getState().pending).some(
      (p) => p.sharedAt !== null && !listed.has(p.id),
    );
  store.setState({
    // Something may still show up, or be gone: read it all again.
    cursor: unsettled
      ? null
      : {
          snapshot,
          count: (added && cursor ? cursor.count : 0) + items.length,
          lastUri:
            items.length || !added
              ? (items.at(-1)?.item?.uri ?? '')
              : (cursor?.lastUri ?? ''),
          at,
        },
  });
  return added ? null : items;
}

/**
 * Writes the local changes, then reads from the playlist what other devices
 * archived or restored since the last time.
 */
export function syncArchive(): Promise<void> {
  return serial(async () => {
    await flushNow();
    await readNow();
    // Episodes Spotify already completed leave the playlist now.
    await flushNow();
  });
}

/** The archived episodes in full, given what the playlist holds. */
async function withMissing(items: PlaylistItem[]): Promise<Episode[]> {
  const episodes = new Map<string, Episode>();
  for (const { item } of items)
    if (item?.type === 'episode') episodes.set(item.id, item as Episode);
  // Archived here and not written to the playlist yet.
  const missing = Object.keys(useArchiveStore.getState().pending)
    .filter((id) => !episodes.has(id))
    .slice(0, 20);
  for (const episode of await Promise.all(
    missing.map((id) => getEpisode(id).catch(() => null)),
  ))
    if (episode) episodes.set(episode.id, episode);
  return [...episodes.values()];
}

/** The archived episodes in full, for the list in the settings. */
export const loadArchiveEpisodes = async () =>
  withMissing(await getPlaylistItems(await ensureArchivePlaylist()));

export const archiveEpisodesKey = ['archive-episodes'];

/** Up to this many episodes of a show are read one by one. */
const FEW_EPISODES = 3;

/**
 * Whether Spotify counts the episodes as played, by id; without those it
 * couldn't read. Playlist items don't say it: the list of the show does, 50
 * episodes per request.
 */
async function readPlayed(episodes: Episode[]): Promise<Map<string, boolean>> {
  const played = new Map<string, boolean>();
  const shows = new Map<string, Set<string>>();
  for (const { id, show } of episodes)
    shows.set(show.id, (shows.get(show.id) ?? new Set()).add(id));
  await Promise.all(
    [...shows].map(async ([showId, left]) => {
      // Never more pages than reading them one by one would take.
      const pages = left.size > FEW_EPISODES ? left.size : 0;
      try {
        for (let page = 0, offset = 0; page < pages && left.size; page++) {
          const { items, next } = await getShowEpisodes(showId, offset);
          for (const ep of items)
            if (ep?.resume_point && left.delete(ep.id))
              played.set(ep.id, ep.resume_point.fully_played);
          if (!next) break;
          offset += items.length;
        }
      } catch {
        // One by one, then.
      }
      await Promise.all(
        [...left].map(async (id) => {
          const episode = await getEpisode(id).catch(() => null);
          if (episode?.resume_point)
            played.set(id, episode.resume_point.fully_played);
        }),
      );
    }),
  );
  return played;
}

/**
 * "Check again": reads the whole archive, whatever is known already, and
 * takes out what Spotify counts as played (listened to, or marked in its
 * app): that is archived without us.
 */
export async function recheckArchive(): Promise<{
  completed: number;
  failed: number;
}> {
  const items = await serial(async () => {
    await flushNow();
    return readNow({ full: true });
  });
  const episodes = await withMissing(items ?? []);
  queryClient.setQueryData(archiveEpisodesKey, episodes);
  const inArchive = () => useArchiveStore.getState().pending;
  const asked = episodes.filter((ep) => inArchive()[ep.id]);
  const played = await readPlayed(asked);
  const completed = asked.filter(
    (ep) => played.get(ep.id) && inArchive()[ep.id],
  );
  if (completed.length) {
    // The lists must know they are played before they leave the archive.
    await queryClient
      .invalidateQueries({ queryKey: libraryKeys.episodes() })
      .catch(() => undefined);
    for (const { id } of completed) useArchiveStore.getState().markSynced(id);
    // It is tried again with the next change or sync.
    await flushArchive().catch(() => undefined);
  }
  const result = {
    completed: completed.length,
    failed: asked.length - played.size,
  };
  diag('archive', 'checked again', { asked: asked.length, ...result });
  return result;
}

let flushTimer: ReturnType<typeof setTimeout> | undefined;

// Archive, restore and completion all change the store: write them shortly
// after (batching bulk actions). Offline, the next foreground sync retries.
useArchiveStore.subscribe((state, prev) => {
  if (state.pending === prev.pending && state.removed === prev.removed) return;
  if (!useAuth.getState().tokens) return;
  clearTimeout(flushTimer);
  flushTimer = setTimeout(
    () =>
      void getAccessToken()
        .then(flushArchive)
        .catch(() => undefined),
    500,
  );
});

useAuth.subscribe((state, prev) => {
  if (prev.tokens && !state.tokens) {
    clearTimeout(flushTimer);
    ensuring = null;
  }
});
