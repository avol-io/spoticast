import { RefreshCw } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import Sheet from '../../app/ui/sheet';
import { APP_BUILD, LOGO_URL } from '../../lib/build-info';
import {
  installPrompted,
  markSeen,
  markUpdatePrompted,
  useUpdate,
} from '../../lib/pwa/update';
import { VersionCard } from './version-notes';
import { unseenVersions, useWhatsNew, type VersionNotes } from './whats-new';

/** Notes of one or more versions over the whole screen. */
function NotesDialog({
  title,
  intro,
  versions,
  onClose,
  children,
}: {
  title: string;
  intro: string;
  /** Undefined while loading. */
  versions?: VersionNotes[];
  onClose: () => void;
  /** Buttons at the bottom. */
  children: ReactNode;
}) {
  return (
    <Sheet open onClose={onClose} label={title} variant="full">
      <div className="flex min-h-full flex-col">
        <div className="pt-safe-edge mx-auto flex w-full max-w-2xl flex-1 flex-col gap-4 px-4 pb-4">
          <header className="flex flex-col items-center gap-3 pt-6 text-center">
            <img src={LOGO_URL} alt="" className="size-16" />
            <h2 className="text-2xl font-bold">{title}</h2>
            <p className="text-sm text-fg-muted">{intro}</p>
          </header>
          {versions ? (
            versions.map((notes) => (
              <VersionCard key={notes.version} notes={notes} />
            ))
          ) : (
            <div
              aria-busy="true"
              className="h-48 animate-pulse rounded-2xl bg-surface"
            />
          )}
        </div>
        <div className="pb-safe sticky bottom-0 border-t border-black/10 bg-bg/90 backdrop-blur-md">
          <div className="mx-auto flex w-full max-w-2xl flex-col gap-2 px-4 py-3">
            {children}
          </div>
        </div>
      </div>
    </Sheet>
  );
}

/**
 * First announcement of a waiting version: the notes of every version not
 * seen yet, with "Install now". "Later" leaves the small banner for the next
 * times.
 */
export function UpdateDialog() {
  const { t } = useTranslation();
  const version = useUpdate((s) => s.next?.version);
  const seen = useUpdate((s) => s.seen);
  const { data, isFetchedAfterMount, isPaused } = useWhatsNew({ fresh: true });
  const ready = isFetchedAfterMount || isPaused;

  return (
    <NotesDialog
      title={t('update.dialogTitle', { version })}
      intro={t('update.dialogIntro')}
      versions={
        ready ? unseenVersions(data ?? [], seen, version ?? '') : undefined
      }
      onClose={markUpdatePrompted}
    >
      <button
        type="button"
        onClick={() => void installPrompted()}
        className="flex items-center justify-center gap-2 rounded-full bg-brand px-4 py-3 font-semibold text-brand-fg"
      >
        <RefreshCw className="size-4" aria-hidden />
        {t('update.installNow')}
      </button>
      <button
        type="button"
        onClick={markUpdatePrompted}
        className="rounded-full px-4 py-2 text-sm font-semibold text-fg-muted hover:text-fg"
      >
        {t('update.later')}
      </button>
    </NotesDialog>
  );
}

/**
 * Notes of the versions installed without the dialog above: a waiting
 * version also starts by itself when the app is closed and opened again.
 */
export function UpdatedDialog({ versions }: { versions: VersionNotes[] }) {
  const { t } = useTranslation();
  const { version } = APP_BUILD;
  const close = () => markSeen(version);

  return (
    <NotesDialog
      title={t('update.updatedTitle', { version })}
      intro={t('update.updatedIntro')}
      versions={versions}
      onClose={close}
    >
      <button
        type="button"
        onClick={close}
        className="rounded-full bg-brand px-4 py-3 font-semibold text-brand-fg"
      >
        {t('notices.gotIt')}
      </button>
    </NotesDialog>
  );
}

export default UpdateDialog;
