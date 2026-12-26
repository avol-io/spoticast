import { refusal } from '../e2e/guard.mjs';

const OK = 'spotify:episode:ok';
const OTHER = 'spotify:episode:other';
const rules = (loaded = OK) => ({
  episodes: new Set([OK]),
  playlists: new Set(['TEST']),
  devices: new Set(['here']),
  playback: async () => (loaded ? { item: { uri: loaded } } : null),
});
const check = (method, path, body, loaded) =>
  refusal(
    { method, url: `https://api.spotify.com/v1${path}`, body },
    rules(loaded),
  );

describe('guard of the real player tests', () => {
  it.each([
    ['GET', '/me/player'],
    ['POST', '/playlists/TEST/items', { uris: [OK] }],
    ['DELETE', '/playlists/TEST/items', { items: [{ uri: OK }] }],
    ['PUT', '/playlists/TEST/items', { range_start: 0, insert_before: 2 }],
    ['PUT', '/me/library?uris=spotify:playlist:TEST'],
    [
      'PUT',
      '/me/player/play?device_id=here',
      { context_uri: 'spotify:playlist:TEST', offset: { uri: OK } },
    ],
    ['PUT', '/me/player/pause?device_id=here'],
    ['POST', '/track-playback/v1/devices', {}],
  ])('allows %s %s', async (method, path, body) => {
    expect(await check(method, path, body)).toBeNull();
  });

  it.each([
    ['POST', '/playlists/REAL/items', { uris: [OK] }],
    ['DELETE', '/playlists/REAL/items', { items: [{ uri: OK }] }],
    ['PUT', '/playlists/REAL', { description: '' }],
    ['PUT', '/playlists/TEST/items', { uris: [OK, OTHER] }],
    ['DELETE', '/me/library?uris=spotify:show:followed'],
    ['PUT', '/me/library?uris=spotify:playlist:TEST,spotify:show:x'],
    ['DELETE', '/me/library'],
    ['POST', '/me/playlists', { name: 'x' }],
    ['PUT', '/me/player/play?device_id=here', { uris: [OTHER] }],
    [
      'PUT',
      '/me/player/play?device_id=here',
      { context_uri: 'spotify:playlist:REAL', offset: { uri: OK } },
    ],
    ['PUT', '/me/player/play?device_id=phone', { uris: [OK] }],
    ['PUT', '/me/player/play', { uris: [OK] }],
    ['PUT', '/me/player', { device_ids: ['phone'], play: true }],
    ['PUT', '/me/player/volume?device_id=here'],
    ['POST', '/track-playback/v1/other', {}],
  ])('refuses %s %s', async (method, path, body) => {
    expect(await check(method, path, body)).toEqual(expect.any(String));
  });

  it('does not touch what the user has loaded', async () => {
    expect(
      await check('PUT', '/me/player/pause?device_id=here', null, OTHER),
    ).toEqual(expect.any(String));
    expect(
      await check('PUT', '/me/player/play?device_id=here', null, ''),
    ).toEqual(expect.any(String));
  });
});
