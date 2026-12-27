import i18n from '../../i18n';
import { queryClient } from '../../lib/query/query-client';
import { getAccessToken } from '../../lib/spotify/auth';
import { SpotifyApiError } from '../../lib/spotify/client';
import {
  getDevices,
  getEpisode,
  getPlaybackState,
  pausePlayback,
  seekPlayback,
  skipToNext,
  startPlayback,
  transferPlayback,
} from '../../lib/spotify/endpoints';
import type { Episode } from '../../lib/spotify/types';
import { usePositions } from '../../lib/storage/positions';
import { useSettings } from '../../lib/storage/settings';
import { toast } from '../../lib/storage/toasts';
import { libraryKeys } from '../library/queries';
import {
  ensureQueuePlaylist,
  moveToHead,
  playlistUri,
  prependToQueue,
  queueKey,
  pruneFinishedFromQueue,
  queuePlayable,
  queueSettled,
  removeFromQueue,
  removeManyFromQueue,
  type QueueData,
} from '../queue/queue';
import { queueDrift, upcoming } from '../queue/queue-sync';
import {
  currentPosition,
  END_MARGIN_MS,
  findPreferredDevice,
  finishedEpisode,
  fromApiState,
  fromSdkState,
  pickSpotifyAppDevice,
  type NowPlaying,
} from './playback';
import { usePlayer } from './player-store';
import {
  holdArchiveLock,
  isArchiveLockedElsewhere,
  LOCK_MS,
  releaseArchiveLock,
  withTabLock,
} from '../archive/archive-lock';
import { syncArchive } from '../archive/archive-playlist';
import {
  isResting,
  MAX_UNCOUNTED_OF_SHOW,
  useArchiveStore,
} from '../archive/archive-store';
import {
  syncNextArchived,
  TAIL_MS,
  type ArchiveSyncDeps,
} from '../archive/archive-sync';
import {
  diag,
  type DiagData,
  shortDevice,
  shortId,
  shortName,
} from '../../lib/diagnostics/log';
import { loadPlaybackSdk } from './sdk';
import { localDeviceName } from '../../lib/device-name';

let player: Spotify.Player | null = null;
let lastFinished: { uri: string; at: number } | null = null;

// Archive sync (see features/archive): while it silently plays an episode
// tail, SDK events must not reach the UI; any user command takes over.
let archiveSyncing = false;
let userActed = false;
let userActedAt = 0;
/** Volume to go back to: set while a silent sync keeps the player at 0. */
let mutedVolume: number | null = null;
/** The browser won't start audio before the next tap. */
let autoplayBlocked = false;

/**
 * `nowPlaying` shows an episode this browser doesn't have loaded: a silent
 * archive sync replaced it, or it failed to play. What the player holds
 * instead stays out of the UI, and Play loads the shown episode again.
 * (Loading it back at once would start it: the SDK ignores a pause while it
 * is still loading.)
 */
let parked: {
  /** What the player holds instead. */
  uri: string | null;
  /** Until then nothing this browser reports counts (see holdFailed). */
  holdUntil: number;
} | null = null;

/**
 * The last episode completed silently. Spotify goes on reporting it as
 * loaded, under this browser's old device id after a reload: it is not what
 * the user was listening to.
 */
const SILENT_KEY = 'spoticast.silent-episode';

function rememberSilent(uri: string | null) {
  try {
    if (uri) localStorage.setItem(SILENT_KEY, uri);
    else localStorage.removeItem(SILENT_KEY);
  } catch {
    // Storage unavailable: it may show up once after a reload.
  }
}

function isSilentLeftover(next: NowPlaying | null): boolean {
  if (!next?.paused || usePlayer.getState().nowPlaying) return false;
  try {
    return localStorage.getItem(SILENT_KEY) === next.uri;
  } catch {
    return false;
  }
}

function userAction() {
  userActed = true;
  userActedAt = Date.now();
  // At once, whatever the command does next. `mutedVolume` stays set: the
  // volume is sent again with the user's episode (see `setNowPlaying`).
  if (mutedVolume !== null) void player?.setVolume(mutedVolume);
  if (archiveSyncing) {
    diag('archive', 'silent sync interrupted');
    archiveSyncing = false;
  }
}

/** A start of `uri` was asked for: its events count from now on. */
function unpark(uri: string) {
  // Something of the user plays from now on, wherever it is.
  rememberSilent(null);
  if (!parked) return;
  parked = parked.uri === uri ? null : { ...parked, holdUntil: 0 };
}

/** True for states about what sits in the player behind a parked episode. */
function isParkedNoise(next: NowPlaying | null): boolean {
  if (!parked) return false;
  if (!next) return true;
  if (!next.isLocal) return next.paused;
  if (Date.now() < parked.holdUntil) {
    parked = { ...parked, uri: next.uri };
    return true;
  }
  return next.uri === parked.uri;
}

/**
 * Pauses this browser for good: the SDK ignores a pause while it loads, so
 * check until it stays paused. Gives up as soon as `active` turns false.
 * Resolves to false when it wouldn't stop.
 */
async function pauseHere(
  active: () => boolean,
  { settleMs = 0, timeoutMs = 8_000 } = {},
): Promise<boolean> {
  const startedAt = Date.now();
  let quietSince: number | null = null;
  while (Date.now() - startedAt < timeoutMs) {
    if (!active()) return true;
    const state = await player?.getCurrentState().catch(() => null);
    if (!active()) return true;
    const quiet = !state || (state.paused && !state.loading);
    if (!quiet) await player?.pause();
    quietSince = quiet ? (quietSince ?? Date.now()) : null;
    if (quietSince !== null && Date.now() - quietSince >= settleMs) return true;
    await sleep(200);
  }
  return false;
}

/** The SDK jumps to the next episode after a failure: ignore it this long. */
const FAILURE_HOLD_MS = 10_000;

/**
 * An episode failed to play here. The SDK skips to the next one, which may
 * fail too, and so on: stop there and keep the episode, instead of taking
 * every skip for a listened episode and emptying Up Next.
 */
function holdFailed(message: string) {
  const np = usePlayer.getState().nowPlaying;
  if (parked && Date.now() < parked.holdUntil) return;
  toast(i18n.t('player.sdkError', { message }), { tone: 'error' });
  if (np && !np.isLocal) return;
  diag('player', 'failed, held', { ep: shortId(np?.uri) });
  parked = { uri: null, holdUntil: Date.now() + FAILURE_HOLD_MS };
  if (np) patchNowPlaying({ paused: true, positionMs: currentPosition(np) });
  const holding = () => (parked?.holdUntil ?? 0) > Date.now();
  void pauseHere(holding, { settleMs: 1_500, timeoutMs: 3_000 }).then(
    (stopped) => {
      // After a failure the SDK may play on, deaf to pause: start it afresh.
      if (!stopped && holding()) void reconnectSdk();
    },
  );
}

// --- State ------------------------------------------------------------------

/** What plays, compact, for the diagnostics log. */
const npLog = (np: NowPlaying | null) =>
  np
    ? {
        ep: shortId(np.uri),
        name: shortName(np.name),
        paused: np.paused,
        pos: Math.round(np.positionMs / 1000),
        device: shortDevice(np.deviceId),
        local: np.isLocal,
        upNext: inUpNext(np),
      }
    : { ep: null };

