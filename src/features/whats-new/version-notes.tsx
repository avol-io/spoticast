import { Sparkles, Wrench, Zap } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { APP_BUILD } from '../../lib/build-info';
import {
  changeText,
  compareVersions,
  type ChangeType,
  type VersionNotes,
} from './whats-new';

const TYPES: { type: ChangeType; icon: ReactNode }[] = [
  { type: 'new', icon: <Sparkles className="size-4" aria-hidden /> },
  { type: 'improved', icon: <Zap className="size-4" aria-hidden /> },
  { type: 'fixed', icon: <Wrench className="size-4" aria-hidden /> },
];

export function VersionCard({ notes }: { notes: VersionNotes }) {
  const { t, i18n } = useTranslation();
  const badge = useVersionBadge(notes.version);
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

/** Whether a version is the running one or comes with the update. */
function useVersionBadge(version: string): string | undefined {
  const { t } = useTranslation();
  if (version === APP_BUILD.version) return t('whatsNew.installed');
  return (compareVersions(version, APP_BUILD.version) ?? 0) > 0
    ? t('whatsNew.withUpdate')
    : undefined;
}
