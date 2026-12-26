import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { VersionNotes } from './whats-new';
import { changeText } from './whats-new';

import WhatsNewPage from './whats-new-page';

vi.mock('../../lib/build-info', () => ({
  APP_BUILD: { ...__APP_BUILD__, version: 'v1.0.0-beta.2' },
  APP_TITLE: 'Spoticast',
  IS_BETA: false,
  LOGO_URL: '/logo.svg',
}));

const notes = (version: string, ...texts: string[]): VersionNotes => ({
  version,
  date: '2026-11-20T10:00:00Z',
  changes: texts.map((text, i) => ({
    type: i === 0 ? 'new' : 'fixed',
    en: text,
    it: `${text} (it)`,
  })),
});

function renderPage() {
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <WhatsNewPage />
    </QueryClientProvider>,
  );
}

function serve(body: unknown, ok = true) {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue({
    ok,
    status: ok ? 200 : 404,
    json: async () => body,
  } as Response);
}

describe('WhatsNewPage', () => {
  afterEach(() => vi.restoreAllMocks());

  it('shows the latest version, then the previous ones on request', async () => {
    serve([
      notes('v1.0.0-beta.3', 'Brand new', 'A fix'),
      notes('v1.0.0-beta.2', 'Older'),
      notes('v1.0.0-beta.1', 'Oldest'),
    ]);
    renderPage();

    const latest = await screen.findByRole('region', {
      name: 'Version v1.0.0-beta.3',
    });
    expect(within(latest).getByText('Brand new')).toBeInTheDocument();
    expect(within(latest).getByText('Fixed')).toBeInTheDocument();
    expect(within(latest).getByText('With the update')).toBeInTheDocument();
    expect(screen.queryByText('Older')).not.toBeInTheDocument();

    await userEvent.click(
      screen.getByRole('button', { name: 'Show the 2 previous versions' }),
    );
    const running = screen.getByRole('region', {
      name: 'Version v1.0.0-beta.2',
    });
    expect(within(running).getByText('Installed')).toBeInTheDocument();
    expect(screen.getByText('Oldest')).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /previous/ }),
    ).not.toBeInTheDocument();
  });

  it('marks the coming versions when the installed one has no notes', async () => {
    serve([notes('v1.0.0-beta.4', 'Newest'), notes('v1.0.0-beta.1', 'Oldest')]);
    renderPage();
    expect(await screen.findByText('With the update')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button'));
    expect(screen.getByText('Oldest')).toBeInTheDocument();
    expect(screen.getAllByText('With the update')).toHaveLength(1);
  });

  it('has no button with a single version', async () => {
    serve([notes('v1.0.0-beta.2', 'Only one')]);
    renderPage();
    expect(await screen.findByText('Only one')).toBeInTheDocument();
    expect(screen.getByText('Installed')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('offers a retry when the file cannot be loaded', async () => {
    serve(null, false);
    renderPage();
    expect(
      await screen.findByText("Couldn't load what's new."),
    ).toBeInTheDocument();

    vi.mocked(fetch).mockResolvedValue({
      ok: true,
      json: async () => [notes('v1.0.0-beta.2', 'Back online')],
    } as Response);
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Back online')).toBeInTheDocument();
  });
});

describe('changeText', () => {
  const change = { type: 'new' as const, en: 'Hello', it: 'Ciao' };

  it('picks Italian for Italian, English otherwise', () => {
    expect(changeText(change, 'it-IT')).toBe('Ciao');
    expect(changeText(change, 'en-US')).toBe('Hello');
    expect(changeText(change, 'de')).toBe('Hello');
  });
});