const errorLog = (error: unknown) =>
  error instanceof SpotifyApiError
    ? { status: error.status, reason: error.reason, message: error.message }
    : error instanceof Error
      ? { name: error.name, message: error.message }
      : { message: String(error) };

function onEpisodeFinished(uri: string) {
  // The SDK event and the API poll can both report the same ending.
  if (lastFinished?.uri === uri && Date.now() - lastFinished.at < 60_000)
    return;
  lastFinished = { uri, at: Date.now() };
  diag('player', 'finished', { ep: shortId(uri) });
  usePositions.getState().forget(uri);
  void removeFromQueue(uri, { silent: true }).catch(() => undefined);
  // Resume points changed: refresh badges and lists.
  void queryClient.invalidateQueries({ queryKey: libraryKeys.episodes() });
}

/** Remembers where an episode is, for its next start (see startPosition). */
function savePosition(np: NowPlaying | null, now = Date.now()) {
  if (np?.type !== 'episode') return;
  usePositions.getState().remember(np.uri, currentPosition(np, now));
}

/** Remembers where playback is: the app may not run again until reopened. */
export function savePlaybackPosition() {
  savePosition(usePlayer.getState().nowPlaying);
}

export function setNowPlaying(
  next: NowPlaying | null,
  source: 'sdk' | 'api' = 'api',
) {
  if (archiveSyncing || isParkedNoise(next) || isSilentLeftover(next)) return;
  parked = null;
  if (mutedVolume !== null) {
    void player?.setVolume(mutedVolume);
    mutedVolume = null;
  }
  const prev = usePlayer.getState().nowPlaying;
  if (prev && prev.uri !== next?.uri) savePosition(prev, next?.updatedAt);
  if (next?.paused) savePosition(next);
  if (
    prev?.uri !== next?.uri ||
    prev?.paused !== next?.paused ||
    prev?.deviceId !== next?.deviceId ||
    prev?.isLocal !== next?.isLocal ||
    prev?.contextUri !== next?.contextUri
  )
    diag('player', 'state', { src: source, ...npLog(next) });
  usePlayer.setState({ nowPlaying: next });
  const finished = finishedEpisode(prev, next);
  if (finished) onEpisodeFinished(finished);
  if (prev && next && prev.uri !== next.uri && inUpNext(next)) {
    // The device moved on by itself (end, or skipped in another app): the
    // episode it left is done with. A start of ours keeps it queued.
    const ours = next.uri === expectedStart;
    diag('player', 'moved on', {
      from: shortId(prev.uri),
      to: shortId(next.uri),
      ours,
    });
    if (ours) expectedStart = null;
    else if (inUpNext(prev))
      void removeFromQueue(prev.uri, { silent: true }).catch(() => undefined);
    onUpNextTransition(prev.uri);
  }
}

function patchNowPlaying(patch: Partial<NowPlaying>) {
  const np = usePlayer.getState().nowPlaying;
  if (!np) return;
  const next = { ...np, ...patch, updatedAt: Date.now() };
  usePlayer.setState({ nowPlaying: next });
  if (next.paused) savePosition(next);
}

// --- Errors -----------------------------------------------------------------

function reportPlaybackError(error: unknown) {
  if (error instanceof SpotifyApiError) {
    if (error.status === 403 && error.reason === 'PREMIUM_REQUIRED') {
      toast(i18n.t('player.premiumRequired'), { tone: 'error' });
      return;
    }
    if (error.status === 404) {
      toast(i18n.t('player.noDevice'), { tone: 'error' });
      return;
    }
  }
  toast(i18n.t('errors.generic'), { tone: 'error' });
}

async function guarded(action: () => Promise<void>) {
  try {
    await action();
  } catch (error) {
    diag('cmd', 'failed', errorLog(error));
    reportPlaybackError(error);
  } finally {
    schedulePoll(1500);
  }
}

// --- SDK --------------------------------------------------------------------

export async function initPlayer() {
  if (player || usePlayer.getState().sdkStatus === 'loading') return;
  usePlayer.setState({ sdkStatus: 'loading' });
  diag('sdk', 'init');
  try {
    await loadPlaybackSdk();
  } catch (error) {
    diag('sdk', 'load failed', errorLog(error));
    usePlayer.setState({ sdkStatus: 'unavailable' });
    return;
  }

  // Fixed for the session: a new name applies at the next start.
  const name = localDeviceName(useSettings.getState().deviceName);
  usePlayer.setState({ localDeviceName: name });
  const instance = new window.Spotify.Player({
    name,
    getOAuthToken: (cb) => void getAccessToken().then(cb, () => undefined),
    volume: 1,
  });
  player = instance;

  instance.addListener('ready', ({ device_id }) => {
    diag('sdk', 'ready', { device: shortDevice(device_id) });
    usePlayer.setState({ sdkStatus: 'ready', localDeviceId: device_id });
    // First run: this browser is the default device.
    const settings = useSettings.getState();
    if (!settings.preferredDevice)
      settings.setPreferredDevice({ kind: 'local' });
  });
  instance.addListener('not_ready', ({ device_id }) => {
    diag('sdk', 'not ready', { device: shortDevice(device_id) });
    usePlayer.setState({ sdkStatus: 'loading' });
    // This browser left Spotify Connect: ask where playback is.
    // (A parked episode isn't loaded anywhere: it stays where it was.)
    if (usePlayer.getState().nowPlaying?.isLocal && !parked) {
      patchNowPlaying({ isLocal: false });
      schedulePoll(0);
    }
  });
  instance.addListener('player_state_changed', (state) => {
    const { localDeviceId, nowPlaying } = usePlayer.getState();
    if (state && localDeviceId) {
      setNowPlaying(fromSdkState(state, localDeviceId, name), 'sdk');
    } else if (nowPlaying?.isLocal) {
      diag('sdk', 'state lost', { hasState: !!state });
      // Playback left this browser: find out where it went.
      schedulePoll(500);
    }
  });
  instance.addListener('account_error', (e) => {
    diag('sdk', 'account error', { message: e.message });
    usePlayer.setState({
      sdkStatus: 'error',
      sdkError: 'player.premiumRequired',
      sdkErrorDetail: e.message,
    });
  });
  instance.addListener('initialization_error', (e) => {
    diag('sdk', 'initialization error', { message: e.message });
    usePlayer.setState({
      sdkStatus: 'unavailable',
      sdkError: 'player.sdkError',
      sdkErrorDetail: e.message,
    });
  });
  instance.addListener('authentication_error', (e) => {
    diag('sdk', 'authentication error', { message: e.message });
    usePlayer.setState({
      sdkStatus: 'error',
      sdkError: 'player.sdkError',
      sdkErrorDetail: e.message,
    });
  });
  instance.addListener('playback_error', (e) => {
    diag('sdk', 'playback error', { message: e.message });
    // While completing an archived episode it only means a failed attempt.
    if (!archiveSyncing) holdFailed(e.message);
  });
  instance.addListener('autoplay_failed', () => {
    diag('sdk', 'autoplay failed', { archiveSyncing });
    if (!archiveSyncing) return;
    autoplayBlocked = true;
    // Any tap lets audio start from then on.
    document.addEventListener(
      'click',
      () => {
        void player?.activateElement();
        autoplayBlocked = false;
        usePlayer.setState({ archiveIssue: null });
      },
      { once: true },
    );
  });

  await instance.connect();
}

