import { render, screen } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';

import AppShell from './app-shell';

vi.mock('../../features/filters/smart-playlists-runtime', () => ({
  default: () => null,
}));
vi.mock('../../features/player/player-runtime', () => ({
  default: () => null,
}));
vi.mock('../../features/player/mini-player', () => ({
  default: () => null,
}));
vi.mock('./startup-dialogs', () => ({
  default: () => null,
}));

describe('AppShell', () => {
  it('renders the routed page inside both navigations', () => {
    const router = createMemoryRouter([
      {
        element: <AppShell />,
        children: [{ index: true, element: <p>Home content</p> }],
      },
    ]);
    render(<RouterProvider router={router} />);
    expect(screen.getByText('Home content')).toBeInTheDocument();
    expect(screen.getAllByRole('navigation')).toHaveLength(2);
  });
});
