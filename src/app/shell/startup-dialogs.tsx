import { useEffect } from 'react';
import NoticeDialog from '../../features/notices/notice-dialog';
import { pendingNotices, useNotices } from '../../features/notices/notices';
import {
  selectPlayingHere,
  usePlayer,
} from '../../features/player/player-store';
import {
  UpdateDialog,
  UpdatedDialog,
} from '../../features/whats-new/update-dialog';
import {
  compareVersions,
  unseenVersions,
  useWhatsNew,
} from '../../features/whats-new/whats-new';
import { APP_BUILD } from '../../lib/build-info';
import { diag } from '../../lib/diagnostics/log';
import { markSeen, selectUpdatePrompt, useUpdate } from '../../lib/pwa/update';
import { useNoticesRead } from '../../lib/storage/notices';

/**
 * Notes of the versions that were installed without showing them. `loading`
 * until it is known whether there are any; offline it is left for later.
 */
function useMissedNotes() {
  const seen = useUpdate((s) => s.seen);
  const behind = (compareVersions(seen, APP_BUILD.version) ?? 0) < 0;
  const { data, isFetchedAfterMount, isPaused, isError } = useWhatsNew({
    fresh: true,
    enabled: behind,
  });
  const loaded = behind && isFetchedAfterMount && !isError;
  const missed =
    loaded && data ? unseenVersions(data, seen, APP_BUILD.version) : [];
  const nothingMissed = loaded && missed.length === 0;

  useEffect(() => {
    if (nothingMissed) markSeen(APP_BUILD.version);
  }, [nothingMissed]);

  return { missed, loading: behind && !isFetchedAfterMount && !isPaused };
}

/**
 * Dialogs the app opens by itself, one at a time: the first announcement of
 * a new version, the notes of versions installed without it, then the unread
 * notices. Installing reloads the page, so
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

  const { missed, loading } = useMissedNotes();
  const showUpdate = promptUpdate && !playingHere;
  const showUpdated = !showUpdate && missed.length > 0;
  const notice =
    showUpdate || showUpdated || loading
      ? undefined
      : notices && pendingNotices(notices, read, APP_BUILD.channel)[0];

  useEffect(() => {
    if (showUpdate) diag('ui', 'updateDialog', { version });
  }, [showUpdate, version]);
  useEffect(() => {
    if (showUpdated)
      diag('ui', 'updatedDialog', { version: APP_BUILD.version });
  }, [showUpdated]);
  const noticeId = notice?.id;
  useEffect(() => {
    if (noticeId) diag('notices', 'shown', { id: noticeId });
  }, [noticeId]);

  if (showUpdate) return <UpdateDialog />;
  if (showUpdated) return <UpdatedDialog versions={missed} />;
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
