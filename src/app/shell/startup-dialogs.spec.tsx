import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Notice } from '../../features/notices/notices';
import type { NowPlaying } from '../../features/player/playback';
import { usePlayer } from '../../features/player/player-store';
import type { VersionNotes } from '../../features/whats-new/whats-new';
import * as update from '../../lib/pwa/update';
import { useNoticesRead } from '../../lib/storage/notices';

import StartupDialogs from './startup-dialogs';

vi.mock('../../lib/build-info', () => ({
  APP_BUILD: { ...__APP_BUILD__, version: 'v1.0.0', channel: 'production' },
  APP_TITLE: 'Spoticast',
  IS_BETA: false,
  LOGO_URL: '/logo.svg',
  NOTICES_URL: '/notices/notices.json',
}));

const notice = (id: string, date: string): Notice => ({
  id,
  date,
  title: { en: `${id} title`, it: `${id} titolo` },
  body: { en: `${id} body`, it: `${id} testo` },
});

const whatsNew: VersionNotes[] = [
  {
    version: 'v1.1.0',
    changes: [{ type: 'new', en: 'Shiny feature', it: 'Funzione nuova' }],
  },
  {
    version: 'v1.0.0',
    changes: [{ type: 'fixed', en: 'Old fix', it: 'Vecchia correzione' }],
  },
];

function serve(notices: Notice[]) {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) =>
    String(input).endsWith('notices.json')
      ? new Response(JSON.stringify(notices))
      : new Response(JSON.stringify(whatsNew)),
  );
}

function renderDialogs() {
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <StartupDialogs />
    </QueryClientProvider>,
  );
}

const waiting = () =>
  update.useUpdate.setState({
    needRefresh: true,
    next: { version: 'v1.1.0' },
  });

describe('StartupDialogs', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    act(() => {
      update.resetUpdate();
      usePlayer.setState({ nowPlaying: null, localDeviceId: null });
      useNoticesRead.setState({ read: [] });
    });
  });

  it('announces a new version with its notes, once', async () => {
    serve([]);
    const apply = vi.spyOn(update, 'applyUpdate').mockResolvedValue();
    waiting();
    renderDialogs();
    expect(
      await screen.findByRole('dialog', { name: 'Spoticast v1.1.0 is ready' }),
    ).toBeInTheDocument();
    expect(await screen.findByText('Shiny feature')).toBeInTheDocument();
    expect(screen.queryByText('Old fix')).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Install now' }));
    expect(apply).toHaveBeenCalled();

    await userEvent.click(screen.getByRole('button', { name: 'Later' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(update.useUpdate.getState().prompted).toBe('v1.1.0');
  });

  it('waits while audio plays in this browser, not on another device', () => {
    serve([]);
    usePlayer.setState({
      localDeviceId: 'here',
      nowPlaying: { paused: false, deviceId: 'here' } as NowPlaying,
    });
    waiting();
    renderDialogs();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    act(() =>
      usePlayer.setState({
        nowPlaying: { paused: false, deviceId: 'speaker' } as NowPlaying,
      }),
    );
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('shows the unread notices oldest first, closed only by the button', async () => {
    serve([
      notice('second', '2026-11-28'),
      notice('first', '2026-11-20'),
      notice('seen', '2026-11-01'),
    ]);
    useNoticesRead.setState({ read: ['seen'] });
    renderDialogs();

    const dialog = await screen.findByRole('dialog', { name: 'first title' });
    expect(dialog).toHaveTextContent('first body');
    expect(dialog).toHaveTextContent('November 20, 2026');
    expect(
      screen.queryByRole('button', { name: /close|dismiss/i }),
    ).not.toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(screen.getByRole('dialog', { name: 'first title' })).toBeVisible();

    await userEvent.click(screen.getByRole('button', { name: 'Got it' }));
    expect(
      screen.getByRole('dialog', { name: 'second title' }),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Got it' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(useNoticesRead.getState().read).toEqual(['seen', 'first', 'second']);
  });

  it('shows the update first, then the notices', async () => {
    serve([notice('news', '2026-11-20')]);
    waiting();
    renderDialogs();
    await screen.findByRole('dialog', { name: 'Spoticast v1.1.0 is ready' });
    await userEvent.click(screen.getByRole('button', { name: 'Later' }));
    expect(
      await screen.findByRole('dialog', { name: 'news title' }),
    ).toBeInTheDocument();
  });

  it('forgets read ids no longer published', async () => {
    serve([notice('kept', '2026-11-20')]);
    useNoticesRead.setState({ read: ['kept', 'gone'] });
    renderDialogs();
    await vi.waitFor(() =>
      expect(useNoticesRead.getState().read).toEqual(['kept']),
    );
  });
});
