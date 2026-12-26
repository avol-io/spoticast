import { QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { queryClient } from '../../lib/query/query-client';
import type { Episode } from '../../lib/spotify/types';
import * as controller from '../player/player-controller';
import { usePlayer } from '../player/player-store';
import SelectionBar from '../selection/selection-bar';
import ArchivePage from './archive-page';
import * as playlist from './archive-playlist';
import { useArchiveStore, type PendingArchive } from './archive-store';

const entry = (
  id: string,
  patch: Partial<PendingArchive> = {},
): PendingArchive => ({
  id,
  uri: `spotify:episode:${id}`,
  name: `Episode ${id}`,
  durationMs: 600_000,
  archivedAt: 0,
  attempts: 0,
  sharedAt: 1,
  ...patch,
});
const ep = (id: string) =>
  ({
    id,
    uri: `spotify:episode:${id}`,
    type: 'episode',
    name: `Episode ${id}`,
    duration_ms: 600_000,
    release_date: '2026-01-01',
    images: [],
    show: { id: 's', name: 'The Show', images: [], media_type: 'audio' },
  }) as unknown as Episode;

function renderPage() {
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <ArchivePage />
        <SelectionBar />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('ArchivePage', () => {
  beforeEach(() => {
    vi.spyOn(playlist, 'loadArchiveEpisodes').mockResolvedValue([
      ep('a'),
      ep('b'),
    ]);
    usePlayer.setState({ sdkStatus: 'ready', nowPlaying: null });
    useArchiveStore.setState({
      restored: {},
      removed: {},
      pending: {
        a: entry('a', { archivedAt: 2 }),
        b: entry('b', { attempts: 3, attemptedAt: Date.now() }),
        // Not loaded: listed by name.
        c: entry('c'),
      },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    queryClient.clear();
    act(() => {
      useArchiveStore.setState({ pending: {}, removed: {} });
      usePlayer.setState({ sdkStatus: 'idle', archiveIssue: null });
    });
  });

  it('lists what is waiting and restores an episode', async () => {
    renderPage();
    expect((await screen.findAllByText('The Show ·')).length).toBe(2);
    expect(screen.getByText(/Failed after 3 attempts/)).toBeInTheDocument();
    await userEvent.click(
      screen.getByRole('button', { name: 'Restore: Episode c' }),
    );
    expect(Object.keys(useArchiveStore.getState().pending)).toEqual(['a', 'b']);
  });

  it('archives now, giving failed episodes another chance', async () => {
    const run = vi.spyOn(controller, 'runArchiveSync').mockResolvedValue();
    renderPage();
    await userEvent.click(screen.getByRole('button', { name: 'Archive now' }));
    expect(run).toHaveBeenCalledWith({ manual: true });
    expect(useArchiveStore.getState().pending.b.attempts).toBe(0);
  });

  it('sets apart the ones Spotify does not count', async () => {
    useArchiveStore.setState((s) => ({
      pending: { ...s.pending, c: entry('c', { uncounted: true }) },
    }));
    renderPage();
    expect(screen.getByText('2 episodes waiting to sync')).toBeInTheDocument();
    expect(
      screen.getByText('1 episode archived in Spoticast only'),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(screen.getByText('3 episodes waiting to sync')).toBeInTheDocument();
  });

  it('says what is holding the archive up', () => {
    renderPage();
    expect(screen.getByRole('status')).toHaveTextContent(/Nothing is playing/);
    act(() => usePlayer.setState({ archiveIssue: 'tap' }));
    expect(screen.getByRole('status')).toHaveTextContent(/needs a tap/);
    act(() => usePlayer.setState({ archiveIssue: 'elsewhere' }));
    expect(screen.getByRole('status')).toHaveTextContent(/Another device/);
    act(() => usePlayer.setState({ sdkStatus: 'error' }));
    expect(screen.getByRole('status')).toHaveTextContent(/can’t play Spotify/);
  });

  it('restores several episodes at once', async () => {
    renderPage();
    await screen.findAllByText('The Show ·');
    await userEvent.click(screen.getByRole('button', { name: 'Select' }));
    await userEvent.click(screen.getByRole('button', { name: 'Select all' }));
    await userEvent.click(
      within(screen.getByRole('toolbar')).getByRole('button', {
        name: 'Restore',
      }),
    );
    expect(Object.keys(useArchiveStore.getState().pending)).toEqual(['c']);
  });
});