let reconnecting: Promise<string | undefined> | null = null;

/** Resolves with `pick(state)` once defined, or undefined on timeout. */
function waitForPlayer<T>(
  pick: (state: ReturnType<typeof usePlayer.getState>) => T | undefined,
  timeoutMs: number,
): Promise<T | undefined> {
  return new Promise((resolve) => {
    const check = () => {
      const value = pick(usePlayer.getState());
      if (value === undefined) return false;
      clearTimeout(timer);
      unsubscribe();
      resolve(value);
      return true;
    };
    const timer = setTimeout(() => {
      unsubscribe();
      resolve(undefined);
    }, timeoutMs);
    const unsubscribe = usePlayer.subscribe(() => void check());
    check();
  });
}

/** Resolves with the SDK device id once ready, or undefined on timeout. */
const waitForSdkReady = (timeoutMs: number) =>
  waitForPlayer(
    (s) => (s.sdkStatus === 'ready' ? s.localDeviceId : undefined),
    timeoutMs,
  );

/**
 * Connects this browser's player to Spotify again (iOS drops it in the
 * background without telling): it comes back with a new device id.
 */
export function reconnectSdk(): Promise<string | undefined> {
  if (!player) return Promise.resolve(undefined);
  const sdk = player;
  reconnecting ??= (async () => {
    diag('sdk', 'reconnect', {
      device: shortDevice(usePlayer.getState().localDeviceId),
    });
    usePlayer.setState({ sdkStatus: 'loading', localDeviceId: undefined });
    sdk.disconnect();
    const ready = waitForSdkReady(10_000);
    await sdk.connect();
    const id = await ready;
    diag('sdk', id ? 'reconnected' : 'reconnect timed out', {
      device: shortDevice(id),
    });
    return id;
  })().finally(() => {
    reconnecting = null;
  });
  return reconnecting;
}

/** True when Spotify still lists this browser's player. */
async function sdkRegistered(): Promise<boolean> {
  const { localDeviceId, sdkStatus } = usePlayer.getState();
  if (!player || sdkStatus !== 'ready' || !localDeviceId) {
    diag('sdk', 'registered', { result: false, sdkStatus });
    return false;
  }
  if (await player.getCurrentState().catch(() => null)) {
    diag('sdk', 'registered', { result: true, via: 'sdk state' });
    return true;
  }
  const devices = await getDevices().catch(() => null);
  // Can't tell (offline): leave it alone.
  const result = !devices || devices.some((d) => d.id === localDeviceId);
  diag('sdk', 'registered', {
    result,
    via: devices ? 'devices' : 'offline',
    devices: devices?.length,
  });
  return result;
}

/**
 * Runs a command on `deviceId`. When Spotify no longer knows that device
 * (404), it reconnects this browser if it was the one lost and tries once
 * more on the preferred device. It never picks another device by itself:
 * for a command of the user (`interactive`) it asks, otherwise it fails.
 */
async function onLiveDevice(
  deviceId: string | undefined,
  run: (deviceId: string | undefined) => Promise<void>,
  { interactive = false }: { interactive?: boolean } = {},
): Promise<void> {
  try {
    await run(deviceId);
  } catch (error) {
    if (!(error instanceof SpotifyApiError && error.status === 404))
      throw error;
    const devices = await getDevices();
    const { localDeviceId } = usePlayer.getState();
    const localLost = !devices.some((d) => d.id === localDeviceId);
    diag('cmd', 'device not found', {
      device: shortDevice(deviceId),
      devices: devices.length,
      localLost,
    });
    if (player && localLost) await reconnectSdk();
    const preferred = findPreferredDevice(
      useSettings.getState().preferredDevice ?? { kind: 'local' },
      devices.filter((d) => d.id !== deviceId),
      usePlayer.getState().localDeviceId,
    );
    if (preferred && preferred !== deviceId) {
      diag('cmd', 'retry', { device: shortDevice(preferred) });
      await run(preferred);
      return;
    }
    if (!interactive) {
      diag('cmd', 'no device to retry on');
      throw error;
    }
    const choice = await askForDevice('lost');
    if (choice?.kind === 'device') {
      diag('cmd', 'retry', { device: shortDevice(choice.id), picked: true });
      await run(choice.id);
    } else if (choice?.kind === 'spotify') {
      continueInSpotifyApp(await ensureQueuePlaylist());
    }
  }
}

// --- Polling (other devices) -------------------------------------------------

let pollTimer: ReturnType<typeof setTimeout> | undefined;

/** Moving to another device, Spotify first says nothing plays at all. */
const MAX_EMPTY_POLLS = 3;
let emptyPolls = 0;
/**
 * A transfer or a start of ours on another device that Spotify doesn't
 * report yet: until it does, or for this long, it still tells the old state.
 */
const CONFIRM_MS = 10_000;
let transferring: { deviceId?: string; uri?: string; until: number } | null =
  null;
/**
 * A pause sent to another device. One that has just received the episode is
 * still loading and may ignore it: it is sent again until it shows.
 */
const PAUSE_CONFIRM_MS = 6_000;
let pausing: { uri: string; askedAt: number; until: number } | null = null;

/** True while `next` still plays what was asked to pause (asks again). */
function pauseIgnored(next: NowPlaying | null): boolean {
  if (!pausing) return false;
  const { uri, askedAt, until } = pausing;
  if (
    !next ||
    next.paused ||
    next.isLocal ||
    next.uri !== uri ||
    userActedAt !== askedAt ||
    Date.now() > until
  ) {
    pausing = null;
    return false;
  }
  diag('cmd', 'pause again', { device: shortDevice(next.deviceId) });
  // Refused when it paused in the meantime.
  void pausePlayback(next.deviceId ?? undefined).catch(() => undefined);
  return true;
}

const confirmed = (next: NowPlaying | null) =>
  !!next &&
  (!transferring?.deviceId || next.deviceId === transferring.deviceId) &&
  (!transferring?.uri || next.uri === transferring.uri);

async function poll() {
  const { nowPlaying } = usePlayer.getState();
  // The SDK pushes local state while it plays, if it is still connected.
  const sdkState =
    nowPlaying?.isLocal && player
      ? await player.getCurrentState().catch(() => null)
      : null;
  if (!(sdkState && !nowPlaying?.paused)) {
    try {
      const state = await getPlaybackState();
      const next = fromApiState(state, usePlayer.getState().localDeviceId);
      if (transferring && Date.now() < transferring.until) {
        if (!confirmed(next)) return schedulePoll(1000);
      } else if (
        !next &&
        usePlayer.getState().nowPlaying &&
        emptyPolls < MAX_EMPTY_POLLS
      ) {
        emptyPolls++;
        return schedulePoll(1500);
      }
      transferring = null;
      if (next) emptyPolls = 0;
      if (pauseIgnored(next)) return schedulePoll(1500);
      // Without SDK state, the API is the only truth (even about here).
      if (!next?.isLocal || !sdkState) setNowPlaying(next, 'api');
    } catch (error) {
      // Offline or rate limited: try again later.
      diag('api', 'poll failed', errorLog(error));
    }
  }
  schedulePoll();
}

