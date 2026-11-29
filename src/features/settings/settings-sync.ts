import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import i18n from '../../i18n';
import { diag } from '../../lib/diagnostics/log';
import { queryClient } from '../../lib/query/query-client';
import { getAccessToken, useAuth } from '../../lib/spotify/auth';
import { SpotifyApiError } from '../../lib/spotify/client';
import {
  createPlaylist,
  getMe,
  getMyPlaylists,
  getPlaylist,
  getPlaylistItems,
  getSavedShows,
  getShowEpisodes,
  libraryContains,
  replacePlaylistItems,
  saveToLibrary,
  updatePlaylistDetails,
} from '../../lib/spotify/endpoints';
import type { Paging, SimplifiedEpisode } from '../../lib/spotify/types';
import { useLibraryPrefs } from '../../lib/storage/library-prefs';
import { useSettings } from '../../lib/storage/settings';
import { libraryKeys } from '../library/queries';
import {
  decodeSettings,
  describeSettings,
  hasSettingsMarker,
  SETTINGS_DESCRIPTION_PREFIX,
  type SettingsPayload,
  type SyncedPrefs,
} from './settings-codec';

/**
 * Theme, language, skip times, charts country and the library layout and
 * order are shared through the private playlist "Spoticast · Settings". The
 * newest edit wins; device-specific settings (preferred device, Connect
 * name, debug mode) stay local.
 */
interface SettingsSyncState {
  playlistId: string | null;
  /** Last local or applied edit of the shared settings (ms). */
  updatedAt: number;
  /** The edit last written to the playlist (ms). */
  writtenAt: number;
}

export const useSettingsSync = create<SettingsSyncState>()(
  persist(
    (): SettingsSyncState => ({ playlistId: null, updatedAt: 0, writtenAt: 0 }),
    { name: 'spoticast.settings-sync', version: 1 },
  ),
);

/** Show id → episode standing for it in the playlist. */
const placeholders = new Map<string, string>();
/** Item URIs the playlist has, as last read or written. */
let lastItems: string[] | null = null;
let ensuring: Promise<string> | null = null;

async function findOrCreate(): Promise<string> {
  const me = await getMe();
  const existing = (await getMyPlaylists()).find(
    (p) => p.owner.id === me.id && hasSettingsMarker(p.description),
  );
  if (existing) return existing.id;
  lastItems = [];
  return (
    await createPlaylist(
      i18n.t('settings.playlistName'),
      SETTINGS_DESCRIPTION_PREFIX,
    )
  ).id;
}

/** Finds or creates the settings playlist (once per session). */
export function ensureSettingsPlaylist(): Promise<string> {
  ensuring ??= (async () => {
    const { playlistId } = useSettingsSync.getState();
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
    const id = await findOrCreate();
    useSettingsSync.setState({ playlistId: id });
    return id;
  })().catch((error) => {
    ensuring = null;
    throw error;
  });
  return ensuring;
}

function currentPrefs(): SyncedPrefs {
  const s = useSettings.getState();
  const l = useLibraryPrefs.getState();
  return {
    theme: s.theme,
    language: s.language,
    skipBackSeconds: s.skipBackSeconds,
    skipForwardSeconds: s.skipForwardSeconds,
    chartsMarket: s.chartsMarket,
    view: l.view,
    sort: l.sort,
  };
}

/** Everything shared, to tell a real edit from other store updates. */
const snapshot = () => {
  const { manualOrder, episodeSort } = useLibraryPrefs.getState();
  return JSON.stringify([currentPrefs(), manualOrder, episodeSort]);
};

/** An episode of the show, to stand for it in the playlist. */
async function placeholderFor(showId: string): Promise<string | undefined> {
  const known = placeholders.get(showId);
  if (known) return known;
  try {
    const page = await queryClient.fetchQuery<Paging<SimplifiedEpisode>>({
      queryKey: libraryKeys.latestEpisodes(showId),
      queryFn: ({ signal }) => getShowEpisodes(showId, 0, signal),
      staleTime: 10 * 60_000,
    });
    const uri = page.items.find(Boolean)?.uri;
    if (uri) placeholders.set(showId, uri);
    return uri;
  } catch {
    return undefined;
  }
}

async function writeNow(): Promise<void> {
  const { updatedAt } = useSettingsSync.getState();
  const id = await ensureSettingsPlaylist();
  const saved = await queryClient.fetchQuery({
    queryKey: libraryKeys.savedShows,
    queryFn: ({ signal }) => getSavedShows(signal),
    staleTime: 5 * 60_000,
  });
  const { manualOrder, episodeSort } = useLibraryPrefs.getState();
  const followed = new Set(saved.map((s) => s.show.id));
  const placedIds = manualOrder.filter((showId) => followed.has(showId));
  const placedSet = new Set(placedIds);
  const restIds = saved
    .map((s) => s.show.id)
    .filter((showId) => !placedSet.has(showId));
  const entries: { showId: string; uri: string; placed: boolean }[] = [];
  for (const [showIds, placed] of [
    [placedIds, true],
    [restIds, false],
  ] as const) {
    for (const showId of showIds) {
      const uri = await placeholderFor(showId);
      // A show without episodes can't be placed: it goes last on read.
      if (uri) entries.push({ showId, uri, placed });
    }
  }
  const uris = entries.map((e) => e.uri);
  const payload: SettingsPayload = {
    updatedAt,
    prefs: currentPrefs(),
    items: entries.length,
    placed: entries.filter((e) => e.placed).length,
    oldest: entries.map((e) => episodeSort[e.showId] === 'oldest'),
  };
  if (!lastItems || lastItems.join() !== uris.join()) {
    await replacePlaylistItems(id, uris);
    lastItems = uris;
  }
  await updatePlaylistDetails(id, { description: describeSettings(payload) });
  useSettingsSync.setState({ writtenAt: updatedAt });
  diag('settings', 'written', { items: uris.length });
}

