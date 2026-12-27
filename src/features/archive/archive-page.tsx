import { useQuery } from '@tanstack/react-query';
import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  ListChecks,
  RefreshCw,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import EmptyState from '../../app/ui/empty-state';
import IconButton from '../../app/ui/icon-button';
import PageHeader from '../../app/ui/page-header';
import { isVideoShow } from '../../lib/episodes';
import type { Episode, SimplifiedEpisode } from '../../lib/spotify/types';
import { toast } from '../../lib/storage/toasts';
import { PlayButton } from '../player/episode-actions';
import { runArchiveSync } from '../player/player-controller';
import { usePlayer } from '../player/player-store';
import EpisodeRow from '../podcast/episode-row';
import EpisodeSwipeRow from '../podcast/episode-swipe-row';
import { useSelectableList } from '../selection/selection-store';
import {
  archiveEpisodesKey,
  loadArchiveEpisodes,
  recheckArchive,
} from './archive-playlist';
import {
  isResting,
  useArchiveStore,
  type PendingArchive,
} from './archive-store';
import { SILENT_COMPLETION } from './archive-sync';
import { restoreEpisode } from './use-archive';

/** Why nothing is being completed right now, or what is going on. */
function useSyncState(count: number, resting: number): string {
  const { t } = useTranslation();
  const { sdkStatus, archiveSyncing, archiveIssue, nowPlaying } = usePlayer();
  if (archiveSyncing) return t('archive.stateRunning', { count });
  if (nowPlaying && !nowPlaying.paused) return t('archive.statePlaying');
  if (sdkStatus === 'error' || sdkStatus === 'unavailable')
    return t('archive.stateNoPlayer');
  if (sdkStatus !== 'ready') return t('archive.stateConnecting');
  if (archiveIssue === 'tap') return t('archive.stateTap');
  if (archiveIssue === 'unavailable') return t('archive.stateUnavailable');
  if (archiveIssue === 'elsewhere') return t('archive.stateElsewhere');
  if (resting === count) return t('archive.stateResting');
  return t('archive.stateSoon');
}

function EntryState({ entry }: { entry: PendingArchive }) {
  const { t } = useTranslation();
  const running = usePlayer((s) => s.archiveSyncingId === entry.id);
  const resting = isResting(entry);
  return (
    <p
      className={`pb-3 text-xs ${resting ? 'text-danger' : 'text-fg-muted'} ${running ? 'animate-pulse font-semibold' : ''}`}
    >
      {running
        ? t('archive.entryRunning')
        : resting
          ? t('archive.entryFailed', { count: entry.attempts })
          : entry.attempts > 0
            ? t('archive.entryRetrying', { count: entry.attempts })
            : t('archive.entryWaiting')}
    </p>
  );
}

/** What can be restored of an entry whose episode didn't load. */
const asEpisode = (entry: PendingArchive) =>
  ({
    id: entry.id,
    uri: entry.uri,
    name: entry.name,
    duration_ms: entry.durationMs,
  }) as SimplifiedEpisode;

/** Reads the whole archive again and drops what Spotify counts as played. */
function RecheckButton() {
  const { t } = useTranslation();
  const [checking, setChecking] = useState(false);
  const recheck = async () => {
    setChecking(true);
    try {
      const { completed, failed } = await recheckArchive();
      if (completed) toast(t('archive.recheckDone', { count: completed }));
      if (failed)
        toast(t('archive.recheckPartial', { count: failed }), {
          tone: 'error',
        });
      if (!completed && !failed) toast(t('archive.recheckNone'));
    } catch {
      toast(t('archive.recheckFailed'), { tone: 'error' });
    } finally {
      setChecking(false);
    }
  };
  return (
    <button
      type="button"
      disabled={checking}
      onClick={() => void recheck()}
      className="flex items-center gap-1.5 rounded-full bg-surface-3 px-3 py-1.5 text-sm font-semibold disabled:opacity-50"
    >
      <RefreshCw
        className={`size-4 ${checking ? 'animate-spin' : ''}`}
        aria-hidden
      />
      {checking ? t('archive.rechecking') : t('archive.recheck')}
    </button>
  );
}

