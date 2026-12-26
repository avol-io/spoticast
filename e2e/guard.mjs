/**
 * The tests run on a real account. Every write to the Web API goes through
 * here and is refused unless it touches only the test podcast, the test
 * playlists and the allowed devices.
 */
const SDK_PATHS =
  /^\/(track-playback\/v1\/devices(\/[\w-]+(\/(state|state_conflict|volume))?)?|widevine-license\/v1\/audio\/license|melody\/v1\/msg\/batch)$/;
const PLAYER_COMMANDS = [
  '/me/player',
  '/me/player/play',
  '/me/player/pause',
  '/me/player/seek',
  '/me/player/next',
];

/**
 * @param request { method, url, body }
 * @param rules { episodes: Set<uri>, playlists: Set<id>, devices: Set<id>,
 *   playback: () => Promise<PlaybackState | null> }
 * @returns null when allowed, else the reason
 */
export async function refusal({ method, url, body }, rules) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(method)) return null;
  const { pathname, searchParams } = new URL(url);
  const path = pathname.replace(/^\/v1/, '');
  const testEpisodes = (uris) =>
    Array.isArray(uris) && uris.every((uri) => rules.episodes.has(uri));
  const testPlaylist = (uri) =>
    rules.playlists.has(/^spotify:playlist:(\w+)$/.exec(uri ?? '')?.[1]);

  // This browser's player: registering itself, audio licence, telemetry.
  if (SDK_PATHS.test(path)) return null;

  if (path === '/me/library')
    return (searchParams.get('uris') ?? '').split(',').every(testPlaylist)
      ? null
      : 'library: not a test playlist';

  const playlist = /^\/playlists\/(\w+)(\/items)?$/.exec(path);
  if (playlist) {
    const [, id, items] = playlist;
    if (!rules.playlists.has(id)) return 'not a test playlist';
    if (!items) return method === 'PUT' ? null : 'unexpected playlist write';
    if (method === 'DELETE') return body?.items ? null : 'nothing to remove';
    if (method === 'PUT' && Number.isInteger(body?.range_start) && !body.uris)
      return null;
    return testEpisodes(body?.uris) ? null : 'episodes of another podcast';
  }

  if (PLAYER_COMMANDS.includes(path)) {
    if (path === '/me/player' && body?.device_ids?.length !== 1)
      return 'one device only';
    const device =
      path === '/me/player'
        ? body.device_ids[0]
        : searchParams.get('device_id');
    if (!rules.devices.has(device)) return 'device not allowed';
    if (path === '/me/player/play' && (body?.uris || body?.context_uri)) {
      if (body.uris && !testEpisodes(body.uris)) return 'another episode';
      if (body.context_uri && !testPlaylist(body.context_uri))
        return 'another playlist';
      if (body.offset && !testEpisodes([body.offset.uri]))
        return 'another episode';
      return null;
    }
    const now = await rules.playback();
    return now?.item && rules.episodes.has(now.item.uri)
      ? null
      : 'what is loaded is not a test episode';
  }
  return 'unknown write';
}
