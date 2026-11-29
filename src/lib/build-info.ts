/** What was built and for which channel (see vite.config.mts). */
export type BuildInfo = typeof __APP_BUILD__;

export const APP_BUILD: BuildInfo = __APP_BUILD__;

/**
 * Build of the beta channel, served from beta.spoticast.it. Same source as
 * APP_BUILD.channel, but a literal at build time, so production drops the
 * beta-only code.
 */
export const IS_BETA = import.meta.env.VITE_CHANNEL === 'beta';

/** App logo of the channel (the beta one carries a "BETA" label). */
export const LOGO_URL = `${import.meta.env.BASE_URL}${IS_BETA ? 'icons-beta/' : ''}logo.svg`;

/** App name of the channel, for the window title. */
export const APP_TITLE = IS_BETA ? 'Spoticast Beta' : 'Spoticast';

/**
 * Notices published with the notices workflow, outside the app's deploys.
 * The beta reads the production file, so one file serves both channels.
 */
export const NOTICES_URL =
  import.meta.env.VITE_NOTICES_URL ||
  (IS_BETA && !import.meta.env.DEV
    ? 'https://spoticast.it/notices/notices.json'
    : `${import.meta.env.BASE_URL}notices/notices.json`);
