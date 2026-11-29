import {
  fetchNotices,
  localized,
  pendingNotices,
  type Notice,
} from './notices';

const notice = (id: string, extra: Partial<Notice> = {}): Notice => ({
  id,
  date: '2026-11-20',
  title: { en: `${id} title`, it: `${id} titolo` },
  body: { en: `${id} body`, it: `${id} testo` },
  ...extra,
});

describe('notices', () => {
  afterEach(() => vi.restoreAllMocks());

  it('keeps the unread ones of the channel, not expired, oldest first', () => {
    const now = Date.parse('2026-11-29T12:00:00Z');
    const list = [
      notice('newer', { date: '2026-11-28' }),
      notice('read'),
      notice('beta-only', { channels: ['beta'] }),
      notice('expired', { until: '2026-11-29' }),
      notice('valid', { date: '2026-11-01', until: '2026-11-30' }),
    ];
    expect(
      pendingNotices(list, ['read'], 'production', now).map((n) => n.id),
    ).toEqual(['valid', 'newer']);
    expect(
      pendingNotices(list, ['read'], 'beta', now).map((n) => n.id),
    ).toEqual(['valid', 'beta-only', 'newer']);
  });

  it('reads the file and skips malformed entries', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(
          JSON.stringify([
            notice('ok'),
            { id: 'no-body', date: '2026-11-20', title: { en: 'x', it: 'x' } },
            notice('bad-date', { date: 'soon' }),
          ]),
        ),
      );
    expect((await fetchNotices()).map((n) => n.id)).toEqual(['ok']);
    expect(fetchMock).toHaveBeenCalledWith('/notices/notices.json', {
      cache: 'no-cache',
    });
  });

  it('fails on an unreadable file', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('', { status: 404 }),
    );
    await expect(fetchNotices()).rejects.toThrow(/404/);
  });

  it('picks the text in the UI language', () => {
    expect(localized({ en: 'Hi', it: 'Ciao' }, 'it-IT')).toBe('Ciao');
    expect(localized({ en: 'Hi', it: 'Ciao' }, 'fr')).toBe('Hi');
  });
});