/** Episodes archived in Spoticast and not played on Spotify (from Settings). */
export function ArchivePage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const pending = useArchiveStore((s) => s.pending);
  const retryFailed = useArchiveStore((s) => s.retryFailed);
  const retryUncounted = useArchiveStore((s) => s.retryUncounted);
  const syncing = usePlayer((s) => s.archiveSyncing);
  const playing = usePlayer((s) => !!s.nowPlaying && !s.nowPlaying.paused);
  const sdkReady = usePlayer((s) => s.sdkStatus === 'ready');
  const loaded = useQuery({
    queryKey: archiveEpisodesKey,
    queryFn: loadArchiveEpisodes,
    staleTime: 60_000,
  });

  const entries = useMemo(
    () => Object.values(pending).sort((a, b) => b.archivedAt - a.archivedAt),
    [pending],
  );
  const byId = useMemo(
    () => new Map((loaded.data ?? []).map((ep) => [ep.id, ep])),
    [loaded.data],
  );
  const listed = useMemo(
    () =>
      entries
        .map((entry) => byId.get(entry.id))
        .filter((ep): ep is Episode => !!ep),
    [entries, byId],
  );
  const selection = useSelectableList('archive', 'archive', listed);
  const waiting = entries.filter((entry) => !entry.uncounted);
  const uncounted = entries.filter((entry) => entry.uncounted);
  const resting = waiting.filter((entry) => isResting(entry)).length;
  const state = useSyncState(waiting.length, resting);

  const row = (entry: PendingArchive) => {
    const episode = byId.get(entry.id);
    const restore = (
      <IconButton
        label={`${t('archive.restore')}: ${entry.name}`}
        onClick={() => restoreEpisode(episode ?? asEpisode(entry))}
      >
        <ArchiveRestore />
      </IconButton>
    );
    return (
      <li key={entry.id}>
        {episode ? (
          <EpisodeSwipeRow
            episode={episode}
            selecting={selection.selecting}
            onStartSelection={() => selection.start(episode.uri)}
          >
            <EpisodeRow
              episode={episode}
              showCover
              eyebrow={episode.show?.name}
              video={isVideoShow(episode.show)}
              actions={
                <>
                  {restore}
                  <PlayButton episode={episode} />
                </>
              }
            />
          </EpisodeSwipeRow>
        ) : (
          <div className="flex items-center justify-between gap-3 py-3">
            <h2 className="line-clamp-2 font-semibold text-fg-muted">
              {entry.name}
            </h2>
            {restore}
          </div>
        )}
        {SILENT_COMPLETION && !entry.uncounted && <EntryState entry={entry} />}
      </li>
    );
  };

  return (
    <>
      <PageHeader
        title={t('archive.pageTitle')}
        mobileTitle={t('archive.pageTitleShort')}
        actions={
          <>
            <IconButton
              label={t('podcast.back')}
              onClick={() => navigate('/settings')}
            >
              <ArrowLeft />
            </IconButton>
            <IconButton
              label={t('selection.select')}
              disabled={listed.length === 0}
              onClick={() => selection.start()}
            >
              <ListChecks />
            </IconButton>
          </>
        }
      />
      <div className="mx-auto max-w-6xl px-4 pb-6 lg:px-8">
        <div className="flex max-w-3xl flex-col gap-4">
          {!SILENT_COMPLETION && (
            <section className="flex flex-col gap-3 rounded-2xl bg-surface p-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="font-semibold">
                  {t('archive.kept', { count: entries.length })}
                </p>
                <RecheckButton />
              </div>
              <p className="text-sm text-fg-muted">{t('archive.keptHint')}</p>
            </section>
          )}
          {!SILENT_COMPLETION ? (
            <ul className="divide-y divide-border">{entries.map(row)}</ul>
          ) : entries.length === 0 ? (
            <EmptyState
              icon={<Archive />}
              title={t('archive.allSynced')}
              description={t('archive.pageEmptyHint')}
            />
          ) : (
            <>
              {waiting.length > 0 && (
                <>
                  <section className="flex flex-col gap-3 rounded-2xl bg-surface p-4">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <p className="font-semibold">
                        {t('archive.pending', { count: waiting.length })}
                      </p>
                      <button
                        type="button"
                        disabled={syncing || playing || !sdkReady}
                        onClick={() => {
                          retryFailed();
                          void runArchiveSync({ manual: true });
                        }}
                        className="flex items-center gap-1.5 rounded-full bg-brand px-4 py-2 text-sm font-semibold text-brand-fg disabled:opacity-40"
                      >
                        <RefreshCw
                          className={`size-4 ${syncing ? 'animate-spin' : ''}`}
                          aria-hidden
                        />
                        {t('archive.syncNow')}
                      </button>
                    </div>
                    <p role="status" className="text-sm">
                      {state}
                    </p>
                    <p className="text-sm text-fg-muted">
                      {t('archive.pageHint')}
                    </p>
                  </section>
                  <ul className="divide-y divide-border">{waiting.map(row)}</ul>
                </>
              )}
              {uncounted.length > 0 && (
                <>
                  <section className="flex flex-col gap-3 rounded-2xl bg-surface p-4">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <h2 className="font-semibold">
                        {t('archive.uncountedTitle', {
                          count: uncounted.length,
                        })}
                      </h2>
                      <button
                        type="button"
                        onClick={retryUncounted}
                        className="rounded-full bg-surface-3 px-3 py-1.5 text-sm font-semibold"
                      >
                        {t('archive.retryUncounted')}
                      </button>
                    </div>
                    <p className="text-sm text-fg-muted">
                      {t('archive.uncountedHint')}
                    </p>
                  </section>
                  <ul className="divide-y divide-border">
                    {uncounted.map(row)}
                  </ul>
                </>
              )}
            </>
          )}
        </div>
      </div>
    </>
  );
}

export default ArchivePage;
