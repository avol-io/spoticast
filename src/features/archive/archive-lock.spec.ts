import * as endpoints from '../../lib/spotify/endpoints';
import type { SimplifiedPlaylist } from '../../lib/spotify/types';
import {
  decodeLock,
  describeLock,
  holdArchiveLock,
  isArchiveLockedElsewhere,
  LOCK_MS,
  releaseArchiveLock,
  withTabLock,
} from './archive-lock';
import {
  ARCHIVE_DESCRIPTION,
  resetArchivePlaylistCache,
} from './archive-playlist';
import { useArchiveStore } from './archive-store';

const NOW = 1_800_000_000_000;
const other = (until = NOW + LOCK_MS) => describeLock({ id: 'other', until });

describe('archive lock', () => {
  let description: string;
  let write: ReturnType<typeof vi.fn>;
  const holder = () => decodeLock(description)?.id;

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    resetArchivePlaylistCache();
    useArchiveStore.setState({ playlistId: 'arc', lockId: 'me' });
    description = ARCHIVE_DESCRIPTION;
    vi.spyOn(endpoints, 'libraryContains').mockResolvedValue([true]);
    vi.spyOn(endpoints, 'getPlaylist').mockImplementation(
      async () => ({ description }) as SimplifiedPlaylist,
    );
    write = vi
      .spyOn(endpoints, 'updatePlaylistDetails')
      .mockImplementation(async (_id, details) => {
        description = details.description ?? '';
      }) as never;
  });

  afterEach(async () => {
    await releaseArchiveLock();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const hold = async () => {
    const result = holdArchiveLock();
    await vi.advanceTimersByTimeAsync(6000);
    return result;
  };

  it('ignores expired locks and those of a wrong clock', () => {
    expect(decodeLock(ARCHIVE_DESCRIPTION, NOW)).toBeNull();
    expect(decodeLock(null, NOW)).toBeNull();
    expect(decodeLock(other(), NOW)).toEqual({
      id: 'other',
      until: NOW + LOCK_MS,
    });
    expect(decodeLock(other(NOW), NOW)).toBeNull();
    expect(decodeLock(other(NOW + 3_600_000), NOW)).toBeNull();
  });

  it('takes a free lock, keeps it and frees it', async () => {
    expect(await hold()).toBe('acquired');
    expect(holder()).toBe('me');
    expect(await hold()).toBe('held');
    expect(write).toHaveBeenCalledTimes(1);
    await releaseArchiveLock();
    expect(description).toBe(ARCHIVE_DESCRIPTION);
  });

  it('waits for the other device until its lock expires', async () => {
    description = other();
    expect(await hold()).toBe('elsewhere');
    expect(await isArchiveLockedElsewhere()).toBe(true);
    expect(write).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(LOCK_MS);
    expect(await hold()).toBe('acquired');
  });

  it('leaves it to the last of two that found it free', async () => {
    const result = holdArchiveLock();
    await vi.advanceTimersByTimeAsync(1000);
    description = other();
    await vi.advanceTimersByTimeAsync(5000);
    expect(await result).toBe('elsewhere');
    await releaseArchiveLock();
    expect(holder()).toBe('other');
  });

  it('goes on when Spotify does not show the write', async () => {
    write.mockResolvedValue(undefined);
    expect(await hold()).toBe('acquired');
  });

  it('renews it while working', async () => {
    await hold();
    await vi.advanceTimersByTimeAsync(LOCK_MS / 2);
    expect(await hold()).toBe('held');
    expect(write).toHaveBeenCalledTimes(2);
    expect(decodeLock(description)?.until).toBeGreaterThan(
      Date.now() + LOCK_MS - 10_000,
    );
  });

  it('stops when it lost the lock, and leaves it alone', async () => {
    await hold();
    description = other(Date.now() + LOCK_MS);
    expect(await hold()).toBe('elsewhere');
    await releaseArchiveLock();
    expect(holder()).toBe('other');
  });

  it('takes back its own lock after a reload', async () => {
    description = describeLock({ id: 'me', until: NOW + LOCK_MS });
    expect(await hold()).toBe('acquired');
  });

  describe('between tabs', () => {
    afterEach(() => Reflect.deleteProperty(navigator, 'locks'));
    const locks = (request: unknown) =>
      Object.defineProperty(navigator, 'locks', {
        configurable: true,
        value: { request },
      });

    it('runs with the lock, and without support for it', async () => {
      const run = vi.fn(async () => undefined);
      expect(await withTabLock(run)).toBe(true);
      locks((_n: string, _o: unknown, cb: () => unknown) => cb());
      expect(await withTabLock(run)).toBe(true);
      expect(run).toHaveBeenCalledTimes(2);
    });

    it('gives up while another tab is at work', async () => {
      locks(
        (_n: string, { signal }: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) =>
            signal.addEventListener('abort', () => reject(signal.reason)),
          ),
      );
      const run = vi.fn(async () => undefined);
      const result = withTabLock(run);
      await vi.advanceTimersByTimeAsync(2000);
      expect(await result).toBe(false);
      expect(run).not.toHaveBeenCalled();
    });
  });
});
