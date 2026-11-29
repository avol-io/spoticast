import { useEffect } from 'react';
import { onForeground } from '../../lib/pwa/foreground';
import { getAccessToken } from '../../lib/spotify/auth';
import { syncSettings } from './settings-sync';

/** Back from the background after this long, read the shared settings. */
export const SETTINGS_RESYNC_MS = 60_000;

let lastRun = 0;

function run() {
  lastRun = Date.now();
  void getAccessToken()
    .then(syncSettings)
    .catch(() => undefined);
}

/**
 * Syncs the settings shared through the "Spoticast · Settings" playlist when
 * the app starts and when it comes back to the foreground.
 */
export function SettingsSyncRuntime() {
  useEffect(() => {
    if (!lastRun) run();
    return onForeground(() => {
      if (Date.now() - lastRun >= SETTINGS_RESYNC_MS) run();
    });
  }, []);
  return null;
}

/** Test hook: forget the last run. */
export function resetSettingsSyncRuntime() {
  lastRun = 0;
}

export default SettingsSyncRuntime;