function schedulePoll(delay?: number) {
  clearTimeout(pollTimer);
  const np = usePlayer.getState().nowPlaying;
  const interval = document.hidden
    ? 60_000
    : np && !np.isLocal && !np.paused
      ? 10_000
      : 20_000;
  pollTimer = setTimeout(() => void poll(), delay ?? interval);
}

/** Polls the playback state; `resumeSync` polls again on return. */
export function startPolling() {
  schedulePoll(0);
  return () => clearTimeout(pollTimer);
}

/** Below this, a trip to the background can't have broken anything. */
const RESUME_CHECK_MS = 5_000;

/**
 * Back from the background (see lib/pwa/foreground): nothing ran meanwhile,
 * so refresh the token, reconnect this browser's player if Spotify dropped
 * it, re-read where playback is, and refresh devices and Up Next.
 */
export async function resumeSync({
  hiddenMs,
  reason,
}: {
  hiddenMs: number;
  reason?: string;
}) {
  const startedAt = Date.now();
  diag('life', 'resume sync', {
    reason,
    hiddenS: Number.isFinite(hiddenMs)
      ? Math.round(hiddenMs / 1000)
      : 'unknown',
    archiveSyncing,
  });
  if (archiveSyncing) return;
  try {
    await getAccessToken();
  } catch (error) {
    // Offline: the "online" event brings us back here.
    diag('life', 'resume sync: no token', errorLog(error));
    return;
  }
  if (hiddenMs >= RESUME_CHECK_MS && player && !(await sdkRegistered()))
    await reconnectSdk();
  clearTimeout(pollTimer);
  await poll();
  void queryClient.invalidateQueries({ queryKey: ['devices'] });
  await queryClient.invalidateQueries({ queryKey: queueKey });
  await pruneFinishedFromQueue().catch(() => undefined);
  await removePassedEpisodes();
  await syncArchive().catch(() => undefined);
  diag('life', 'resume sync done', { ms: Date.now() - startedAt });
}

/** Drops what the device played past while the app was away. */
async function removePassedEpisodes() {
  const np = usePlayer.getState().nowPlaying;
  if (!loadedOrder || !inUpNext(np)) return;
  const index = loadedOrder.indexOf(np.uri);
  if (index <= 0) return;
  diag('queue', 'remove passed', { count: index });
  await removeManyFromQueue(loadedOrder.slice(0, index), {
    silent: true,
  }).catch(() => undefined);
}

// --- Commands ---------------------------------------------------------------

/**
 * Picks the branch for where playback is: this browser through the Web
 * Playback SDK (`local`) or another Spotify Connect device (`remote`). Every
 * command that acts on the current playback goes through here.
 */
function onTarget<T>(
  np: NowPlaying,
  command: string,
  branches: {
    local: (sdk: Spotify.Player) => T;
    remote: (deviceId: string | undefined) => T;
  },
  details?: DiagData,
): T {
  diag('cmd', command, {
    target: np.isLocal && player ? 'local' : 'remote',
    device: shortDevice(np.deviceId),
    ep: shortId(np.uri),
    paused: np.paused,
    ...details,
  });
  return np.isLocal && player
    ? branches.local(player)
    : branches.remote(np.deviceId ?? undefined);
}

/** How long a start waits for this browser's player to connect. */
const SDK_START_WAIT_MS = 10_000;

export type PlayDestination =
  | { kind: 'device'; id: string }
  | { kind: 'spotify' }
  | null;

let answerPrompt: ((choice: PlayDestination) => void) | null = null;

/** Opens the device picker; resolves with the user's choice (null: cancelled). */
function askForDevice(why: string): Promise<PlayDestination> {
  diag('cmd', 'ask device', { why });
  answerPrompt?.(null);
  usePlayer.setState({ devicePrompt: true });
  return new Promise((resolve) => {
    answerPrompt = resolve;
  });
}

/** Called by the device picker (see device-prompt-sheet). */
export function answerDevicePrompt(choice: PlayDestination) {
  const answer = answerPrompt;
  answerPrompt = null;
  usePlayer.setState({ devicePrompt: false });
  diag('cmd', 'device picked', {
    choice: choice?.kind === 'device' ? shortDevice(choice.id) : choice?.kind,
  });
  answer?.(choice);
}

/** This browser's device id once its player is ready; undefined if it fails or times out. */
async function waitForThisBrowser(): Promise<string | undefined> {
  const hint = setTimeout(() => toast(i18n.t('player.connecting')), 1000);
  try {
    const id = await waitForPlayer(
      (s) =>
        s.sdkStatus === 'ready' && s.localDeviceId
          ? s.localDeviceId
          : s.sdkStatus === 'error' || s.sdkStatus === 'unavailable'
            ? null
            : undefined,
      SDK_START_WAIT_MS,
    );
    return id ?? undefined;
  } finally {
    clearTimeout(hint);
  }
}

/**
 * Where a start plays: the device playing right now, else the preferred one
 * (this browser by default, waiting for its player to connect). When that
 * isn't available the user picks a device or opens the Spotify app: never
 * another device chosen silently.
 */
async function targetDevice(): Promise<PlayDestination> {
  const { nowPlaying, sdkStatus } = usePlayer.getState();
  if (nowPlaying?.deviceId && !nowPlaying.paused) {
    diag('cmd', 'target device', {
      device: shortDevice(nowPlaying.deviceId),
      why: 'playing',
    });
    return { kind: 'device', id: nowPlaying.deviceId };
  }
  const preferred = useSettings.getState().preferredDevice ?? {
    kind: 'local',
  };
  let id: string | undefined;
  let waitedMs: number | undefined;
  if (preferred.kind === 'local') {
    const { localDeviceId } = usePlayer.getState();
    id = sdkStatus === 'ready' ? localDeviceId : undefined;
    if (!id && sdkStatus !== 'error' && sdkStatus !== 'unavailable') {
      // Just opened or reconnecting: wait for this browser.
      const startedAt = Date.now();
      id = await waitForThisBrowser();
      waitedMs = Date.now() - startedAt;
    }
  } else {
    id = findPreferredDevice(
      preferred,
      await getDevices(),
      usePlayer.getState().localDeviceId,
    );
  }
  diag('cmd', 'target device', {
    device: shortDevice(id),
    why: preferred.kind,
    waitedMs,
  });
  if (id) return { kind: 'device', id };
  return askForDevice(
    preferred.kind === 'local' ? 'browser unavailable' : 'preferred missing',
  );
}

/** Opens Up Next in the Spotify app, where the user presses Play. */
function continueInSpotifyApp(playlistId: string) {
  toast(i18n.t('player.pressPlayInSpotify'));
  openSpotifyApp(playlistId);
}

// --- Up Next sync -------------------------------------------------------------
// A device keeps the Up Next order it loaded with the playlist context (see
// features/queue/queue-sync), on the SDK and on Connect alike: when the queue
// changes under it, the context is started again where it is.

/** Up Next as the device loaded it; null until known. */
let loadedOrder: string[] | null = null;
/** Up Next changed: reload at the next episode change or resume. */
let queueDirty = false;
/** Context starts in flight: their state events are not drift. */
let starting = 0;
/** Episode our last start asked for: reaching it is not the device moving on. */
let expectedStart: string | null = null;
let reconcileTimer: ReturnType<typeof setTimeout> | undefined;

