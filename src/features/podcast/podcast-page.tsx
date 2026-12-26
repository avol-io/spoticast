import {
  Archive,
  ArrowDownUp,
  Headphones,
  ListChecks,
  SlidersHorizontal,
} from 'lucide-react';
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { useParams, useSearchParams } from 'react-router-dom';
import EmptyState from '../../app/ui/empty-state';
import { useDocumentTitle } from '../../app/hooks/use-document-title';
import { isVideoShow, pickImage } from '../../lib/episodes';
import { useDominantColor } from '../../lib/color/dominant';
import { useIsArchived } from '../archive/use-archive';
import FilterSummary from '../filters/filter-summary';
import PodcastFilterSheet from '../filters/podcast-filter-sheet';
import {
  clearPodcastFilter,
  followPodcastSort,
  usePodcastFilter,
} from '../filters/podcast-filter';
import IconButton from '../../app/ui/icon-button';
import Menu from '../../app/ui/menu';
import { isEmptyCriteria, matchesCriteria } from '../../lib/filters/engine';
import { useLibraryPrefs } from '../../lib/storage/library-prefs';
import EpisodeActions from '../player/episode-actions';
import { flattenEpisodes, useShow, useShowEpisodes } from '../library/queries';
import type { Episode } from '../../lib/spotify/types';
import { useSelectableList } from '../selection/selection-store';
import EpisodeRow from './episode-row';
import EpisodeSwipeRow from './episode-swipe-row';
import PodcastHero from './podcast-hero';
import { useErrorText } from '../../lib/spotify/errors';

/** The filtered tab exists only while the podcast has a filter, and comes first. */
type Tab = 'filtered' | 'unplayed' | 'archived';

/** Loads the next page when the sentinel scrolls into view. */
function useAutoLoad(enabled: boolean, load: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = ref.current;
    if (!enabled || !node || typeof IntersectionObserver === 'undefined')
      return;
    const observer = new IntersectionObserver(
      (entries) => entries.some((e) => e.isIntersecting) && load(),
      { rootMargin: '600px' },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [enabled, load]);
  return ref;
}

/**
 * True while the element placed right after the returned sentinel is stuck
 * at its sticky `top`.
 */
