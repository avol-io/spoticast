import { CLIENT_ID, load, save } from './config.mjs';

const TOKEN_URL = 'https://accounts.spotify.com/api/token';

/** Exchanges a code or a refresh token and stores the result (0600). */
export async function requestTokens(body) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    body: new URLSearchParams({ client_id: CLIENT_ID, ...body }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error = new Error(`Spotify login: ${data.error ?? res.status}`);
    error.rejected = res.status === 400 || res.status === 401;
    throw error;
  }
  const tokens = {
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? body.refresh_token,
    expiresAt: Date.now() + data.expires_in * 1000,
    scope: data.scope,
  };
  save('tokens.json', tokens);
  return tokens;
}

let refreshing = null;

/** Valid tokens, refreshed when needed; null when there are none. */
export async function currentTokens() {
  const tokens = load('tokens.json', null);
  if (!tokens) return null;
  if (tokens.expiresAt - 120_000 > Date.now()) return tokens;
  refreshing ??= requestTokens({
    grant_type: 'refresh_token',
    refresh_token: tokens.refreshToken,
  }).finally(() => (refreshing = null));
  return refreshing;
}

export async function api(path, { method = 'GET', body } = {}) {
  for (;;) {
    const { accessToken } = await currentTokens();
    const res = await fetch(
      path.startsWith('http') ? path : `https://api.spotify.com/v1${path}`,
      {
        method,
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: body && JSON.stringify(body),
      },
    );
    if (res.status === 429) {
      const seconds = Number(res.headers.get('Retry-After')) || 2;
      if (seconds > 60) throw new Error(`Rate limited for ${seconds} s`);
      await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
      continue;
    }
    if (!res.ok)
      throw new Error(`${method} ${path.split('?')[0]}: HTTP ${res.status}`);
    const text = await res.text();
    try {
      return text ? JSON.parse(text) : null;
    } catch {
      // Player commands may answer with a bare id.
      return null;
    }
  }
}
