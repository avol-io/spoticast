import { expect, test } from './app.mjs';
import { api } from './spotify.mjs';

// Silent completion is off (SILENT_COMPLETION in archive-sync.ts): turn these
// two on again with it, on an episode not listened to yet. With one already
// played the first passes even if Spotify counts nothing.
test.skip('completes an archived episode without touching the paused one', async ({
  app,
}) => {
  const [paused, archived] = app.pick(2);
  // It may be listened to already: Spotify seems not to know at first.
  app.unplayed.add(archived.id);
  await app.start([paused], { archived: [archived] });
  await app.play(paused);
  await app.expectPlayback(paused, { playing: true });
  // Further in, where loading it back used to start it.
  const { device } = await app.playback();
  await api(`/me/player/seek?position_ms=600000&device_id=${device.id}`, {
    method: 'PUT',
  });
  await new Promise((resolve) => setTimeout(resolve, 2500));
  await app.press('Pause');

  await app.logged('archive silent sync {"result":"synced"}', {
    timeout: 60_000,
  });
  const { resume_point } = await api(
    `/episodes/${archived.id}?market=from_token`,
  );
  expect(resume_point.fully_played).toBe(true);
  await app.logged('archive lock released', { timeout: 15_000 });
  expect(await app.archiveDescription()).toBe('Spoticast archive · sca1');
  expect((await app.playback())?.is_playing ?? false).toBe(false);

  await app.press('Play');
  await app.expectPlayback(paused, { playing: true });
  const state = await app.playback();
  expect(state.progress_ms).toBeGreaterThan(595_000);
  expect(state.device.volume_percent).toBe(100);
});

test.skip('leaves the archive to the device at work on it', async ({ app }) => {
  const [archived] = app.pick(1);
  app.unplayed.add(archived.id);
  await app.start([], { archived: [archived] });
  await app.lockArchive('otherdev');
  await app.logged('archive silent sync {"result":"elsewhere"}', {
    timeout: 45_000,
  });
  expect(await app.log()).not.toContainEqual(
    expect.stringContaining('silent sync start'),
  );
  expect(await app.archiveDescription()).toContain('lock:otherdev.');
  await app.lockArchive(null);
});

for (const wait of [0, 500, 2500])
  test(`undoes archiving after ${wait} ms`, async ({ app }) => {
    const episode = app.episodes.find((ep) => !ep.resume_point?.fully_played);
    test.skip(!episode, 'Every recent episode is listened to');
    await app.start([episode]);
    // Not here: only the write to the shared playlist matters.
    const { page } = app;
    const { x, y, height } = await app.row(episode).boundingBox();
    const touch = await app.context.newCDPSession(page);
    const send = (type, touchPoints) =>
      touch.send('Input.dispatchTouchEvent', { type, touchPoints });
    const row = y + height / 2;
    await send('touchStart', [{ x: x + 200, y: row }]);
    for (let left = x + 190; left > x - 60; left -= 15)
      await send('touchMove', [{ x: left, y: row }]);
    await send('touchEnd', []);
    await page
      .getByRole('button', { name: 'Archive', exact: true })
      .first()
      .click();
    await page.waitForTimeout(wait);
    await page.getByRole('button', { name: 'Undo' }).click();
    await page.waitForTimeout(3000);
    expect(await app.playlist('archive')).toEqual([]);
  });