const queueEpisodes = () =>
  queryClient.getQueryData<QueueData>(queueKey)?.episodes;

const inUpNext = (np: NowPlaying | null): np is NowPlaying =>
  !!np?.contextUri && np.contextUri === playlistUri();

const START_POSITION_TIMEOUT_MS = 1500;

/**
 * Where to start `episode`. Cached episodes can be days old, so the resume
 * point is read fresh; Spotify saves it with a delay, so where this app last
 * saw the episode wins when further on.
 */
async function startPosition(episode: Episode): Promise<number> {
  const fresh = await Promise.race([
    getEpisode(episode.id).catch(() => null),
    sleep(START_POSITION_TIMEOUT_MS).then(() => null),
  ]);
  const resume = (fresh ?? episode).resume_point;
  const saved = usePositions.getState().positions[episode.uri];
  const remote = resume?.resume_position_ms ?? 0;
  // Finished: Spotify goes back to 0, unless it is being listened to again.
  // Where this app saw it may be from before it was finished elsewhere.
  const furthest =
    resume?.fully_played && !remote ? 0 : Math.max(remote, saved?.ms ?? 0);
  const { duration_ms: durationMs } = fresh ?? episode;
  const position =
    resume?.fully_played && furthest > durationMs - END_MARGIN_MS
      ? 0
      : furthest;
  diag('queue', 'start position', {
    ep: shortId(episode.uri),
    fresh: !!fresh,
    remote: Math.round(remote / 1000),
    saved: saved ? Math.round(saved.ms / 1000) : null,
    done: !!resume?.fully_played,
  });
  return position;
}

/** Plays Up Next from `uri`, remembering the order the device loads. */
async function startUpNext(options: {
  deviceId: string | undefined;
  uri: string;
  positionMs: number;
  /** Started by the user: a lost device makes it ask (see onLiveDevice). */
  interactive?: boolean;
}) {
  // From here on, so that no reload of ours slips in while it waits.
  starting++;
  try {
    const playlistId = await ensureQueuePlaylist();
    await queuePlayable();
    unpark(options.uri);
    const order = (queueEpisodes() ?? []).map((ep) => ep.uri);
    expectedStart = options.uri;
    diag('queue', 'start up next', {
      ep: shortId(options.uri),
      pos: Math.round(options.positionMs / 1000),
      device: shortDevice(options.deviceId),
      order: order.length,
    });
    await onLiveDevice(
      options.deviceId,
      (deviceId) =>
        startPlayback({
          deviceId,
          contextUri: `spotify:playlist:${playlistId}`,
          offsetUri: options.uri,
          positionMs: options.positionMs,
        }),
      { interactive: options.interactive },
    );
    loadedOrder = order;
    queueDirty = false;
    // Here the SDK tells at once.
    if (options.deviceId !== usePlayer.getState().localDeviceId)
      transferring = { uri: options.uri, until: Date.now() + CONFIRM_MS };
  } finally {
    starting--;
  }
}

/** Reloads the context on the current episode, keeping the position. */
const reloadUpNext = (np: NowPlaying, interactive = false) =>
  guarded(() =>
    startUpNext({
      deviceId: np.deviceId ?? undefined,
      uri: np.uri,
      positionMs: currentPosition(np),
      interactive,
    }),
  );

/** Starts Up Next from `uri` where targetDevice says, for a start of the user. */
async function startUpNextHere(uri: string, positionMs: Promise<number>) {
  const destination = await targetDevice();
  if (!destination) return;
  if (destination.kind === 'spotify') {
    continueInSpotifyApp(await ensureQueuePlaylist());
    return;
  }
  await startUpNext({
    deviceId: destination.id,
    uri,
    positionMs: await positionMs,
    interactive: true,
  });
}

function reconcileQueue() {
  const np = usePlayer.getState().nowPlaying;
  const episodes = queueEpisodes();
  if (archiveSyncing || !inUpNext(np) || !episodes) return;
  // A start of the user on its way brings the new order along: reloading
  // the episode it replaces would win over it.
  if (starting || launching) return scheduleReconcile();
  const queue = episodes.map((ep) => ep.uri);
  // Already playing when the app opened: assume it loaded the current order.
  if (!loadedOrder) {
    diag('queue', 'assume loaded order', { count: queue.length });
    loadedOrder = queue;
    return;
  }
  const drift = queueDrift(loadedOrder, queue, np.uri);
  if (drift === 'none') {
    queueDirty = false;
    return;
  }
  queueDirty = true;
  // Only a changed next episode can't wait; a removed current one can't be
  // reloaded on: the next episode change takes care of both.
  const reload = drift === 'now' && !np.paused && queue.includes(np.uri);
  diag('queue', 'drift', { drift, paused: np.paused, reload });
  if (reload) void reloadUpNext(np);
}

function scheduleReconcile() {
  clearTimeout(reconcileTimer);
  reconcileTimer = setTimeout(
    () => void queueSettled().then(reconcileQueue),
    2000,
  );
}

/**
 * The device moved on from `prevUri` with a stale order: start what Up Next
 * has after it, or reload the right episode with the new order.
 */
function onUpNextTransition(prevUri: string) {
  if (!queueDirty || starting || launching) return;
  // The finished episode is being removed: wait for it.
  void queueSettled().then(() => {
    const np = usePlayer.getState().nowPlaying;
    const episodes = queueEpisodes();
    if (archiveSyncing || starting || launching || !inUpNext(np) || !episodes)
      return;
    const queue = episodes.map((ep) => ep.uri);
    const wanted = upcoming(queue, prevUri)[0];
    if (!wanted) {
      diag('queue', 'transition: end of Up Next');
      void pause();
    } else if (wanted !== np.uri) {
      const episode = episodes.find((ep) => ep.uri === wanted);
      if (!episode) return;
      diag('queue', 'transition: wrong episode', {
        playing: shortId(np.uri),
        wanted: shortId(wanted),
      });
      void guarded(async () =>
        startUpNext({
          deviceId: np.deviceId ?? undefined,
          uri: wanted,
          positionMs: await startPosition(episode),
        }),
      );
    } else if (
      !loadedOrder ||
      queueDrift(loadedOrder, queue, np.uri) !== 'none'
    ) {
      diag('queue', 'transition: reload order');
      void reloadUpNext(np);
    } else {
      queueDirty = false;
    }
  });
}

/** Keeps the device in line with Up Next edits; returns the cleanup. */
export function watchQueue() {
  const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
    if (
      event.type === 'updated' &&
      event.action.type === 'success' &&
      event.query.queryKey[0] === queueKey[0]
    )
      scheduleReconcile();
  });
  return () => {
    unsubscribe();
    clearTimeout(reconcileTimer);
  };
}

/** Controller state for a feedback report (see features/feedback). */
export function playerDiagnostics() {
  return {
    sdk: !!player,
    loadedOrder: loadedOrder
      ? `${loadedOrder.length}: ${loadedOrder.slice(0, 5).map(shortId).join(',')}`
      : null,
    queueDirty,
    starting,
    expectedStart: shortId(expectedStart),
    userActed,
    archiveSyncing,
    reconnecting: !!reconnecting,
  };
}