function useStuck() {
  const ref = useRef<HTMLDivElement>(null);
  const [stuck, setStuck] = useState(false);
  useEffect(() => {
    const node = ref.current;
    const sticky = node?.nextElementSibling;
    if (!node || !sticky || typeof IntersectionObserver === 'undefined') return;
    const top = parseFloat(getComputedStyle(sticky).top) || 0;
    const observer = new IntersectionObserver(
      ([entry]) =>
        setStuck(!entry.isIntersecting && entry.boundingClientRect.top < top),
      { rootMargin: `${-top}px 0px 0px 0px` },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return [ref, stuck] as const;
}

export function PodcastPage() {
  const errorText = useErrorText();
  const { showId = '' } = useParams();
  const { t } = useTranslation();
  const [params, setParams] = useSearchParams();

  const show = useShow(showId);
  const sort = useLibraryPrefs((s) => s.episodeSort[showId]) ?? 'newest';
  const setEpisodeSort = useLibraryPrefs((s) => s.setEpisodeSort);
  const episodesQuery = useShowEpisodes(showId, sort);
  const isArchived = useIsArchived();
  const [stuckRef, stuck] = useStuck();
  const accent = useDominantColor(pickImage(show.data?.images, 300));
  useDocumentTitle(show.data?.name);

  const { criteria } = usePodcastFilter(showId);
  const filtered = !isEmptyCriteria(criteria);
  const [filterOpen, setFilterOpen] = useState(false);
  // The criteria when the sheet opened: a change shows the filtered tab.
  const criteriaAtOpen = useRef(criteria);
  const param = params.get('tab');
  const tab: Tab =
    param === 'archived' || param === 'unplayed'
      ? param
      : filtered
        ? 'filtered'
        : 'unplayed';

  // The filter applies to its own tab only: the others list everything.
  const loaded = flattenEpisodes(episodesQuery.data);
  const matching = filtered
    ? loaded.filter((ep) =>
        matchesCriteria(ep, criteria, { show: show.data, isArchived }),
      )
    : [];
  const archived = loaded.filter(isArchived);
  const unplayed = loaded.filter((ep) => !isArchived(ep));
  const visible =
    tab === 'filtered' ? matching : tab === 'archived' ? archived : unplayed;
  const listed: Episode[] = show.data
    ? visible.map((ep) => ({ ...ep, show: show.data }))
    : [];
  const selection = useSelectableList(`podcast:${showId}`, 'episodes', listed);
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = episodesQuery;
  const sentinel = useAutoLoad(
    !!hasNextPage && !isFetchingNextPage,
    fetchNextPage,
  );

  // No param = the first tab: the filtered one when there is a filter.
  const setTab = (next: Tab) =>
    setParams(
      next === 'archived' || (next === 'unplayed' && filtered)
        ? { tab: next }
        : {},
      { replace: true },
    );
  const tabs: [Tab, string, number][] = [
    ...(filtered
      ? [
          ['filtered', t('podcast.tabFiltered'), matching.length] as [
            Tab,
            string,
            number,
          ],
        ]
      : []),
    ['unplayed', t('podcast.tabUnplayed'), unplayed.length],
    ['archived', t('podcast.tabArchived'), archived.length],
  ];

  return (
    <div
      style={accent ? ({ '--accent': accent } as CSSProperties) : undefined}
      className="relative min-h-dvh"
    >
      {/* Cover-tinted backdrop fading into the page background. */}
      <div
        aria-hidden
        className="pointer-events-none absolute inset-x-0 top-0 h-[28rem] bg-gradient-to-b from-accent/45 via-accent/10 to-transparent transition-colors duration-700"
      />
      <div className="relative mx-auto max-w-6xl px-4 pt-[calc(var(--safe-edge)+0.75rem)] pb-8 lg:grid lg:grid-cols-[300px_1fr] lg:gap-10 lg:px-8 lg:pt-8">
        <aside className="lg:sticky lg:top-8 lg:self-start">
          {show.data ? (
            <PodcastHero show={show.data} />
          ) : show.isError ? (
            <EmptyState
              title={t('errors.loadFailed')}
              description={errorText(show.error)}
            />
          ) : (
            <div className="aspect-square w-36 animate-pulse rounded-xl bg-surface-2 lg:w-full" />
          )}
        </aside>

        <section className="mt-6 lg:mt-0">
          <div ref={stuckRef} aria-hidden className="h-px" />
          {/* Stops below the status bar; once stuck, a solid band above it covers
              the status bar like the page headers do. */}
          <div
            data-stuck={stuck || undefined}
            className="top-safe-edge sticky z-10 -mx-4 flex flex-col gap-2 bg-bg/80 px-4 py-2 backdrop-blur-md data-stuck:before:absolute data-stuck:before:inset-x-0 data-stuck:before:bottom-full data-stuck:before:h-[var(--safe-edge)] data-stuck:before:bg-bg lg:static lg:mx-0 lg:bg-transparent lg:px-0 lg:backdrop-blur-none lg:before:hidden"
          >
            <div className="flex items-center gap-1">
              {/* Scrolls sideways when the three tabs don't fit. */}
              <div
                role="tablist"
                className="no-scrollbar -my-1 flex min-w-0 flex-1 gap-1 overflow-x-auto py-1"
              >
                {tabs.map(([value, label, count]) => (
                  <button
                    key={value}
                    type="button"
                    role="tab"
                    aria-selected={tab === value}
                    onClick={() => setTab(value)}
                    className={`shrink-0 rounded-full px-2 py-2 text-[13px] sm:text-sm sm:px-4 font-semibold whitespace-nowrap transition-colors ${
                      tab === value
                        ? 'bg-fg text-bg'
                        : 'text-fg-muted hover:bg-surface-2'
                    }`}
                  >
                    {label}
                    <span
                      className={`ml-1.5 tabular-nums opacity-60 ${tab === value ? '' : 'max-sm:sr-only'}`}
                    >
                      {count}
                      {hasNextPage ? '+' : ''}
                    </span>
                  </button>
                ))}
              </div>
              <IconButton
                label={t('selection.select')}
                disabled={listed.length === 0}
                onClick={() => selection.start()}
              >
                <ListChecks />
              </IconButton>
              <Menu
                label={t('podcast.sort')}
                title={t('podcast.sort')}
                icon={<ArrowDownUp />}
                className={
                  sort === 'oldest' ? 'bg-accent/20 text-accent-ink' : ''
                }
                items={(['newest', 'oldest'] as const).map((value) => ({
                  label: t(
                    value === 'newest'
                      ? 'podcast.sortNewest'
                      : 'podcast.sortOldest',
                  ),
                  checked: sort === value,
                  onSelect: () => {
                    setEpisodeSort(showId, value);
                    followPodcastSort(showId);
                  },
                }))}
              />
              <IconButton
                label={t('filters.filter')}
                aria-pressed={filtered}
                onClick={() => {
                  criteriaAtOpen.current = criteria;
                  setFilterOpen(true);
                }}
                className={filtered ? 'bg-accent/20 text-accent-ink' : ''}
              >
                <SlidersHorizontal />
              </IconButton>
            </div>
            {tab === 'filtered' && (
              <FilterSummary
                criteria={criteria}
                onClear={() => clearPodcastFilter(showId)}
              />
            )}
          </div>
          <PodcastFilterSheet
            showId={showId}
            showName={show.data?.name}
            open={filterOpen}
            onClose={() => {
              setFilterOpen(false);
              // Show what the filter just set picks.
              if (filtered && criteria !== criteriaAtOpen.current)
                setTab('filtered');
            }}
          />

          <div role="tabpanel">
            {episodesQuery.isPending ? (
              <ul className="animate-pulse divide-y divide-border">
                {Array.from({ length: 6 }, (_, i) => (
                  <li key={i} className="flex flex-col gap-2 py-4">
                    <div className="h-3 w-24 rounded bg-surface-2" />
                    <div className="h-4 w-3/4 rounded bg-surface-2" />
                  </li>
                ))}
              </ul>
            ) : episodesQuery.isError && loaded.length === 0 ? (
              <EmptyState
                title={t('errors.loadFailed')}
                description={errorText(episodesQuery.error)}
              />
            ) : visible.length === 0 && !hasNextPage ? (
              tab === 'filtered' ? (
                <EmptyState
                  icon={<SlidersHorizontal />}
                  title={t('filters.noMatches')}
                />
              ) : tab === 'unplayed' ? (
                <EmptyState
                  icon={<Headphones />}
                  title={t('podcast.noUnplayed')}
                  description={t('podcast.noUnplayedHint')}
                />
              ) : (
                <EmptyState
                  icon={<Archive />}
                  title={t('podcast.noArchived')}
                />
              )
            ) : (
              <ul className="divide-y divide-border">
                {visible.map((episode, i) => {
                  const row = (
                    <EpisodeRow
                      episode={listed[i] ?? episode}
                      video={isVideoShow(show.data)}
                      actions={
                        show.data && (
                          <EpisodeActions
                            episode={listed[i]}
                            video={isVideoShow(show.data)}
                          />
                        )
                      }
                    />
                  );
                  return (
                    <li key={episode.id}>
                      {listed[i] ? (
                        <EpisodeSwipeRow
                          episode={listed[i]}
                          selecting={selection.selecting}
                          onStartSelection={() => selection.start(episode.uri)}
                        >
                          {row}
                        </EpisodeSwipeRow>
                      ) : (
                        row
                      )}
                    </li>
                  );
                })}
              </ul>
            )}

            {hasNextPage && (
              <div ref={sentinel} className="flex justify-center py-6">
                <button
                  type="button"
                  disabled={isFetchingNextPage}
                  onClick={() => fetchNextPage()}
                  className="rounded-full bg-surface-2 px-5 py-2 text-sm font-semibold text-fg-muted hover:text-fg"
                >
                  {isFetchingNextPage
                    ? t('podcast.loadingMore')
                    : sort === 'oldest'
                      ? t('podcast.loadNewer')
                      : t('podcast.loadMore')}
                </button>
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}

export default PodcastPage;
