import {
  useInfiniteQuery,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
} from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { isFullyPlayed } from '../../lib/episodes';
import {
  getSavedShows,
  getShow,
  getShowEpisodes,
  PAGE_SIZE,
  removeFromLibrary,
  saveToLibrary,
} from '../../lib/spotify/endpoints';
import type {
  Paging,
  SavedShow,
  SimplifiedEpisode,
  SimplifiedShow,
} from '../../lib/spotify/types';
import type { PodcastSort } from '../../lib/storage/library-prefs';
import { toast } from '../../lib/storage/toasts';

export const libraryKeys = {
  savedShows: ['shows', 'saved'] as const,
  show: (id: string) => ['show', id] as const,
  /** First page (latest 50 episodes): drives badges and home sorting. */
  latestEpisodes: (showId: string) => ['episodes', showId, 'latest'] as const,
  /** Every page, loaded on demand in the podcast detail. */
  allEpisodes: (showId: string) => ['episodes', showId, 'all'] as const,
  /** Every page from the oldest episode, for the "Oldest first" order. */
  oldestEpisodes: (showId: string) => ['episodes', showId, 'oldest'] as const,
  /** Prefix matching both episode queries of a show (or of every show). */
  episodes: (showId?: string) =>
    (showId ? ['episodes', showId] : ['episodes']) as readonly string[],
};

const MINUTE = 60_000;

export function useSavedShows() {
  return useQuery({
    queryKey: libraryKeys.savedShows,
    queryFn: ({ signal }) => getSavedShows(signal),
  });
}

export function useLatestEpisodes(showIds: string[]) {
  return useQueries({
    queries: showIds.map((id) => ({
      queryKey: libraryKeys.latestEpisodes(id),
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        getShowEpisodes(id, 0, signal),
      staleTime: 10 * MINUTE,
    })),
  });
}

function cachedShow(qc: QueryClient, id: string): SimplifiedShow | undefined {
  return qc
    .getQueryData<SavedShow[]>(libraryKeys.savedShows)
    ?.find((saved) => saved.show.id === id)?.show;
}

export function useShow(id: string) {
  const qc = useQueryClient();
  return useQuery<SimplifiedShow>({
    queryKey: libraryKeys.show(id),
    queryFn: ({ signal }) => getShow(id, signal),
    staleTime: 60 * MINUTE,
    // Followed shows are already in the library cache: render instantly.
    placeholderData: () => cachedShow(qc, id),
  });
}

/**
 * The page of episodes just before position `end` (exclusive), oldest first.
 * The API only lists newest first, so the oldest episodes are at the end.
 * `end` null = the first page: it ends at the total, taken from `knownTotal`
 * when the cache has it.
 */
export async function getOldestEpisodes(
  showId: string,
  end: number | null,
  signal?: AbortSignal,
  knownTotal?: number,
): Promise<Paging<SimplifiedEpisode>> {
  const read = async (to: number) => {
    if (to <= 0)
      return {
        href: '',
        items: [],
        limit: 0,
        next: null,
        offset: 0,
        previous: null,
        total: 0,
      };
    const offset = Math.max(0, to - PAGE_SIZE);
    const page = await getShowEpisodes(showId, offset, signal, to - offset);
    return { ...page, items: [...page.items].reverse() };
  };
  if (end !== null) return read(end);
  const total =
    knownTotal || (await getShowEpisodes(showId, 0, signal, 1)).total;
  const page = await read(total);
  // Episodes released since the cached total moved the end: read again.
  return page.total === total ? page : read(page.total);
}

export function useShowEpisodes(showId: string, sort: PodcastSort = 'newest') {
  const qc = useQueryClient();
  const latestKey = libraryKeys.latestEpisodes(showId);
  const oldest = sort === 'oldest';
  return useInfiniteQuery({
    queryKey: oldest
      ? libraryKeys.oldestEpisodes(showId)
      : libraryKeys.allEpisodes(showId),
    // Newest: the offset of the page. Oldest: where the page ends.
    queryFn: ({ pageParam, signal }) =>
      oldest
        ? getOldestEpisodes(
            showId,
            pageParam,
            signal,
            qc.getQueryData<Paging<SimplifiedEpisode>>(latestKey)?.total,
          )
        : getShowEpisodes(showId, pageParam ?? 0, signal),
    initialPageParam: (oldest ? null : 0) as number | null,
    getNextPageParam: (last: Paging<SimplifiedEpisode>) =>
      oldest
        ? last.offset > 0
          ? last.offset
          : undefined
        : last.next
          ? last.offset + last.limit
          : undefined,
    staleTime: 10 * MINUTE,
    // Reuse the home's first page so the detail opens without a request.
    initialData: () => {
      const latest = oldest
        ? undefined
        : qc.getQueryData<Paging<SimplifiedEpisode>>(latestKey);
      return latest ? { pages: [latest], pageParams: [0] } : undefined;
    },
    initialDataUpdatedAt: () => qc.getQueryState(latestKey)?.dataUpdatedAt,
  });
}

/** Flattens the pages of an episode infinite query. */
export function flattenEpisodes(
  data: InfiniteData<Paging<SimplifiedEpisode>> | undefined,
) {
  // Pages can overlap by an episode when new ones are released while scrolling.
  const seen = new Set<string>();
  return (
    data?.pages.flatMap((page) =>
      page.items.filter((ep) => ep && !seen.has(ep.id) && seen.add(ep.id)),
    ) ?? []
  );
}

export interface Badge {
  count: number;
  /** True when every fetched episode counts and older ones were not checked. */
  more: boolean;
}

/** Unarchived episodes among the latest page, for the home badge. */
export function unplayedBadge(
  page: Paging<SimplifiedEpisode> | undefined,
  isArchived: (episode: SimplifiedEpisode) => boolean = isFullyPlayed,
): Badge | undefined {
  if (!page) return undefined;
  const count = page.items.filter((ep) => ep && !isArchived(ep)).length;
  return { count, more: count === PAGE_SIZE && page.next !== null };
}

export function useFollowShow() {
  const qc = useQueryClient();
  const { t } = useTranslation();
  return useMutation({
    mutationFn: async ({
      show,
      follow,
    }: {
      show: SimplifiedShow;
      follow: boolean;
    }) => {
      if (follow) await saveToLibrary([show.uri]);
      else await removeFromLibrary([show.uri]);
    },
    onMutate: async ({ show, follow }) => {
      await qc.cancelQueries({ queryKey: libraryKeys.savedShows });
      const previous = qc.getQueryData<SavedShow[]>(libraryKeys.savedShows);
      qc.setQueryData<SavedShow[]>(libraryKeys.savedShows, (shows = []) =>
        follow
          ? [
              { added_at: new Date().toISOString(), show },
              ...shows.filter((s) => s.show.id !== show.id),
            ]
          : shows.filter((s) => s.show.id !== show.id),
      );
      return { previous };
    },
    onError: (_error, _vars, context) => {
      qc.setQueryData(libraryKeys.savedShows, context?.previous);
      toast(t('errors.generic'), { tone: 'error' });
    },
    onSuccess: (_data, { show, follow }) => {
      toast(
        t(follow ? 'podcast.followed' : 'podcast.unfollowed', {
          name: show.name,
        }),
      );
    },
    onSettled: () => qc.invalidateQueries({ queryKey: libraryKeys.savedShows }),
  });
}

export function useIsFollowing(showId: string): boolean | undefined {
  const { data } = useSavedShows();
  return data?.some((saved) => saved.show.id === showId);
}
