import { chromium, expect, test as base } from 'playwright/test';
import { load, ORIGIN, REMOTE_DEVICE, statePath } from './config.mjs';
import { refusal } from './guard.mjs';
import { api, currentTokens } from './spotify.mjs';

export { expect };
const DEVICE = 'e2e';
const CORS = { 'access-control-allow-origin': '*' };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The app in a real browser with the real player, and its guard. */
class App {
  episodes = load('episodes.json');
  playlists = Object.fromEntries(
    load('playlists.json').map(({ role, id }) => [role, id]),
  );
  refused = [];
  /** Ids Spotify should seem not to count as played yet, until they end. */
  unplayed = new Set();

  async open() {
    this.context = await chromium.launchPersistentContext(
      statePath('profile'),
      {
        channel: 'chromium',
        headless: true,
        serviceWorkers: 'block',
        locale: 'en-US',
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        // The licence module comes with the browser: keep it enabled.
        ignoreDefaultArgs: ['--mute-audio', '--disable-component-update'],
        args: ['--disable-dev-shm-usage'],
      },
    );
    this.page = this.context.pages()[0];
    this.page.setDefaultTimeout(10_000);
    await this.context.route(/^https:\/\/api\.spotify\.com\//, (route) =>
      this.#guard(route),
    );
    // Spotify rotates refresh tokens: only the test process holds it.
    await this.context.route(
      'https://accounts.spotify.com/api/token',
      async (route) => {
        const { accessToken, expiresAt, scope } = await currentTokens();
        await route.fulfill({
          headers: CORS,
          json: {
            access_token: accessToken,
            expires_in: Math.round((expiresAt - Date.now()) / 1000),
            scope,
          },
        });
      },
    );
    await this.page.goto(`${ORIGIN}/whats-new.json`);
  }

  async #guard(route) {
    const request = route.request();
    const url = request.url();
    if (request.method() === 'GET') {
      // The user's own playlists hold shared settings, smart playlists and
      // the real queue: the app must not even see them.
      if (new URL(url).pathname === '/v1/me/playlists')
        return route.fulfill({
          headers: CORS,
          json: { items: [], next: null, total: 0 },
        });
      const id = /\/episodes\/(\w+)/.exec(url)?.[1];
      if (!this.unplayed.delete(id)) return route.continue();
      const response = await route.fetch();
      return route.fulfill({
        response,
        json: {
          ...(await response.json()),
          resume_point: { fully_played: false, resume_position_ms: 0 },
        },
      });
    }
    let reason;
    try {
      let body = null;
      if (/\/(playlists|me)\//.test(url))
        body = JSON.parse(request.postData() ?? 'null');
      reason = await refusal(
        { method: request.method(), url, body },
        {
          episodes: new Set(this.episodes.map((ep) => ep.uri)),
          playlists: new Set(Object.values(this.playlists)),
          devices: new Set(await this.#allowedDevices(url)),
          playback: () => api('/me/player?additional_types=episode'),
        },
      );
    } catch (error) {
      reason = error.message;
    }
    if (!reason) return route.continue();
    this.refused.push(
      `${request.method()} ${new URL(url).pathname}: ${reason}`,
    );
    return route.fulfill({
      status: 403,
      headers: CORS,
      json: {
        error: { status: 403, message: `Refused by the tests: ${reason}` },
      },
    });
  }

  async #allowedDevices(url) {
    if (!url.includes('/me/player')) return [];
    const { devices } = await api('/me/player/devices');
    return devices
      .filter((d) => d.name.includes(`(${DEVICE})`) || d.name === REMOTE_DEVICE)
      .map((d) => d.id);
  }

  /** Oldest episodes, the ones already listened to first. */
  pick(count) {
    const done = (ep) => (ep.resume_point?.fully_played ? 0 : 1);
    return [...this.episodes]
      .reverse()
      .sort((a, b) => done(a) - done(b))
      .slice(0, count);
  }

