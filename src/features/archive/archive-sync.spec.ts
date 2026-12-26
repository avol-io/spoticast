import { ARCHIVE_RETRY_MS, type PendingArchive } from './archive-store';
import { syncNextArchived, type ArchiveSyncDeps } from './archive-sync';

const pending = (id: string, attempts = 0): PendingArchive => ({
  id,
  uri: `spotify:episode:${id}`,
  name: id,
  durationMs: 600_000,
  archivedAt: 0,
  attempts,
  sharedAt: null,
});

function deps(overrides: Partial<ArchiveSyncDeps> = {}) {
  const calls: string[] = [];
  const d: ArchiveSyncDeps = {
    pending: () => [pending('a')],
    isIdle: async () => true,
    hold: async () => 'held',
    check: async () => ({ done: false, showId: 'show' }),
    isUncountedShow: () => false,
    getVolume: async () => 0.8,
    setVolume: async (v) => void calls.push(`volume ${v}`),
    playSilently: async (uri, pos) => void calls.push(`play ${uri} @${pos}`),
    playToEnd: async () => {
      calls.push('wait');
      return true;
    },
    markUncounted: (id) => void calls.push(`uncounted ${id}`),
    pause: async () => void calls.push('pause'),
    verify: async () => true,
    markSynced: (id) => void calls.push(`synced ${id}`),
    markAttempt: (id, { ended }) =>
      void calls.push(`attempt ${id} ${ended ? 'ended' : 'cut'}`),
    aborted: () => false,
    setSyncing: (e) => void calls.push(`syncing ${e?.id ?? null}`),
    blocked: () => false,
    isEpisodeError: () => true,
    ...overrides,
  };
  return { d, calls };
}

describe('syncNextArchived', () => {
  it('does nothing without pending episodes', async () => {
    const { d, calls } = deps({ pending: () => [] });
    expect(await syncNextArchived(d)).toBe('idle');
    expect(calls).toEqual([]);
  });

  it('only marks as synced what Spotify completed meanwhile', async () => {
    const { d, calls } = deps({ check: async () => ({ done: true }) });
    expect(await syncNextArchived(d)).toBe('synced');
    expect(calls).toEqual(['synced a']);
  });

  it('waits while something is playing', async () => {
    const { d, calls } = deps({ isIdle: async () => false });
    expect(await syncNextArchived(d)).toBe('busy');
    expect(calls).toEqual([]);
  });

  it('plays nothing while another device has the archive', async () => {
    const { d, calls } = deps({ hold: async () => 'elsewhere' });
    expect(await syncNextArchived(d)).toBe('elsewhere');
    expect(calls).toEqual([]);
  });

  it('retries later when the lock cannot be read', async () => {
    const { d, calls } = deps({ hold: () => Promise.reject(new Error()) });
    expect(await syncNextArchived(d)).toBe('unavailable');
    expect(calls).toEqual([]);
  });

  it('picks the episode after taking the lock', async () => {
    let list = [pending('a'), pending('b')];
    const { d, calls } = deps({
      pending: () => list,
      hold: async () => {
        // Another device had completed it.
        list = [pending('b')];
        return 'acquired';
      },
    });
    expect(await syncNextArchived(d)).toBe('synced');
    expect(calls).toContain('synced b');
    expect(calls).not.toContain('syncing a');
  });

  it('gives way to playback started while taking the lock', async () => {
    let idle = true;
    const { d, calls } = deps({
      isIdle: async () => idle,
      hold: async () => {
        idle = false;
        return 'acquired';
      },
    });
    expect(await syncNextArchived(d)).toBe('busy');
    expect(calls).toEqual([]);
  });

  it('plays the tail silently, then restores the volume', async () => {
    const { d, calls } = deps();
    expect(await syncNextArchived(d)).toBe('synced');
    expect(calls).toEqual([
      'syncing a',
      'volume 0',
      'play spotify:episode:a @597000',
      'wait',
      'pause',
      'volume 0.8',
      'syncing null',
      'synced a',
    ]);
  });

  it('counts a failed attempt when Spotify does not confirm', async () => {
    const { d, calls } = deps({ verify: async () => false });
    expect(await syncNextArchived(d)).toBe('retry');
    expect(calls.at(-1)).toBe('attempt a ended');
  });

  it('counts an attempt and restores the volume when playback fails', async () => {
    const { d, calls } = deps({
      playSilently: async () => {
        throw new Error('403');
      },
      verify: async () => false,
    });
    expect(await syncNextArchived(d)).toBe('retry');
    expect(calls).toContain('volume 0.8');
  });

  it('leaves alone the shows Spotify does not count', async () => {
    const { d, calls } = deps({ isUncountedShow: (id) => id === 'show' });
    expect(await syncNextArchived(d)).toBe('skipped');
    expect(calls).toEqual(['uncounted a']);
    const left = deps({
      pending: () => [{ ...pending('a'), uncounted: true }],
    });
    expect(await syncNextArchived(left.d)).toBe('idle');
  });

  it('leaves the player and the volume to the user when aborted', async () => {
    let acted = false;
    const { d, calls } = deps({
      aborted: () => acted,
      playToEnd: async () => (acted = true),
    });
    expect(await syncNextArchived(d)).toBe('aborted');
    expect(calls).not.toContain('pause');
    expect(calls).not.toContain('volume 0.8');
    expect(calls).toContain('syncing null');
  });

  it('does not touch the player when the user presses play during the checks', async () => {
    const { d, calls } = deps({ aborted: () => true });
    expect(await syncNextArchived(d)).toBe('aborted');
    expect(calls).toEqual([]);
  });

  it.each([
    ['blocked', { blocked: () => true }],
    [
      'unavailable',
      {
        isEpisodeError: () => false,
        playSilently: async () => {
          throw new Error('offline');
        },
      },
    ],
    [
      'unavailable',
      {
        verify: async () => {
          throw new Error('offline');
        },
      },
    ],
  ])('does not count %s against the episode', async (result, overrides) => {
    const { d, calls } = deps(overrides);
    expect(await syncNextArchived(d)).toBe(result);
    expect(calls).not.toContain('attempt a ended');
    expect(calls).toContain('volume 0.8');
  });

  it('rests episodes that ran out of attempts, then tries again', async () => {
    const failed = (attemptedAt?: number) => ({
      ...pending('a', 3),
      attemptedAt,
    });
    const resting = deps({ pending: () => [failed(Date.now() - 1000)] });
    expect(await syncNextArchived(resting.d)).toBe('idle');
    const rested = deps({
      pending: () => [failed(Date.now() - ARCHIVE_RETRY_MS - 1)],
    });
    expect(await syncNextArchived(rested.d)).toBe('synced');
    // Given up for good by older versions.
    const old = deps({ pending: () => [failed()] });
    expect(await syncNextArchived(old.d)).toBe('synced');
  });
});
