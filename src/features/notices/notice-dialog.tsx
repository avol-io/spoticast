import { Megaphone } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import Sheet from '../../app/ui/sheet';
import { localized, type Notice } from './notices';

// Only the button closes it: Escape and the backdrop do nothing.
const ignore = () => undefined;

/** A notice to read: title, date and text, closed by marking it as read. */
export function NoticeDialog({
  notice,
  onRead,
}: {
  notice: Notice;
  onRead: () => void;
}) {
  const { t, i18n } = useTranslation();
  const title = localized(notice.title, i18n.language);
  const date = new Intl.DateTimeFormat(i18n.language, {
    dateStyle: 'long',
  }).format(new Date(notice.date));

  return (
    <Sheet open onClose={ignore} label={title} variant="card">
      <article className="flex flex-col gap-4 p-5">
        <header className="flex items-start gap-3">
          <span className="grid size-10 shrink-0 place-items-center rounded-full bg-surface-3">
            <Megaphone className="size-5" aria-hidden />
          </span>
          <div className="flex flex-col gap-0.5">
            <h2 className="text-lg font-bold">{title}</h2>
            <p className="text-sm text-fg-muted">
              <time dateTime={notice.date}>{date}</time>
            </p>
          </div>
        </header>
        <p className="whitespace-pre-line">
          {localized(notice.body, i18n.language)}
        </p>
        <button
          type="button"
          onClick={onRead}
          className="rounded-full bg-brand px-4 py-3 font-semibold text-brand-fg"
        >
          {t('notices.gotIt')}
        </button>
      </article>
    </Sheet>
  );
}

export default NoticeDialog;
