import type { InfiniteData } from '@tanstack/react-query';
import { getShowEpisodes } from '../../lib/spotify/endpoints';
import type { Paging, SimplifiedEpisode } from '../../lib/spotify/types';
import { flattenEpisodes, getOldestEpisodes } from './queries';

vi.mock('../../lib/spotify/endpoints', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/spotify/endpoints')>()),
  getShowEpisodes: vi.fn(),
}));

const fetchPage = vi.mocked(getShowEpisodes);

/** A show of `total` episodes, numbered from the newest (0). */
function serve(total: number) {
  fetchPage.mockImplementation(async (_id, offset = 0, _signal, limit = 50) => {
    const end = Math.min(total, offset + limit);
    return {
      href: '',
      items: Array.from(
        { length: Math.max(0, end - offset) },
        (_, i) => ({ id: `e${offset + i}` }) as SimplifiedEpisode,
      ),
      limit,
      next: end < total ? 'next' : null,
      offset,
      previous: null,
      total,
    };
  });
}

const ids = (page: Paging<SimplifiedEpisode>) => page.items.map((e) => e.id);

describe('getOldestEpisodes', () => {
  beforeEach(() => fetchPage.mockReset());

  it('reads the last page first, reversed', async () => {
    serve(123);
    const first = await getOldestEpisodes('s1', null, undefined, 123);
    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(fetchPage).toHaveBeenLastCalledWith('s1', 73, undefined, 50);
    expect(ids(first)[0]).toBe('e122');
    expect(ids(first).at(-1)).toBe('e73');

    const second = await getOldestEpisodes('s1', first.offset);
    expect(fetchPage).toHaveBeenLastCalledWith('s1', 23, undefined, 50);
    expect(ids(second)[0]).toBe('e72');

    const last = await getOldestEpisodes('s1', second.offset);
    expect(fetchPage).toHaveBeenLastCalledWith('s1', 0, undefined, 23);
    expect(ids(last)).toHaveLength(23);
    expect(ids(last).at(-1)).toBe('e0');
    expect(last.offset).toBe(0);
  });

  it('asks for the total when the cache does not know it', async () => {
    serve(20);
    const page = await getOldestEpisodes('s1', null);
    expect(fetchPage).toHaveBeenNthCalledWith(1, 's1', 0, undefined, 1);
    expect(fetchPage).toHaveBeenNthCalledWith(2, 's1', 0, undefined, 20);
    expect(ids(page)[0]).toBe('e19');
  });

  it('reads again when episodes came out since the cached total', async () => {
    serve(101);
    const page = await getOldestEpisodes('s1', null, undefined, 100);
    expect(fetchPage).toHaveBeenLastCalledWith('s1', 51, undefined, 50);
    expect(ids(page)[0]).toBe('e100');
  });

  it('handles a show without episodes', async () => {
    serve(0);
    const page = await getOldestEpisodes('s1', null);
    expect(page.items).toEqual([]);
    expect(page.offset).toBe(0);
  });
});

describe('flattenEpisodes', () => {
  it('drops empty slots and episodes repeated across pages', () => {
    const page = (...list: (string | null)[]) =>
      ({
        items: list.map((id) => id && { id }),
      }) as Paging<SimplifiedEpisode>;
    const data = {
      pages: [page('a', null, 'b'), page('b', 'c')],
      pageParams: [0, 50],
    } as InfiniteData<Paging<SimplifiedEpisode>>;
    expect(flattenEpisodes(data).map((e) => e.id)).toEqual(['a', 'b', 'c']);
  });
});
