import { create } from 'zustand';
import { APP_TITLE } from '../../lib/build-info';
import type { NowPlaying } from './playback';

export type SdkStatus = 'idle' | 'loading' | 'ready' | 'unavailable' | 'error';

export interface VideoRequest {
  uri: string;
  name: string;
  /** Seconds to start the video at. */
  startAt: number;
}

interface PlayerState {
  sdkStatus: SdkStatus;
  /** i18n key explaining why the in-browser player can't be used. */
  sdkError?: 'player.premiumRequired' | 'player.sdkError';
  sdkErrorDetail?: string;
  localDeviceId?: string;
  /** Name this browser's player has in Spotify Connect. */
  localDeviceName: string;
  nowPlaying: NowPlaying | null;
  fullPlayerOpen: boolean;
  video: VideoRequest | null;
  /** An archived episode is being completed silently on this browser. */
  archiveSyncing: boolean;
  /** Which one (its id). */
  archiveSyncingId: string | null;
  /** Why the last archive sync had to stop, until one goes through. */
  archiveIssue: 'tap' | 'unavailable' | 'elsewhere' | null;
  /** A start is waiting for the user to pick a device (the usual one isn't available). */
  devicePrompt: boolean;
  setFullPlayerOpen: (open: boolean) => void;
  setVideo: (video: VideoRequest | null) => void;
}

export const usePlayer = create<PlayerState>()((set) => ({
  sdkStatus: 'idle',
  localDeviceName: APP_TITLE,
  nowPlaying: null,
  fullPlayerOpen: false,
  video: null,
  archiveSyncing: false,
  archiveSyncingId: null,
  archiveIssue: null,
  devicePrompt: false,
  setFullPlayerOpen: (fullPlayerOpen) => set({ fullPlayerOpen }),
  setVideo: (video) => set({ video }),
}));

/** Audio is coming out of this browser: a reload would cut it off. */
export function selectPlayingHere(s: PlayerState): boolean {
  return (
    s.archiveSyncing ||
    (s.nowPlaying !== null &&
      !s.nowPlaying.paused &&
      s.nowPlaying.deviceId !== null &&
      s.nowPlaying.deviceId === s.localDeviceId)
  );
}