/** Test hook: forget what the device loaded. */
export function resetQueueSync() {
  parked = null;
  mutedVolume = null;
  autoplayBlocked = false;
  userActed = false;
  userActedAt = 0;
  archiveSyncing = false;
  transferring = null;
  pausing = null;
  emptyPolls = 0;
  loadedOrder = null;
  queueDirty = false;
  starting = 0;
  expectedStart = null;
  clearTimeout(reconcileTimer);
}

/** How long a start may take to show up as playing. */
const LAUNCH_SETTLE_MS = 5_000;

/** A start the device hasn't confirmed by then didn't work. */
const START_CONFIRM_MS = 12_000;

/** A start from the user not playing yet: nothing is loaded meanwhile. */
let launching: Promise<void> | null = null;

function launch(action: () => Promise<void>): Promise<void> {
  let started = false;
  const run = guarded(async () => {
    await action();
    started = true;
  });
  launching = run;
  // The device takes a few seconds to report the start.
  void run
    .then(() =>
      started
        ? waitForPlayer((s) => s.nowPlaying ?? undefined, LAUNCH_SETTLE_MS)
        : undefined,
    )
    .finally(() => {
      if (launching === run) launching = null;
    });
  return run;
}

/**
 * Plays an episode: it moves to the head of Up Next and
 * the Spoticast playlist plays from there, so the queue continues after it.
 * It starts at `positionMs` when given (moved before playing), else where
 * it was left.
 */
export function playEpisode(
  episode: Episode,
  { positionMs }: { positionMs?: number } = {},
): Promise<void> {
  userAction();
  // iOS only lets audio start inside the user gesture.
  void player?.activateElement();
  diag('cmd', 'play episode', {
    ep: shortId(episode.uri),
    name: shortName(episode.name),
  });
  const np = usePlayer.getState().nowPlaying;
  if (np?.uri === episode.uri) return togglePlay();
  return launch(async () => {
    const start = Promise.resolve(positionMs ?? startPosition(episode));
    await moveToHead(episode);
    await startUpNextHere(episode.uri, start);
  });
}

/** Most episodes "Play all" puts in Up Next (one playlist write). */
export const PLAY_ALL_LIMIT = 100;

/** Puts `episodes` at the head of Up Next and plays the first one. */
export function playAll(episodes: Episode[]): Promise<void> {
  userAction();
  void player?.activateElement();
  const head = episodes.slice(0, PLAY_ALL_LIMIT);
  diag('cmd', 'play all', {
    count: episodes.length,
    first: shortId(head[0]?.uri),
  });
  if (!head.length) return Promise.resolve();
  if (episodes.length > head.length)
    toast(i18n.t('smart.playAllLimited', { count: PLAY_ALL_LIMIT }));
  return launch(async () => {
    const start = startPosition(head[0]);
    await prependToQueue(head);
    await startUpNextHere(head[0].uri, start);
  });
}

/** Pauses, also when it has just started and is still loading. */
async function pauseEpisode(sdk: Spotify.Player) {
  const askedAt = userActedAt;
  await sdk.pause();
  // Until the user does something else.
  void pauseHere(() => userActedAt === askedAt, {
    settleMs: 1_000,
    timeoutMs: 5_000,
  });
}

export function togglePlay(): Promise<void> {
  userAction();
  void player?.activateElement();
  const np = usePlayer.getState().nowPlaying;
  if (!np) {
    if (launching) {
      diag('cmd', 'toggle: start in flight');
      return launching;
    }
    const head = queryClient.getQueryData<QueueData>(queueKey)?.episodes[0];
    diag('cmd', 'toggle: nothing loaded', { head: shortId(head?.uri) });
    return head ? playEpisode(head) : Promise.resolve();
  }
  if (parked && np.paused) return startParked(np);
  patchNowPlaying({ paused: !np.paused, positionMs: currentPosition(np) });
  // Up Next changed while paused: resume with the new order.
  if (np.paused && queueDirty && inUpNext(np)) {
    diag('cmd', 'resume with new order', { ep: shortId(np.uri) });
    return reloadUpNext(np, true);
  }
  return onTarget(np, np.paused ? 'resume' : 'pause', {
    // Not a toggle: a repeated command (lock screen) must not undo itself.
    local: (sdk) => (np.paused ? sdk.resume() : pauseEpisode(sdk)),
    remote: (deviceId) =>
      guarded(async () => {
        if (!np.paused) {
          pausing = {
            uri: np.uri,
            askedAt: userActedAt,
            until: Date.now() + PAUSE_CONFIRM_MS,
          };
          return pausePlayback(deviceId);
        }
        const { uri } = np;
        const positionMs = currentPosition(np);
        const upNext = inUpNext(np);
        // A device that disappeared has nothing loaded: start it over.
        await onLiveDevice(
          deviceId,
          (id) =>
            id === deviceId
              ? startPlayback({ deviceId: id })
              : upNext
                ? startUpNext({ deviceId: id, uri, positionMs })
                : startPlayback({ deviceId: id, uris: [uri], positionMs }),
          { interactive: true },
        );
      }),
  });
}

/**
 * Plays the parked episode: its device has something else loaded (or
 * nothing), so it is started again where it was, there.
 */
function startParked(np: NowPlaying): Promise<void> {
  const { uri, contextUri, positionMs } = np;
  const upNext =
    inUpNext(np) && !!queueEpisodes()?.some((ep) => ep.uri === uri);
  // Episodes started on their own get a made-up context, unusable later.
  const context =
    contextUri && !inUpNext(np) && !contextUri.startsWith('spotify:webapi:')
      ? { contextUri, offsetUri: uri }
      : { uris: [uri] };
  diag('cmd', 'play parked', { ep: shortId(uri), local: np.isLocal, upNext });
  patchNowPlaying({ paused: false });
  // Failed, or the user dismissed the device prompt: still parked.
  const revert = () => {
    const now = usePlayer.getState().nowPlaying;
    if (parked && now?.uri === uri && !now.paused)
      patchNowPlaying({ paused: true, positionMs });
  };
  return launch(async () => {
    try {
      // This browser may be connecting again after a failure.
      const deviceId = np.isLocal
        ? await waitForThisBrowser()
        : (np.deviceId ?? undefined);
      if (!deviceId) throw new Error('no device');
      if (upNext) {
        await startUpNext({ deviceId, uri, positionMs, interactive: true });
      } else {
        unpark(uri);
        await onLiveDevice(
          deviceId,
          (id) => startPlayback({ deviceId: id, ...context, positionMs }),
          { interactive: true },
        );
      }
      setTimeout(revert, START_CONFIRM_MS);
    } catch (error) {
      revert();
      throw error;
    }
  });
}

export function seekTo(positionMs: number) {
  userAction();
  const np = usePlayer.getState().nowPlaying;
  if (!np) return Promise.resolve();
  const clamped = Math.max(0, Math.min(np.durationMs - 1000, positionMs));
  patchNowPlaying({ positionMs: clamped });
  // Not loaded: it starts from there on the next play.
  if (parked) return Promise.resolve();
  return onTarget(
    np,
    'seek',
    {
      local: (sdk) => sdk.seek(clamped),
      remote: (deviceId) => guarded(() => seekPlayback(clamped, deviceId)),
    },
    { to: Math.round(clamped / 1000) },
  );
}

