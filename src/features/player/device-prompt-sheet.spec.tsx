import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as endpoints from '../../lib/spotify/endpoints';
import type { Device } from '../../lib/spotify/types';
import * as controller from './player-controller';
import { usePlayer } from './player-store';

import DevicePromptSheet from './device-prompt-sheet';

const device = (id: string, type: string) =>
  ({ id, type, name: id, is_active: false, is_restricted: false }) as Device;

const renderSheet = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <DevicePromptSheet />
    </QueryClientProvider>,
  );

describe('DevicePromptSheet', () => {
  beforeEach(() => {
    usePlayer.setState({
      devicePrompt: true,
      localDeviceId: 'web',
      sdkStatus: 'error',
      sdkError: 'player.sdkError',
      sdkErrorDetail: 'boom',
    });
    vi.spyOn(endpoints, 'getDevices').mockResolvedValue([
      device('web', 'Computer'),
      device('Phone', 'Smartphone'),
    ]);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    usePlayer.setState({
      devicePrompt: false,
      localDeviceId: undefined,
      sdkStatus: 'idle',
      sdkError: undefined,
      sdkErrorDetail: undefined,
    });
  });

  it('stays closed until Play asks', () => {
    usePlayer.setState({ devicePrompt: false });
    renderSheet();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('lists other devices with the reason, and answers with the pick', async () => {
    const answer = vi
      .spyOn(controller, 'answerDevicePrompt')
      .mockImplementation(() => undefined);
    renderSheet();
    expect(screen.getByText('Player error: boom')).toBeInTheDocument();
    await userEvent.click(await screen.findByRole('button', { name: /Phone/ }));
    expect(answer).toHaveBeenCalledWith({ kind: 'device', id: 'Phone' });
    expect(screen.queryByRole('button', { name: /^web/ })).toBeNull();
  });

  it('offers the Spotify app and cancel', async () => {
    const answer = vi
      .spyOn(controller, 'answerDevicePrompt')
      .mockImplementation(() => undefined);
    renderSheet();
    await userEvent.click(
      screen.getByRole('button', { name: 'Open in Spotify' }),
    );
    expect(answer).toHaveBeenCalledWith({ kind: 'spotify' });
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(answer).toHaveBeenLastCalledWith(null);
  });
});
