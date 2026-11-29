import { RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import Sheet from '../../app/ui/sheet';
import { LOGO_URL } from '../../lib/build-info';
import {
  applyUpdate,
  markUpdatePrompted,
  useUpdate,
} from '../../lib/pwa/update';
import { runningIndex, VersionCard } from './version-notes';
import { useWhatsNew } from './whats-new';

/**
 * First announcement of a waiting version: its notes over the whole screen,
 * with "Install now". "Later" leaves the small banner for the next times.
 */
export function UpdateDialog() {
  const { t } = useTranslation();
  const version = useUpdate((s) => s.next?.version);
  const { data } = useWhatsNew();

  // The deployed file lists the waiting version(s) above the running one.
  const running = data ? runningIndex(data) : -1;
  const coming = data?.slice(0, running < 0 ? 1 : running) ?? [];

  return (
    <Sheet
      open
      onClose={markUpdatePrompted}
      label={t('update.dialogTitle', { version })}
      variant="full"
    >
      <div className="flex min-h-full flex-col">
        <div className="pt-safe-edge mx-auto flex w-full max-w-2xl flex-1 flex-col gap-4 px-4 pb-4">
          <header className="flex flex-col items-center gap-3 pt-6 text-center">
            <img src={LOGO_URL} alt="" className="size-16" />
            <h2 className="text-2xl font-bold">
              {t('update.dialogTitle', { version })}
            </h2>
            <p className="text-sm text-fg-muted">{t('update.dialogIntro')}</p>
          </header>
          {coming.map((notes) => (
            <VersionCard
              key={notes.version}
              notes={notes}
              badge={t('whatsNew.withUpdate')}
            />
          ))}
        </div>
        <div className="pb-safe sticky bottom-0 border-t border-black/10 bg-bg/90 backdrop-blur-md">
          <div className="mx-auto flex w-full max-w-2xl flex-col gap-2 px-4 py-3">
            <button
              type="button"
              onClick={() => void applyUpdate()}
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
          </div>
        </div>
      </div>
    </Sheet>
  );
}

export default UpdateDialog;