  /** Starts the app afresh with these episodes in Up Next. */
  async start(queue = [], { path = '/queue', archived = [], remote } = {}) {
    await this.stop();
    await api(`/playlists/${this.playlists.archive}/items`, {
      method: 'PUT',
      body: { uris: [] },
    });
    await api(`/playlists/${this.playlists.queue}/items`, {
      method: 'PUT',
      body: { uris: queue.map((ep) => ep.uri) },
    });
    await sleep(1500);
    const tokens = { ...(await currentTokens()), refreshToken: '' };
    // From a page of the same origin without the app, which would write too.
    await this.page.goto(`${ORIGIN}/whats-new.json`);
    // A page closed at work leaves its lock on the archive.
    await this.lockArchive(null);
    await this.page.evaluate(
      async (seed) => {
        for (const { name } of await indexedDB.databases())
          indexedDB.deleteDatabase(name);
        localStorage.clear();
        for (const [key, state, version = 1] of seed)
          localStorage.setItem(
            `spoticast.${key}`,
            JSON.stringify({ state, version }),
          );
        localStorage.setItem(
          'spoticast.install-banner-dismissed-at',
          String(Date.now()),
        );
      },
      [
        ['auth', { tokens }],
        [
          'queue',
          {
            playlistId: this.playlists.queue,
            userId: null,
            kept: queue.map((ep) => ep.uri),
          },
        ],
        [
          'archive',
          {
            playlistId: this.playlists.archive,
            removed: {},
            restored: {},
            pending: Object.fromEntries(
              archived.map((ep) => [
                ep.id,
                {
                  id: ep.id,
                  uri: ep.uri,
                  name: ep.name,
                  durationMs: ep.duration_ms,
                  archivedAt: Date.now(),
                  attempts: 0,
                  // Not in the playlist: don't take it as done elsewhere.
                  sharedAt: Date.now() + 3_600_000,
                },
              ]),
            ),
          },
          2,
        ],
        [
          'settings',
          {
            deviceName: DEVICE,
            language: 'en',
            preferredDevice: remote
              ? { kind: 'remote', id: '', name: remote.name, type: remote.type }
              : { kind: 'local' },
          },
        ],
      ],
    );
    await this.page.goto(ORIGIN + path);
    await this.logged('sdk ready', { timeout: 30_000 });
    if (queue.length && path === '/queue')
      await expect(this.page.getByRole('article')).toHaveCount(queue.length);
    // Startup reads and cleanup.
    await sleep(2500);
  }

  /** Locks the archive as another device would; null: frees it. */
  async lockArchive(id) {
    const lock = id
      ? ` · lock:${id}.${(Date.now() + 5 * 60_000).toString(36)}`
      : '';
    await api(`/playlists/${this.playlists.archive}`, {
      method: 'PUT',
      body: { description: `Spoticast archive · sca1${lock}` },
    });
  }

  async archiveDescription() {
    const { description } = await api(
      `/playlists/${this.playlists.archive}?fields=description`,
    );
    return description;
  }

  row(episode) {
    return this.page.getByRole('article').filter({ hasText: episode.name });
  }

  async play(episode) {
    await this.row(episode)
      .getByRole('button', { name: /^Play: / })
      .click();
  }

  /** Play or pause in the mini player. */
  async press(name) {
    await this.page.getByRole('button', { name, exact: true }).last().click();
  }

  /** The app's diagnostics log as "area event {data}" lines. */
  async log() {
    const raw = await this.page.evaluate(() =>
      localStorage.getItem('spoticast.diag'),
    );
    return JSON.parse(raw ?? '[]').map(
      (e) => `${e.a} ${e.e} ${JSON.stringify(e.d ?? {})}`,
    );
  }

  async logged(text, options) {
    await expect
      .poll(async () => (await this.log()).some((l) => l.includes(text)), {
        message: `"${text}" in the app's log`,
        ...options,
      })
      .toBe(true);
  }

  playback() {
    return api('/me/player?additional_types=episode&market=from_token');
  }

  /** Waits until Spotify itself says `episode` is playing (or paused). */
  async expectPlayback(episode, { playing, device }) {
    await expect
      .poll(
        async () => {
          const state = await this.playback();
          return {
            episode: state?.item?.name,
            playing: !!state?.is_playing,
            ...(device && { device: state?.device.name }),
          };
        },
        { timeout: 20_000, intervals: [1000] },
      )
      .toEqual({ episode: episode.name, playing, ...(device && { device }) });
  }

  async playlist(role) {
    const { items } = await api(
      `/playlists/${this.playlists[role]}/items?additional_types=episode&market=from_token`,
    );
    return items.map(({ item }) => item?.name);
  }

  /** Pauses what the tests left playing; a device may ignore it at first. */
  async stop() {
    for (let attempt = 0; attempt < 6; attempt++) {
      const state = await this.playback();
      const ours = this.episodes.some((ep) => ep.uri === state?.item?.uri);
      if (!state?.is_playing || !ours) return;
      await api(`/me/player/pause?device_id=${state.device.id}`, {
        method: 'PUT',
      }).catch(() => undefined);
      await sleep(1500);
    }
  }

  async close() {
    await this.stop();
    await this.context.close();
  }
}

export const test = base.extend({
  app: [
    // eslint-disable-next-line no-empty-pattern
    async ({}, use) => {
      const app = new App();
      await app.open();
      try {
        await use(app);
      } finally {
        await app.close();
      }
    },
    { scope: 'worker' },
  ],
  /** On failure prints what the app logged and what the guard refused. */
  report: [
    async ({ app }, use, testInfo) => {
      app.refused = [];
      await use();
      if (testInfo.status === testInfo.expectedStatus) return;
      const log = await app.log().catch(() => ['(no log)']);
      console.log(
        [...log, ...app.refused.map((r) => `REFUSED ${r}`)].join('\n'),
      );
    },
    { auto: true },
  ],
});
