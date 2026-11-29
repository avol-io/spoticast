import { useEffect } from 'react';
import NoticeDialog from '../../features/notices/notice-dialog';
import { pendingNotices, useNotices } from '../../features/notices/notices';
import {
  selectPlayingHere,
  usePlayer,
} from '../../features/player/player-store';
import UpdateDialog from '../../features/whats-new/update-dialog';
import { APP_BUILD } from '../../lib/build-info';
import { diag } from '../../lib/diagnostics/log';
import { selectUpdatePrompt, useUpdate } from '../../lib/pwa/update';
import { useNoticesRead } from '../../lib/storage/notices';

/**
 * Dialogs the app opens by itself, one at a time: the first announcement of
 * a new version, then the unread notices. Installing reloads the page, so
 * the update waits while audio plays in this browser (not for another
 * device); notices don't reload and show anyway.
 */
export function StartupDialogs() {
  const promptUpdate = useUpdate(selectUpdatePrompt);
  const version = useUpdate((s) => s.next?.version);
  const playingHere = usePlayer(selectPlayingHere);
  const { data: notices } = useNotices();
  const read = useNoticesRead((s) => s.read);
  const markRead = useNoticesRead((s) => s.markRead);
  const prune = useNoticesRead((s) => s.prune);

  useEffect(() => {
    if (notices) prune(notices.map((n) => n.id));
  }, [notices, prune]);

  const showUpdate = promptUpdate && !playingHere;
  const notice = showUpdate
    ? undefined
    : notices && pendingNotices(notices, read, APP_BUILD.channel)[0];

  useEffect(() => {
    if (showUpdate) diag('ui', 'updateDialog', { version });
  }, [showUpdate, version]);
  const noticeId = notice?.id;
  useEffect(() => {
    if (noticeId) diag('notices', 'shown', { id: noticeId });
  }, [noticeId]);

  if (showUpdate) return <UpdateDialog />;
  if (!notice) return null;
  return (
    <NoticeDialog
      key={notice.id}
      notice={notice}
      onRead={() => {
        diag('notices', 'read', { id: notice.id });
        markRead(notice.id);
      }}
    />
  );
}

export default StartupDialogs;
