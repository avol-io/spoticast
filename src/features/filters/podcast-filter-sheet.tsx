import { X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Sheet from '../../app/ui/sheet';
import Switch from '../../app/ui/switch';
import { emptyCriteria, isEmptyCriteria } from '../../lib/filters/engine';
import { useFilters } from '../../lib/storage/filters';
import { toast } from '../../lib/storage/toasts';
import FilterEditor from './filter-editor';
import {
  commitPodcastFilter,
  savePodcastFilter,
  setPodcastCriteria,
  unsavePodcastFilter,
  usePodcastFilter,
} from './podcast-filter';

export interface PodcastFilterSheetProps {
  showId: string;
  /** Names the playlist when the filter is saved on Spotify. */
  showName?: string;
  open: boolean;
  onClose: () => void;
}

/**
 * Edits the filter of one podcast (applied live), saves it as a Spotify
 * playlist (written when the sheet closes) and manages presets.
 */
export function PodcastFilterSheet({
  showId,
  showName = '',
  open,
  onClose,
}: PodcastFilterSheetProps) {
  const { t } = useTranslation();
  const { presets, savePreset, deletePreset } = useFilters();
  const { saved, criteria } = usePodcastFilter(showId);
  const [presetName, setPresetName] = useState('');
  // The saved filter as the sheet opened: edits are written on close.
  const savedAtOpen = useRef<number | null>(null);
  useEffect(() => {
    if (open) savedAtOpen.current = saved?.updatedAt ?? null;
    // Only when it opens: edits move updatedAt while it's open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const apply = setPodcastCriteria.bind(null, showId);
  // Stable: Sheet moves the focus back to the panel when it changes.
  const close = useCallback(() => {
    commitPodcastFilter(showId, savedAtOpen.current);
    onClose();
  }, [showId, onClose]);
  const save = () => {
    const name = presetName.trim();
    if (!name) return;
    savePreset(name, criteria);
    setPresetName('');
    toast(t('filters.presetSaved', { name }));
  };

  return (
    <Sheet open={open} onClose={close} label={t('filters.filter')}>
      <div className="flex items-center justify-between pb-4">
        <h2 className="text-lg font-bold">{t('filters.filter')}</h2>
        <div className="flex gap-1">
          <button
            type="button"
            disabled={isEmptyCriteria(criteria)}
            onClick={() => apply(emptyCriteria)}
            className="rounded-full px-3 py-1.5 text-sm font-semibold text-fg-muted hover:bg-surface-2 disabled:opacity-40"
          >
            {t('filters.clear')}
          </button>
          <button
            type="button"
            onClick={close}
            className="rounded-full bg-fg px-4 py-1.5 text-sm font-semibold text-bg"
          >
            {t('filters.apply')}
          </button>
        </div>
      </div>

      <section className="mb-5 flex flex-col gap-2">
        <h3 className="text-xs font-semibold tracking-wider text-fg-subtle uppercase">
          {t('filters.presets')}
        </h3>
        {presets.length === 0 ? (
          <p className="text-sm text-fg-muted">{t('filters.noPresets')}</p>
        ) : (
          <ul className="flex flex-wrap gap-2">
            {presets.map((preset) => (
              <li
                key={preset.id}
                className="flex items-center rounded-full bg-surface-2"
              >
                <button
                  type="button"
                  onClick={() => apply(preset.criteria)}
                  className="py-1.5 pr-1 pl-3 text-sm font-medium"
                >
                  {preset.name}
                </button>
                <button
                  type="button"
                  aria-label={t('filters.deletePreset', { name: preset.name })}
                  onClick={() => deletePreset(preset.id)}
                  className="rounded-full p-1.5 text-fg-subtle hover:text-fg"
                >
                  <X className="size-3.5" />
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <FilterEditor value={criteria} onChange={apply} />

      {(saved || !isEmptyCriteria(criteria)) && (
        <div className="mt-6 border-t border-border pt-4">
          <Switch
            label={t('filters.saveToSpotify')}
            description={t('filters.saveToSpotifyHint', {
              name: saved?.name || showName,
            })}
            checked={!!saved}
            onChange={(on) => {
              // Saving writes the playlist already: nothing left for close.
              if (on)
                savedAtOpen.current =
                  savePodcastFilter(showId, showName)?.updatedAt ?? null;
              else unsavePodcastFilter(showId);
            }}
          />
        </div>
      )}

      <form
        className="mt-6 flex gap-2 border-t border-border pt-4"
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <input
          aria-label={t('filters.presetName')}
          placeholder={t('filters.presetName')}
          value={presetName}
          onChange={(e) => setPresetName(e.target.value)}
          className="min-w-0 flex-1 rounded-xl border border-border bg-surface-2 px-3 py-2 text-sm focus:border-brand focus:outline-none"
        />
        <button
          type="submit"
          disabled={!presetName.trim() || isEmptyCriteria(criteria)}
          className="rounded-xl bg-surface-3 px-3 py-2 text-sm font-semibold disabled:opacity-40"
        >
          {t('filters.savePreset')}
        </button>
      </form>
    </Sheet>
  );
}

export default PodcastFilterSheet;