export function skip(seconds: number) {
  const np = usePlayer.getState().nowPlaying;
  return np ? seekTo(currentPosition(np) + seconds * 1000) : Promise.resolve();
}

const nextInQueue = (uri: string) => {
  const episodes = queueEpisodes() ?? [];
  const wanted = upcoming(
    episodes.map((ep) => ep.uri),
    uri,
  )[0];
  return episodes.find((ep) => ep.uri === wanted) ?? null;
};

/** Skips to the next queued episode; the skipped one leaves Up Next. */
export function next() {
  userAction();
  const np = usePlayer.getState().nowPlaying;
  if (!np) return Promise.resolve();
  const skipped = np.uri;
  // With a stale order the device would skip to the wrong episode.
  const following =
    (queueDirty || parked) && inUpNext(np) ? nextInQueue(np.uri) : null;
  if (following) {
    diag('cmd', 'next: restart order', {
      from: shortId(skipped),
      to: shortId(following.uri),
    });
    return guarded(async () => {
      await startUpNext({
        deviceId: np.deviceId ?? undefined,
        uri: following.uri,
        positionMs: await startPosition(following),
        interactive: true,
      });
      await removeFromQueue(skipped, { silent: true });
    });
  }
  if (parked) {
    // Nothing after it, and the player holds something else: just let go.
    usePlayer.setState({ nowPlaying: null });
    return removeFromQueue(skipped, { silent: true }).catch(() => undefined);
  }
  return guarded(async () => {
    await onTarget(np, 'next', {
      local: (sdk) => sdk.nextTrack(),
      remote: (deviceId) => skipToNext(deviceId),
    });
    await removeFromQueue(skipped, { silent: true });
  });
}

export function pause() {
  const np = usePlayer.getState().nowPlaying;
  if (!np || np.paused) return Promise.resolve();
  return togglePlay();
}

export function resume() {
  const np = usePlayer.getState().nowPlaying;
  if (np && !np.paused) return Promise.resolve();
  return togglePlay();
}

export function transferTo(deviceId: string) {
  userAction();
  void player?.activateElement();
  const np = usePlayer.getState().nowPlaying;
  const play = !!np && !np.paused;
  diag('cmd', 'transfer', { device: shortDevice(deviceId), play });
  if (np && parked) {
    // Not loaded anywhere: only choose where the next play starts it.
    return guarded(async () => {
      const { localDeviceId, localDeviceName } = usePlayer.getState();
      const isLocal = deviceId === localDeviceId;
      const device = isLocal
        ? undefined
        : (await getDevices()).find((d) => d.id === deviceId);
      patchNowPlaying({
        deviceId,
        isLocal,
        deviceName: isLocal ? localDeviceName : (device?.name ?? ''),
        deviceType: device?.type,
      });
    });
  }
  return guarded(async () => {
    // "This browser" may have lost its id in the background.
    const { localDeviceId } = usePlayer.getState();
    const target =
      deviceId === localDeviceId && player && !(await sdkRegistered())
        ? await reconnectSdk()
        : deviceId;
    await onLiveDevice(
      target,
      async (id) => {
        if (!id) throw new Error('no device');
        await transferPlayback(id, play);
        transferring = { deviceId: id, until: Date.now() + CONFIRM_MS };
      },
      { interactive: true },
    );
  });
}

/**
 * Opens the playlist in the Spotify app; without the app installed the deep
 * link does nothing, so it falls back to the web player.
 */
function openSpotifyApp(playlistId: string) {
  const webUrl = `https://open.spotify.com/playlist/${playlistId}`;
  const fallback = setTimeout(() => {
    if (!document.hidden) window.open(webUrl, '_blank', 'noopener');
  }, 1200);
  document.addEventListener('visibilitychange', () => clearTimeout(fallback), {
    once: true,
  });
  window.location.href = `spotify:playlist:${playlistId}`;
}

/**
 * "Continue in Spotify": pauses this browser, hands playback to the Spotify
 * app when it is reachable as a Connect device (keeping position and the
 * play/pause state), and always opens the app on the Spoticast playlist.
 * A closed app is not listed: then the user presses Play there.
 */
export async function switchToSpotify(playlistId: string) {
  userAction();
  const { localDeviceId, nowPlaying } = usePlayer.getState();
  const wasPlaying = !!nowPlaying && !nowPlaying.paused;
  try {
    if (wasPlaying && nowPlaying.isLocal && player) {
      patchNowPlaying({
        paused: true,
        positionMs: currentPosition(nowPlaying),
      });
      await player.pause();
    }
    const preferMobile = window.matchMedia('(pointer: coarse)').matches;
    const device = pickSpotifyAppDevice(
      await getDevices(),
      localDeviceId,
      preferMobile,
    );
    diag('cmd', 'switch to Spotify', {
      device: shortDevice(device?.id),
      type: device?.type,
      play: wasPlaying,
    });
    if (!device?.id) {
      toast(i18n.t('player.pressPlayInSpotify'));
    } else if (parked) {
      // This browser holds something else: there is nothing to hand over.
      toast(i18n.t('player.pressPlayInSpotify'));
    } else if (device.id !== nowPlaying?.deviceId) {
      await transferPlayback(device.id, wasPlaying);
      toast(i18n.t('player.switchedTo', { name: device.name }));
    }
  } catch (error) {
    diag('cmd', 'failed', errorLog(error));
    reportPlaybackError(error);
  }
  schedulePoll(1500);
  openSpotifyApp(playlistId);
}

// --- Archive sync -------------------------------------------------------------

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Some podcasts take up to ten seconds to load. */
const TAIL_LOAD_MS = 25_000;
const TAIL_PLAY_MS = TAIL_MS + 15_000;

/**
 * Follows `uri`, just started near its end, until the audio is over. The
 * real audio can be longer than Spotify's `duration_ms` (inserted ads):
 * only the loaded player knows, so it moves to the last seconds then.
 * Audio that stops before the end (a browser that refuses it, a lost
 * player) is not an ending: it says nothing about what Spotify counts.
 */
async function playToEnd(uri: string): Promise<boolean> {
  const stopped = () => userActed || autoplayBlocked;
  let deadline = Date.now() + TAIL_LOAD_MS;
  let playing = false;
  let moved = false;
  let reached = 0;
  let duration = 0;
  while (!stopped() && Date.now() < deadline) {
    await sleep(250);
    const state = await player?.getCurrentState().catch(() => null);
    const here = state?.track_window.current_track?.uri === uri;
    if (playing) {
      // Over: paused, or on to something else.
      if (!state || !here || (state.paused && !state.loading)) {
        const ended = duration - reached <= TAIL_MS / 2;
        if (!ended)
          diag('archive', 'audio stopped early', {
            leftMs: Math.round(duration - reached),
            hasState: !!state,
            here,
          });
        return ended;
      }
      reached = Math.max(reached, state.position);
      continue;
    }
    if (!state || !here || state.paused || state.loading) continue;
    if (!moved && state.duration - state.position > TAIL_MS + 1000) {
      moved = true;
      diag('archive', 'audio longer than declared', {
        s: Math.round((state.duration - state.position) / 1000),
      });
      await player?.seek(state.duration - TAIL_MS);
      continue;
    }
    playing = true;
    reached = state.position;
    duration = state.duration;
    deadline = Date.now() + TAIL_PLAY_MS;
  }
  return false;
}

