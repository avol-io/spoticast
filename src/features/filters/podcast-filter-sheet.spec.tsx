import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { emptyCriteria } from '../../lib/filters/engine';
import { useFilters } from '../../lib/storage/filters';
import * as podcastFilter from './podcast-filter';

import PodcastFilterSheet from './podcast-filter-sheet';

describe('PodcastFilterSheet', () => {
  beforeEach(() =>
    useFilters.setState({ podcast: {}, presets: [], smartLists: [] }),
  );
  afterEach(() => vi.restoreAllMocks());

  it('applies changes live and saves them as a preset', async () => {
    render(<PodcastFilterSheet showId="s1" open onClose={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: '7 days' }));
    expect(useFilters.getState().podcast.s1).toMatchObject({ withinDays: 7 });

    await userEvent.type(screen.getByLabelText('Preset name'), 'Recent');
    await userEvent.click(
      screen.getByRole('button', { name: 'Save as preset' }),
    );
    expect(useFilters.getState().presets).toEqual([
      expect.objectContaining({
        name: 'Recent',
        criteria: expect.objectContaining({ withinDays: 7 }),
      }),
    ]);
  });

  it('applies a preset and clears the filter', async () => {
    useFilters.setState({
      presets: [
        {
          id: 'p',
          name: 'Short',
          criteria: { ...emptyCriteria, maxMinutes: 20 },
        },
      ],
    });
    render(<PodcastFilterSheet showId="s1" open onClose={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Short' }));
    expect(useFilters.getState().podcast.s1).toMatchObject({ maxMinutes: 20 });
    await userEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(useFilters.getState().podcast.s1).toBeUndefined();
  });

  it('saves the filter on Spotify and writes edits when it closes', async () => {
    const save = vi
      .spyOn(podcastFilter, 'savePodcastFilter')
      .mockReturnValue(undefined);
    const commit = vi
      .spyOn(podcastFilter, 'commitPodcastFilter')
      .mockReturnValue(undefined);
    const onClose = vi.fn();
    render(
      <PodcastFilterSheet showId="s1" showName="Show" open onClose={onClose} />,
    );
    // Nothing to save until there is a filter.
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: '7 days' }));
    expect(screen.getByText(/“Spoticast - Show”/)).toBeInTheDocument();
    await userEvent.click(
      screen.getByRole('switch', { name: /Save as playlist on Spotify/ }),
    );
    expect(save).toHaveBeenCalledWith('s1', 'Show');

    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(commit).toHaveBeenCalledWith('s1', null);
    expect(onClose).toHaveBeenCalled();
  });
});
