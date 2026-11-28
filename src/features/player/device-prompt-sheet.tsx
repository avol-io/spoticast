import { useQuery } from '@tanstack/react-query';
import { ExternalLink } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import Sheet from '../../app/ui/sheet';
import { getDevices } from '../../lib/spotify/endpoints';
import { iconFor } from './device-list';
import { answerDevicePrompt } from './player-controller';
import { usePlayer } from './player-store';

/**
 * Asked by a start when the usual device isn't available: pick another
 * Spotify Connect device, or open the Spotify app (which may not be running,
 * so it isn't listed yet).
 */
export function DevicePromptSheet() {
  const { t } = useTranslation();
  const open = usePlayer((s) => s.devicePrompt);
  const localDeviceId = usePlayer((s) => s.localDeviceId);
  const sdkReady = usePlayer((s) => s.sdkStatus === 'ready');
  const sdkError = usePlayer((s) => s.sdkError);
  const sdkErrorDetail = usePlayer((s) => s.sdkErrorDetail);
  const devices = useQuery({
    queryKey: ['devices'],
    queryFn: getDevices,
    staleTime: 0,
    enabled: open,
    refetchInterval: open ? 5000 : false,
  });
  const others = (devices.data ?? []).filter(
    (d) => d.id && d.id !== localDeviceId && !d.is_restricted,
  );
  // The preferred device may be a missing remote one: this browser still works.
  const entries = [
    ...(sdkReady && localDeviceId
      ? [{ id: localDeviceId, name: t('player.thisDevice'), type: 'Computer' }]
      : []),
    ...others.map((d) => ({ id: d.id as string, name: d.name, type: d.type })),
  ];
  const cancel = () => answerDevicePrompt(null);

  return (
    <Sheet open={open} onClose={cancel} label={t('player.pickDevice')}>
      <h2 className="text-lg font-bold">{t('player.pickDevice')}</h2>
      <p className="mt-1 text-sm text-fg-muted">{t('player.pickDeviceHint')}</p>
      {sdkError && (
        <p className="mt-3 rounded-xl bg-danger/15 px-3 py-2 text-sm text-danger">
          {t(sdkError, { message: sdkErrorDetail ?? '' })}
        </p>
      )}
      <ul className="mt-4 flex flex-col gap-1">
        {entries.map((d) => {
          const Icon = iconFor(d.type);
          return (
            <li key={d.id}>
              <button
                type="button"
                onClick={() => answerDevicePrompt({ kind: 'device', id: d.id })}
                className="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left transition-colors hover:bg-surface-3"
              >
                <Icon className="size-5 shrink-0" aria-hidden />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{d.name}</span>
                  <span className="block truncate text-xs opacity-70">
                    {d.type}
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {devices.isSuccess && entries.length === 0 && (
        <p className="px-3 py-2 text-sm text-fg-muted">
          {t('player.noOtherDevices')}
        </p>
      )}
      <div className="mt-6 flex flex-wrap justify-end gap-2">
        <button
          type="button"
          onClick={cancel}
          className="rounded-full px-4 py-2 font-semibold text-fg-muted hover:bg-surface-2"
        >
          {t('player.cancel')}
        </button>
        <button
          type="button"
          onClick={() => answerDevicePrompt({ kind: 'spotify' })}
          className="inline-flex items-center gap-2 rounded-full bg-brand px-5 py-2 font-semibold text-brand-fg"
        >
          <ExternalLink className="size-4" aria-hidden />
          {t('player.openSpotifyApp')}
        </button>
      </div>
    </Sheet>
  );
}

export default DevicePromptSheet;
