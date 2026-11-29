import i18n from '../../i18n';
import {
  emptyCriteria,
  isEmptyCriteria,
  type FilterCriteria,
} from '../../lib/filters/engine';
import {
  newSmartListId,
  savedPodcastFilter,
  useFilters,
  type SmartList,
} from '../../lib/storage/filters';
import { useLibraryPrefs } from '../../lib/storage/library-prefs';
import { toast } from '../../lib/storage/toasts';
import { dropSmartPlaylist, syncSmartPlaylist } from './smart-lists';

/**
 * A podcast's filter lives on this device until the user saves it: then it
 * becomes a single-show smart list with a Spotify playlist, synced across
 * devices and shown only in its podcast.
 */
export function usePodcastFilter(showId: string) {
  const saved = useFilters((s) => savedPodcastFilter(s.smartLists, showId));
  const local = useFilters((s) => s.podcast[showId]);
  return { saved, criteria: saved?.criteria ?? local ?? emptyCriteria };
}

const findSaved = (showId: string) =>
  savedPodcastFilter(useFilters.getState().smartLists, showId);

const podcastSort = (showId: string) =>
  useLibraryPrefs.getState().episodeSort[showId] ?? 'newest';

function rebuild(list: SmartList) {
  syncSmartPlaylist(list).catch(() =>
    toast(i18n.t('errors.generic'), { tone: 'error' }),
  );
}

/** Applies an edit; a saved filter is written to Spotify by `commit`. */
export function setPodcastCriteria(showId: string, criteria: FilterCriteria) {
  const saved = findSaved(showId);
  if (saved) useFilters.getState().saveSmartList({ ...saved, criteria });
  else
    useFilters
      .getState()
      .setPodcastFilter(showId, isEmptyCriteria(criteria) ? null : criteria);
}

/** Removes the filter, with its playlist when it was saved. */
export function clearPodcastFilter(showId: string) {
  const saved = findSaved(showId);
  const store = useFilters.getState();
  store.setPodcastFilter(showId, null);
  if (!saved) return;
  store.deleteSmartList(saved.id);
  void dropSmartPlaylist(saved);
}

/** Saves the current filter as a playlist on Spotify. */
export function savePodcastFilter(
  showId: string,
  showName: string,
): SmartList | undefined {
  const store = useFilters.getState();
  const criteria = store.podcast[showId];
  if (!criteria || findSaved(showId)) return undefined;
  const list = store.saveSmartList({
    id: newSmartListId(),
    kind: 'podcast',
    name: showName,
    criteria,
    showIds: [showId],
    sort: podcastSort(showId),
    spotifyPlaylist: true,
    playlistId: null,
    playlistName: null,
    playlistDescription: null,
    updatedAt: 0,
  });
  store.setPodcastFilter(showId, null);
  rebuild(list);
  return list;
}

/** Back to a filter on this device only: the playlist goes away. */
export function unsavePodcastFilter(showId: string) {
  const saved = findSaved(showId);
  if (!saved) return;
  const store = useFilters.getState();
  store.deleteSmartList(saved.id);
  store.setPodcastFilter(
    showId,
    isEmptyCriteria(saved.criteria) ? null : saved.criteria,
  );
  void dropSmartPlaylist(saved);
}

/**
 * Writes a saved filter edited since `since` (its updatedAt then): an empty
 * one is removed. Called when the filter sheet closes.
 */
export function commitPodcastFilter(showId: string, since: number | null) {
  const saved = findSaved(showId);
  if (!saved || saved.updatedAt === since) return;
  if (isEmptyCriteria(saved.criteria)) clearPodcastFilter(showId);
  else rebuild(saved);
}

/** The podcast's order changed: the saved playlist follows it. */
export function followPodcastSort(showId: string) {
  const saved = findSaved(showId);
  const sort = podcastSort(showId);
  if (!saved || saved.sort === sort) return;
  rebuild(useFilters.getState().saveSmartList({ ...saved, sort }));
}
