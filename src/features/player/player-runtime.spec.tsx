import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, waitFor } from '@testing-library/react';
import * as archive from '../archive/archive-playlist';
import { SILENT_COMPLETION } from '../archive/archive-sync';
import { useArchiveStore } from '../archive/archive-store';
import { usePlayer } from './player-store';
import * as controller from './player-controller';
import * as queue from '../queue/queue';

import PlayerRuntime from './player-runtime';

describe('PlayerRuntime', () => {
  afterEach(() => vi.restoreAllMocks());

  it('starts the player, polling, the archive and the queue playlist once', async () => {
    const init = vi.spyOn(controller, 'initPlayer').mockResolvedValue();
    const stop = vi.fn();
    vi.spyOn(controller, 'startPolling').mockReturnValue(stop);
    const stopWatching = vi.fn();
    vi.spyOn(controller, 'watchQueue').mockReturnValue(stopWatching);
    const ensure = vi
      .spyOn(queue, 'ensureQueuePlaylist')
      .mockResolvedValue('pl');
    vi.spyOn(queue, 'pruneFinishedFromQueue').mockResolvedValue();
    const sync = vi.spyOn(archive, 'syncArchive').mockResolvedValue();
    const { unmount } = render(
      <QueryClientProvider client={new QueryClient()}>
        <PlayerRuntime />
      </QueryClientProvider>,
    );
    expect(init).toHaveBeenCalledTimes(1);
    expect(sync).toHaveBeenCalledTimes(1);
    // The archive comes first, so pruning Up Next sees it.
    await waitFor(() => expect(ensure).toHaveBeenCalledTimes(1));
    unmount();
    expect(stop).toHaveBeenCalled();
    expect(stopWatching).toHaveBeenCalled();
  });

  it('plays nothing to complete the archive', () => {
    vi.useFakeTimers();
    vi.spyOn(controller, 'initPlayer').mockResolvedValue();
    vi.spyOn(controller, 'startPolling').mockReturnValue(vi.fn());
    vi.spyOn(controller, 'watchQueue').mockReturnValue(vi.fn());
    vi.spyOn(archive, 'syncArchive').mockReturnValue(
      new Promise(() => undefined),
    );
    const run = vi.spyOn(controller, 'runArchiveSync').mockResolvedValue();
    usePlayer.setState({ sdkStatus: 'ready' });
    useArchiveStore.setState({
      pending: {
        a: {
          id: 'a',
          uri: 'spotify:episode:a',
          name: 'A',
          durationMs: 1,
          archivedAt: 0,
          attempts: 0,
          sharedAt: 1,
        },
      },
    });
    const { unmount } = render(
      <QueryClientProvider client={new QueryClient()}>
        <PlayerRuntime />
      </QueryClientProvider>,
    );
    vi.advanceTimersByTime(120_000);
    expect(SILENT_COMPLETION).toBe(false);
    expect(run).not.toHaveBeenCalled();
    unmount();
    useArchiveStore.setState({ pending: {} });
    usePlayer.setState({ sdkStatus: 'idle' });
    vi.useRealTimers();
  });
});
