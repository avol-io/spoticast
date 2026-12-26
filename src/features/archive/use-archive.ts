import { useCallback } from 'react';
import i18n from '../../i18n';
import type { SimplifiedEpisode } from '../../lib/spotify/types';
import { toast } from '../../lib/storage/toasts';
import { removeFromQueue, removeManyFromQueue } from '../queue/queue';
import {
  archiveStatus,
  isArchivedIn,
  useArchiveStore,
  type ArchiveStatus,
} from './archive-store';

/**
 * Predicate deciding whether an episode is archived: completed on Spotify or
 * archived here (pending sync), unless the user restored it.
 */
export function useIsArchived(): (episode: SimplifiedEpisode) => boolean {
  const pending = useArchiveStore((s) => s.pending);
  const restored = useArchiveStore((s) => s.restored);
  return useCallback(
    (episode: SimplifiedEpisode) =>
      isArchivedIn(episode, { pending, restored }),
    [pending, restored],
  );
}

export function useArchiveStatus(episode: SimplifiedEpisode): ArchiveStatus {
  const pending = useArchiveStore((s) => s.pending);
  const restored = useArchiveStore((s) => s.restored);
  return archiveStatus(episode, { pending, restored });
}

export function restoreEpisode(episode: SimplifiedEpisode) {
  useArchiveStore.getState().restore(episode);
  toast(i18n.t('archive.restoredToast', { name: episode.name }));
}

/** Restores several episodes at once, with a single undo. */
export function restoreEpisodes(episodes: SimplifiedEpisode[]) {
  if (episodes.length === 0) return;
  for (const episode of episodes) useArchiveStore.getState().restore(episode);
  toast(i18n.t('archive.restoredMany', { count: episodes.length }), {
    action: {
      label: i18n.t('archive.undo'),
      run: () => {
        for (const episode of episodes)
          useArchiveStore.getState().archive(episode);
      },
    },
  });
}

/** Archives an episode: it leaves Up Next and gets completed on Spotify later. */
export function archiveEpisode(episode: SimplifiedEpisode) {
  useArchiveStore.getState().archive(episode);
  void removeFromQueue(episode.uri, { silent: true }).catch(() => undefined);
  toast(i18n.t('archive.archivedToast', { name: episode.name }), {
    action: {
      label: i18n.t('archive.undo'),
      run: () => useArchiveStore.getState().restore(episode),
    },
  });
}

/** Archives several episodes at once, with a single undo. */
export function archiveEpisodes(episodes: SimplifiedEpisode[]) {
  if (episodes.length === 0) return;
  const store = useArchiveStore.getState();
  for (const episode of episodes) store.archive(episode);
  void removeManyFromQueue(
    episodes.map((ep) => ep.uri),
    { silent: true },
  ).catch(() => undefined);
  toast(i18n.t('archive.archivedMany', { count: episodes.length }), {
    action: {
      label: i18n.t('archive.undo'),
      run: () => {
        for (const episode of episodes)
          useArchiveStore.getState().restore(episode);
      },
    },
  });
}
