import { History, RefreshCw, Sparkles, Wrench, Zap } from 'lucide-react';
import { useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import EmptyState from '../../app/ui/empty-state';
import PageHeader from '../../app/ui/page-header';
import { APP_BUILD } from '../../lib/build-info';
import {
  changeText,
  useWhatsNew,
  type ChangeType,
  type VersionNotes,
} from './whats-new';

const TYPES: { type: ChangeType; icon: ReactNode }[] = [
  { type: 'new', icon: <Sparkles className="size-4" aria-hidden /> },
  { type: 'improved', icon: <Zap className="size-4" aria-hidden /> },
  { type: 'fixed', icon: <Wrench className="size-4" aria-hidden /> },
];

function VersionCard({
  notes,
  badge,
}: {
  notes: VersionNotes;
  badge?: string;
}) {
  const { t, i18n } = useTranslation();
  const date =
    notes.date &&
    new Intl.DateTimeFormat(i18n.language, { dateStyle: 'long' }).format(
      new Date(notes.date),
    );

  return (
    <section
      aria-label={t('whatsNew.version', { version: notes.version })}
      className="flex scroll-mt-20 flex-col gap-4 rounded-2xl bg-surface p-4 lg:scroll-mt-24"
    >
      <header className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h2 className="text-lg font-bold">
          {t('whatsNew.version', { version: notes.version })}
        </h2>
        <p className="flex items-center gap-2 text-sm text-fg-muted">
          {badge && (
            <span className="rounded-full bg-surface-3 px-2 py-0.5 text-xs font-semibold text-fg">
              {badge}
            </span>
          )}
          {date}
        </p>
      </header>
      {TYPES.map(({ type, icon }) => {
        const changes = notes.changes.filter((c) => c.type === type);
        if (changes.length === 0) return null;
        return (
          <div key={type} className="flex flex-col gap-2">
            <h3 className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-fg-subtle">
              {icon}
              {t(`whatsNew.${type}`)}
            </h3>
            <ul className="flex list-disc flex-col gap-1.5 pl-5 marker:text-fg-subtle">
              {changes.map((change, i) => (
                <li key={i}>{changeText(change, i18n.language)}</li>
              ))}
            </ul>
          </div>
        );
      })}
    </section>
  );
}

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

  const running = data?.findIndex((v) => v.version === APP_BUILD.version);
  const badge = (index: number) =>
    running === undefined || running < 0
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