/** Playback paused on another device is left alone this long. */
const REMOTE_PAUSE_MS = 10 * 60_000;
/** A command of the user this recent may not show up on Spotify yet. */
export const USER_COMMAND_MS = 10_000;

export function archiveSyncDeps({ manual = false } = {}): ArchiveSyncDeps {
  const local = () => usePlayer.getState().localDeviceId;
  return {
    pending: () => Object.values(useArchiveStore.getState().pending),
    isIdle: async () => {
      const { sdkStatus, nowPlaying } = usePlayer.getState();
      if (!player || sdkStatus !== 'ready' || !local()) return false;
      if (autoplayBlocked || launching || starting) return false;
      if (!manual && Date.now() - userActedAt < USER_COMMAND_MS) return false;
      if (nowPlaying && !nowPlaying.paused) return false;
      let state;
      try {
        state = await getPlaybackState();
      } catch {
        return false;
      }
      if (state?.is_playing || userActed) return false;
      // Just paused elsewhere: playing here would take it over.
      return (
        manual ||
        !state?.item ||
        state.device.id === local() ||
        Date.now() - state.timestamp > REMOTE_PAUSE_MS
      );
    },
    hold: async () => {
      const lock = await holdArchiveLock();
      if (lock === 'acquired') {
        if (usePlayer.getState().archiveIssue === 'elsewhere')
          usePlayer.setState({ archiveIssue: null });
        // What other devices completed or restored so far.
        await syncArchive().catch(() => undefined);
      }
      return lock;
    },
    check: async (id) => {
      const { resume_point, show } = await getEpisode(id);
      return { done: !!resume_point?.fully_played, showId: show?.id };
    },
    isUncountedShow: (showId) =>
      (useArchiveStore.getState().uncountedShows[showId]?.length ?? 0) >=
      MAX_UNCOUNTED_OF_SHOW,
    getVolume: async () => {
      // Still muted by an interrupted sync: keep the real volume.
      mutedVolume ??= (await player?.getVolume()) ?? 1;
      return mutedVolume;
    },
    setVolume: async (volume) => {
      // The user has the volume back: don't mute what they start.
      if (userActed) return;
      if (volume > 0) mutedVolume = null;
      await player?.setVolume(volume);
    },
    playSilently: async (uri, positionMs) => {
      const play = () =>
        startPlayback({ deviceId: local(), uris: [uri], positionMs });
      try {
        await play();
      } catch (error) {
        // Spotify dropped this browser: connect it again and try once more.
        if (!(error instanceof SpotifyApiError && error.status === 404))
          throw error;
        if (!(await reconnectSdk()) || userActed) throw error;
        await play();
      }
    },
    playToEnd,
    pause: async () => {
      await pauseHere(() => !userActed);
    },
    verify: async (id) => {
      // Resume points take a moment to update server-side.
      for (const wait of [2500, 4000]) {
        await sleep(wait);
        if ((await getEpisode(id)).resume_point?.fully_played) return true;
        if (userActed) break;
      }
      return false;
    },
    isEpisodeError: (error) =>
      error instanceof SpotifyApiError &&
      (error.status === 400 || error.status === 403),
    blocked: () => autoplayBlocked,
    markSynced: (id) => {
      useArchiveStore.getState().markSynced(id);
      void queryClient.invalidateQueries({ queryKey: libraryKeys.episodes() });
    },
    markAttempt: (id, result) =>
      useArchiveStore.getState().markAttempt(id, result),
    markUncounted: (id) => useArchiveStore.getState().markUncounted(id),
    aborted: () => userActed,
    setSyncing: (episode) => {
      diag('archive', episode ? 'silent sync start' : 'silent sync end', {
        ep: shortId(episode?.uri),
      });
      if (episode) {
        archiveSyncing = true;
        parked = { uri: episode.uri, holdUntil: 0 };
        rememberSilent(episode.uri);
      } else {
        archiveSyncing = false;
      }
      usePlayer.setState({
        archiveSyncing: !!episode,
        archiveSyncingId: episode?.id ?? null,
      });
    },
  };
}

let archiveRun: Promise<void> | null = null;
/** The user tapped "Archive now" since the current run started. */
let archiveAsked = false;
/** When another device or tab was last found at work on the archive. */
let elsewhereAt = 0;

/** Another device or tab has the archive: tell who asked, and wait. */
async function archivingElsewhere() {
  elsewhereAt = Date.now();
  usePlayer.setState({ archiveIssue: 'elsewhere' });
  if (archiveAsked) toast(i18n.t('archive.stateElsewhere'));
  // The list gets shorter here too.
  await syncArchive().catch(() => undefined);
}

/**
 * Completes pending archived episodes one by one while the player is idle.
 * `manual`: the user asked for it with a tap, so audio may start and what is
 * paused on another device doesn't hold it.
 */
export function runArchiveSync({ manual = false } = {}): Promise<void> {
  if (manual) {
    void player?.activateElement();
    autoplayBlocked = false;
    archiveAsked = true;
    usePlayer.setState({ archiveIssue: null });
  }
  archiveRun ??= (async () => {
    userActed = false;
    const gaveUp: string[] = [];
    // Other open devices share the archive: don't all start at once.
    if (!manual) await sleep(Math.random() * 3000);
    const deps = archiveSyncDeps({ manual });
    const complete = async () => {
      for (;;) {
        if (document.hidden) break;
        const result = await syncNextArchived({
          ...deps,
          markAttempt: (id, attempt) => {
            deps.markAttempt(id, attempt);
            const entry = useArchiveStore.getState().pending[id];
            if (entry && !entry.uncounted && isResting(entry))
              gaveUp.push(entry.name);
          },
        });
        if (result !== 'idle' && result !== 'busy')
          diag('archive', 'silent sync', { result });
        if (
          result === 'elsewhere' ||
          // It plays the episodes: that keeps this one busy as well.
          (result === 'busy' &&
            archiveAsked &&
            (await isArchiveLockedElsewhere().catch(() => false)))
        )
          await archivingElsewhere();
        else if (
          usePlayer.getState().archiveIssue === 'elsewhere' &&
          (result === 'idle' ||
            (result === 'busy' && Date.now() - elsewhereAt > LOCK_MS))
        )
          usePlayer.setState({ archiveIssue: null });
        else if (result === 'blocked')
          usePlayer.setState({ archiveIssue: 'tap' });
        else if (result === 'unavailable')
          usePlayer.setState({ archiveIssue: 'unavailable' });
        else if (result === 'synced')
          usePlayer.setState({ archiveIssue: null });
        if (!['synced', 'retry', 'skipped'].includes(result)) break;
        await sleep(result === 'skipped' ? 100 : 1000);
      }
    };
    const alone = await withTabLock(() =>
      complete().finally(releaseArchiveLock),
    );
    if (!alone) await archivingElsewhere();
    if (gaveUp.length)
      toast(
        gaveUp.length === 1
          ? i18n.t('archive.syncFailed', { name: gaveUp[0] })
          : i18n.t('archive.syncFailedMany', { count: gaveUp.length }),
        { tone: 'error' },
      );
  })().finally(() => {
    archiveRun = null;
    archiveAsked = false;
  });
  return archiveRun;
}
