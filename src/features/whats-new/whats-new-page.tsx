import { History, RefreshCw } from 'lucide-react';
import { useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import EmptyState from '../../app/ui/empty-state';
import PageHeader from '../../app/ui/page-header';
import { runningIndex, VersionCard } from './version-notes';
import { useWhatsNew } from './whats-new';

/**
 * The latest version's changes, and the previous versions on request, all in
 * one scrolling list. The file may already list a version waiting to be
 * installed: it is marked as coming with the update.
 */
export function WhatsNewPage() {
  const { t } = useTranslation();
  const { data, isPending, isError, refetch, isFetching } = useWhatsNew();
  const [showAll, setShowAll] = useState(false);
  const previousRef = useRef<HTMLDivElement>(null);

  const running = data ? runningIndex(data) : -1;
  const badge = (index: number) =>
    running < 0
      ? undefined
      : index === running
        ? t('whatsNew.installed')
        : index < running
          ? t('whatsNew.withUpdate')
          : undefined;

  let content: ReactNode;
  if (isPending) {
    content = (
      <div
        aria-busy="true"
        className="h-48 animate-pulse rounded-2xl bg-surface"
      />
    );
  } else if (isError) {
    content = (
      <EmptyState
        title={t('whatsNew.error')}
        action={
          <button
            type="button"
            disabled={isFetching}
            onClick={() => void refetch()}
            className="flex items-center gap-1.5 rounded-full bg-surface-3 px-4 py-2 text-sm font-semibold disabled:opacity-50"
          >
            <RefreshCw
              className={`size-4 ${isFetching ? 'animate-spin' : ''}`}
              aria-hidden
            />
            {t('whatsNew.retry')}
          </button>
        }
      />
    );
  } else if (data.length === 0) {
    content = <EmptyState title={t('whatsNew.empty')} />;
  } else {
    const [latest, ...previous] = data;
    content = (
      <>
        <VersionCard notes={latest} badge={badge(0)} />
        {previous.length > 0 &&
          (showAll ? (
            <div ref={previousRef} className="flex flex-col gap-4">
              {previous.map((notes, i) => (
                <VersionCard
                  key={notes.version}
                  notes={notes}
                  badge={badge(i + 1)}
                />
              ))}
            </div>
          ) : (
            <button
              type="button"
              onClick={() => {
                setShowAll(true);
                // Bring the first previous version in view once rendered.
                requestAnimationFrame(() =>
                  previousRef.current?.firstElementChild?.scrollIntoView?.({
                    behavior: 'smooth',
                    block: 'start',
                  }),
                );
              }}
              className="flex items-center justify-center gap-2 self-center rounded-full bg-surface-3 px-4 py-2 text-sm font-semibold"
            >
              <History className="size-4" aria-hidden />
              {t('whatsNew.showPrevious', { count: previous.length })}
            </button>
          ))}
      </>
    );
  }

  return (
    <>
      <PageHeader title={t('whatsNew.title')} />
      <div className="mx-auto max-w-6xl px-4 py-4 lg:px-8">
        <div className="flex max-w-2xl flex-col gap-4">{content}</div>
      </div>
    </>
  );
}

export default WhatsNewPage;