let applying = false;
let lastSnapshot = snapshot();

function applyRemote(payload: SettingsPayload, shows: (string | null)[]): void {
  const { prefs } = payload;
  // Items changed elsewhere: the placed count and bitmap no longer line up.
  const aligned = shows.length === payload.items;
  const present = (ids: (string | null)[]) =>
    ids.filter((id, i): id is string => !!id && ids.indexOf(id) === i);
  const manualOrder = present(aligned ? shows.slice(0, payload.placed) : shows);
  const episodeSort =
    aligned && payload.oldest
      ? Object.fromEntries(
          shows.flatMap((id, i) =>
            id && payload.oldest?.[i] ? [[id, 'oldest' as const]] : [],
          ),
        )
      : useLibraryPrefs.getState().episodeSort;
  applying = true;
  try {
    useSettings.setState({
      theme: prefs.theme,
      language: prefs.language,
      skipBackSeconds: prefs.skipBackSeconds,
      skipForwardSeconds: prefs.skipForwardSeconds,
      chartsMarket: prefs.chartsMarket,
    });
    useLibraryPrefs.setState({
      view: prefs.view,
      sort: prefs.sort,
      manualOrder,
      episodeSort,
    });
  } finally {
    applying = false;
    lastSnapshot = snapshot();
  }
  useSettingsSync.setState({
    updatedAt: payload.updatedAt,
    writtenAt: payload.updatedAt,
  });
  diag('settings', 'applied', { items: shows.length, aligned });
}

// Writes and reads must not interleave: run them one at a time.
let chain: Promise<unknown> = Promise.resolve();

function serial<T>(operation: () => Promise<T>): Promise<T> {
  const run = chain.then(operation, operation);
  chain = run.catch(() => undefined);
  return run;
}

/** Writes the local edits not written yet. */
export const flushSettings = () =>
  serial(async () => {
    const { updatedAt, writtenAt } = useSettingsSync.getState();
    if (updatedAt > writtenAt) await writeNow();
  });

async function readPlaylist() {
  const id = await ensureSettingsPlaylist();
  try {
    return await Promise.all([getPlaylist(id), getPlaylistItems(id)]);
  } catch (error) {
    if (!(error instanceof SpotifyApiError && error.status === 404))
      throw error;
    // Gone for good: look it up again (or create it) once.
    ensuring = null;
    useSettingsSync.setState({ playlistId: null, writtenAt: 0 });
    const next = await ensureSettingsPlaylist();
    return Promise.all([getPlaylist(next), getPlaylistItems(next)]);
  }
}

/**
 * Reads the playlist: applies a newer edit made elsewhere, else writes the
 * local one (or the first copy, when the playlist has none).
 */
export function syncSettings(): Promise<void> {
  return serial(async () => {
    const [playlist, items] = await readPlaylist();
    const uris: string[] = [];
    const shows = items.map((entry) => {
      const item = entry.item;
      if (item?.type !== 'episode' || !item.show) return null;
      uris.push(item.uri);
      placeholders.set(item.show.id, item.uri);
      return item.show.id;
    });
    // Unavailable episodes or tracks added elsewhere: rewrite the items.
    lastItems = uris.length === items.length ? uris : null;
    const decoded = decodeSettings(playlist.description);
    const local = useSettingsSync.getState();
    diag('settings', 'read', { kind: decoded.kind, items: items.length });
    if (
      decoded.kind === 'valid' &&
      decoded.payload.updatedAt > local.updatedAt
    ) {
      applyRemote(decoded.payload, shows);
      return;
    }
    if (decoded.kind === 'valid' && local.updatedAt <= local.writtenAt) return;
    if (!local.updatedAt) useSettingsSync.setState({ updatedAt: Date.now() });
    await writeNow();
  });
}

let flushTimer: ReturnType<typeof setTimeout> | undefined;

function onLocalChange() {
  if (applying) return;
  const next = snapshot();
  if (next === lastSnapshot) return;
  lastSnapshot = next;
  useSettingsSync.setState({ updatedAt: Date.now() });
  if (!useAuth.getState().tokens) return;
  // Batch quick changes (e.g. dragging shows around).
  clearTimeout(flushTimer);
  flushTimer = setTimeout(
    () =>
      void getAccessToken()
        .then(flushSettings)
        .catch(() => undefined),
    2000,
  );
}

useSettings.subscribe(onLocalChange);
useLibraryPrefs.subscribe(onLocalChange);

useAuth.subscribe((state, prev) => {
  if (prev.tokens && !state.tokens) {
    clearTimeout(flushTimer);
    ensuring = null;
    lastItems = null;
    placeholders.clear();
    // Another account must read its own copy first.
    useSettingsSync.setState({ playlistId: null, writtenAt: 0 });
  }
});

/** Test hook: forget the session state. */
export function resetSettingsSync() {
  ensuring = null;
  lastItems = null;
  placeholders.clear();
  chain = Promise.resolve();
  lastSnapshot = snapshot();
}
