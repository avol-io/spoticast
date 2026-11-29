import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { libraryKeys } from '../library/queries';
import { useArchiveStore } from '../archive/archive-store';
import { useFilters } from '../../lib/storage/filters';
import { emptyCriteria } from '../../lib/filters/engine';
import { useLibraryPrefs } from '../../lib/storage/library-prefs';

import PodcastPage from './podcast-page';

const episode = (id: string, played: boolean) => ({
  id,
  name: `Episode ${id}`,
  duration_ms: 600_000,
  release_date: '2024-01-01',
  images: [],
  resume_point: { fully_played: played, resume_position_ms: 0 },
});

function renderPage(url = '/podcast/s1') {
  const qc = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  });
  const show = {
    id: 's1',
    uri: 'spotify:show:s1',
    name: 'Tech Talk',
    images: [],
    media_type: 'audio',
    total_episodes: 3,
    external_urls: { spotify: '' },
  };
  qc.setQueryData(libraryKeys.savedShows, [{ added_at: '', show }]);
  qc.setQueryData(libraryKeys.show('s1'), show);
  qc.setQueryData(libraryKeys.latestEpisodes('s1'), {
    items: [episode('1', false), episode('2', true), episode('3', false)],
    next: null,
    offset: 0,
    limit: 50,
  });
  qc.setQueryData(libraryKeys.oldestEpisodes('s1'), {
    pages: [
      {
        items: [episode('3', false), episode('2', true), episode('1', false)],
        next: null,
        offset: 0,
        limit: 3,
      },
    ],
    pageParams: [null],
  });
  const router = createMemoryRouter(
    [{ path: '/podcast/:showId', element: <PodcastPage /> }],
    {
      initialEntries: [url],
    },
  );
  render(
    <QueryClientProvider client={qc}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

describe('PodcastPage', () => {
  it('lists unplayed episodes and switches to archived ones', async () => {
    renderPage();
    expect(
      screen.getByRole('heading', { level: 1, name: 'Tech Talk' }),
    ).toBeInTheDocument();
    const panel = screen.getByRole('tabpanel');
    expect(within(panel).getByText('Episode 1')).toBeInTheDocument();
    expect(within(panel).queryByText('Episode 2')).not.toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /to listen\s*2/i })).toHaveAttribute(
      'aria-selected',
      'true',
    );

    await userEvent.click(screen.getByRole('tab', { name: /archived\s*1/i }));
    expect(
      within(screen.getByRole('tabpanel')).getByText('Episode 2'),
    ).toBeInTheDocument();
  });

  it('opens on the archived tab from the URL', () => {
    renderPage('/podcast/s1?tab=archived');
    expect(screen.getByRole('tab', { name: /archived/i })).toHaveAttribute(
      'aria-selected',
      'true',
    );
  });

  it('moves manually archived episodes to the Archived tab', () => {
    useArchiveStore.setState({
      pending: {
        '3': {
          id: '3',
          uri: 'u',
          name: 'Episode 3',
          durationMs: 1,
          archivedAt: 0,
          attempts: 0,
          sharedAt: null,
        },
      },
    });
    renderPage('/podcast/s1?tab=archived');
    const panel = screen.getByRole('tabpanel');
    expect(within(panel).getByText('Episode 3')).toBeInTheDocument();
    expect(within(panel).getByText('Archived')).toBeInTheDocument();
    useArchiveStore.setState({ pending: {} });
  });

  it('applies the saved filter of the podcast and can clear it', async () => {
    useFilters.setState({
      podcast: { s1: { ...emptyCriteria, text: 'Episode 3' } },
    });
    renderPage();
    expect(screen.getByRole('tab', { name: /filtered\s*1/i })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    const panel = screen.getByRole('tabpanel');
    expect(within(panel).getByText('Episode 3')).toBeInTheDocument();
    expect(within(panel).queryByText('Episode 1')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Filter' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    // The other tabs ignore the filter.
    await userEvent.click(screen.getByRole('tab', { name: /to listen/i }));
    expect(
      within(screen.getByRole('tabpanel')).getByText('Episode 1'),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: /filtered/i }));

    await userEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(screen.queryByRole('tab', { name: /filtered/i })).toBeNull();
    expect(
      within(screen.getByRole('tabpanel')).getByText('Episode 1'),
    ).toBeInTheDocument();
    expect(useFilters.getState().podcast.s1).toBeUndefined();
  });

  it('lists the episodes from the oldest and remembers it per podcast', async () => {
    renderPage();
    const titles = () =>
      within(screen.getByRole('tabpanel'))
        .getAllByText(/^Episode \d$/)
        .map((node) => node.textContent);
    expect(titles()).toEqual(['Episode 1', 'Episode 3']);

    await userEvent.click(screen.getByRole('button', { name: 'Order' }));
    await userEvent.click(
      screen.getByRole('menuitemradio', { name: 'Oldest first' }),
    );
    expect(titles()).toEqual(['Episode 3', 'Episode 1']);
    expect(useLibraryPrefs.getState().episodeSort).toEqual({ s1: 'oldest' });
    expect(screen.getByRole('button', { name: 'Order' })).toHaveClass(
      'bg-accent/20',
    );

    await userEvent.click(screen.getByRole('button', { name: 'Order' }));
    await userEvent.click(
      screen.getByRole('menuitemradio', { name: 'Newest first' }),
    );
    expect(titles()).toEqual(['Episode 1', 'Episode 3']);
    expect(useLibraryPrefs.getState().episodeSort).toEqual({});
  });
});
