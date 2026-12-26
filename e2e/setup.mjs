import { forget, load, save, SHOW_ID } from './config.mjs';
import { api, currentTokens } from './spotify.mjs';

/** On Spotify a playlist is deleted by no longer following it. */
async function deletePlaylists() {
  for (const { id } of load('playlists.json', []))
    await api(`/me/library?uris=spotify:playlist:${id}`, { method: 'DELETE' });
  forget('playlists.json');
}

/** Test playlists for Up Next and the archive, deleted at the end. */
export default async function setup() {
  if (!(await currentTokens()))
    throw new Error('No Spotify login: start the tests with "npm run e2e".');
  if ((await api('/me')).product !== 'premium')
    throw new Error('The Spotify player needs a Premium account.');
  if ((await api('/me/player'))?.is_playing)
    throw new Error('Spotify is playing: pause it, the tests would stop it.');

  // Left over by a run that was interrupted.
  await deletePlaylists();
  forget('profile');
  const playlists = [];
  for (const role of ['queue', 'archive']) {
    const { id } = await api('/me/playlists', {
      method: 'POST',
      body: {
        name: `Spoticast e2e ${role}`,
        description: 'Created by the Spoticast tests, safe to delete',
        public: false,
      },
    });
    playlists.push({ role, id });
    // At once, so that an interrupted run can be cleaned up.
    save('playlists.json', playlists);
  }

  const episodes = [];
  for (let offset = 0; offset < 100; offset += 50) {
    const page = await api(
      `/shows/${SHOW_ID}/episodes?market=from_token&limit=50&offset=${offset}`,
    );
    episodes.push(...page.items.filter(Boolean));
    if (!page.next) break;
  }
  save('episodes.json', episodes);
  return async () => {
    await deletePlaylists();
    forget('profile');
  };
}
