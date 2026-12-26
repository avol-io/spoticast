import { expect, test } from './app.mjs';
import { REMOTE_DEVICE } from './config.mjs';
import { api } from './spotify.mjs';

const position = async (app) => (await app.playback()).progress_ms / 1000;

test('plays, pauses and resumes where it was', async ({ app }) => {
  const [a, b] = app.pick(2);
  await app.start([a, b]);
  await app.play(a);
  await app.expectPlayback(a, { playing: true });
  await app.press('Pause');
  await app.expectPlayback(a, { playing: false });
  const paused = await position(app);
  await app.press('Play');
  await app.expectPlayback(a, { playing: true });
  expect(Math.abs((await position(app)) - paused)).toBeLessThan(15);
});

test('starts the chosen episode right after the queue changed', async ({
  app,
}) => {
  const episodes = app.pick(3);
  await app.start(episodes);
  // Always the one at the bottom: every start moves it to the head.
  for (const episode of [...episodes].reverse()) {
    await app.play(episode);
    await app.expectPlayback(episode, { playing: true });
  }
  expect(await app.playlist('queue')).toHaveLength(3);
});

test('keeps Up Next when an episode fails to play', async ({ app }) => {
  const [a, b, c] = app.pick(3);
  await app.start([a, b, c]);
  const licence = /widevine-license/;
  const refuse = (route) => route.fulfill({ status: 403, json: {} });
  await app.context.route(licence, refuse);
  try {
    await app.play(a);
    await app.logged('player failed, held');
    await expect
      .poll(async () => !!(await app.playback())?.is_playing, {
        timeout: 20_000,
        intervals: [1500],
      })
      .toBe(false);
  } finally {
    await app.context.unroute(licence, refuse);
  }
  expect(await app.playlist('queue')).toEqual([a.name, b.name, c.name]);
  await app.press('Play');
  await app.expectPlayback(a, { playing: true });
});

test('moves to another device and back', async ({ app }) => {
  test.skip(!REMOTE_DEVICE, 'Set E2E_DEVICE to the name of a Connect device');
  const { devices } = await api('/me/player/devices');
  const remote = devices.find((d) => d.name === REMOTE_DEVICE);
  test.skip(!remote, `${REMOTE_DEVICE} is not available`);
  const [a, b] = app.pick(2);
  await app.start([a, b]);
  await app.play(a);
  await app.expectPlayback(a, { playing: true });

  const move = async (name) => {
    await app.page.getByRole('button', { name: /^Playback device/ }).click();
    await app.page.getByRole('dialog').getByRole('button', { name }).click();
  };
  await move(REMOTE_DEVICE);
  await app.expectPlayback(a, { playing: true, device: REMOTE_DEVICE });
  await expect(
    app.page.getByRole('button', { name: `Playback device: ${REMOTE_DEVICE}` }),
  ).toBeVisible();
  await app.press('Pause');
  await app.expectPlayback(a, { playing: false });
  await app.press('Play');
  await app.expectPlayback(a, { playing: true, device: REMOTE_DEVICE });
  await move(/This browser/);
  await app.expectPlayback(a, { playing: true, device: 'Spoticast (e2e)' });
});
