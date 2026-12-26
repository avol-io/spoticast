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

function serve(notices: Notice[], versions: VersionNotes[] = whatsNew) {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) =>
    String(input).endsWith('notices.json')
      ? new Response(JSON.stringify(notices))
      : new Response(JSON.stringify(versions)),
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

const waiting = (version = 'v1.1.0') =>
  update.useUpdate.setState({ needRefresh: true, next: { version } });

const listed = (...versions: string[]): VersionNotes[] =>
  versions.map((version) => ({
    version,
    changes: [{ type: 'new', en: `In ${version}`, it: `Nella ${version}` }],
  }));

const shown = () => screen.queryAllByText(/^In v/).map((e) => e.textContent);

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
    const apply = vi.spyOn(update, 'installPrompted').mockResolvedValue();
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
    expect(update.useUpdate.getState().seen).toBe('v1.1.0');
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

  it('lists every version not seen, also when the running one has no notes', async () => {
    serve([], listed('v1.4.0', 'v1.3.0', 'v1.2.0', 'v1.1.0', 'v0.9.0'));
    waiting('v1.3.0');
    renderDialogs();
    await screen.findByText('In v1.3.0');
    expect(shown()).toEqual(['In v1.3.0', 'In v1.2.0', 'In v1.1.0']);

    // Seen and put off: the next version shows alone.
    await userEvent.click(screen.getByRole('button', { name: 'Later' }));
    act(() => waiting('v1.4.0'));
    await screen.findByText('In v1.4.0');
    expect(shown()).toEqual(['In v1.4.0']);
  });

  it('shows once what was installed without the dialog, before the notices', async () => {
    serve(
      [notice('news', '2026-11-20')],
      listed('v1.1.0', 'v1.0.0', 'v0.9.0', 'v0.8.0'),
    );
    update.useUpdate.setState({ seen: 'v0.8.0' });
    renderDialogs();
    await screen.findByRole('dialog', { name: 'Spoticast is now v1.0.0' });
    expect(shown()).toEqual(['In v1.0.0', 'In v0.9.0']);
    expect(screen.queryByText('Install now')).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Got it' }));
    expect(update.useUpdate.getState().seen).toBe('v1.0.0');
    expect(
      await screen.findByRole('dialog', { name: 'news title' }),
    ).toBeInTheDocument();
  });

  it('skips the dialog when the installed versions have no notes', async () => {
    serve([], listed('v1.1.0', 'v0.8.0'));
    update.useUpdate.setState({ seen: 'v0.8.0' });
    renderDialogs();
    await vi.waitFor(() =>
      expect(update.useUpdate.getState().seen).toBe('v1.0.0'),
    );
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('tries again later when the notes cannot be read', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) =>
      String(input).endsWith('notices.json')
        ? new Response(JSON.stringify([notice('news', '2026-11-20')]))
        : new Response('', { status: 500 }),
    );
    update.useUpdate.setState({ seen: 'v0.8.0' });
    renderDialogs();
    await screen.findByRole('dialog', { name: 'news title' });
    expect(update.useUpdate.getState().seen).toBe('v0.8.0');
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
