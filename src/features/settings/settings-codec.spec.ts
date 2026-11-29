import {
  decodeBits,
  decodeSettings,
  describeSettings,
  encodeBits,
  SETTINGS_DESCRIPTION_PREFIX,
  type SettingsPayload,
} from './settings-codec';

const payload = (over: Partial<SettingsPayload> = {}): SettingsPayload => ({
  updatedAt: 1_780_000_000_000,
  prefs: {
    theme: 'dark',
    language: 'it',
    skipBackSeconds: 15,
    skipForwardSeconds: 45,
    chartsMarket: 'us',
    view: 'list',
    sort: 'manual',
  },
  items: 8,
  placed: 3,
  oldest: [true, false, false, true, false, false, false, true],
  ...over,
});

describe('settings codec', () => {
  it('round-trips the payload', () => {
    const description = describeSettings(payload());
    expect(description.startsWith(SETTINGS_DESCRIPTION_PREFIX)).toBe(true);
    expect(decodeSettings(description)).toEqual({
      kind: 'valid',
      payload: payload(),
    });
  });

  it('keeps an automatic charts country and language', () => {
    const p = payload({
      prefs: { ...payload().prefs, chartsMarket: null, language: 'auto' },
      oldest: null,
    });
    expect(decodeSettings(describeSettings(p))).toEqual({
      kind: 'valid',
      payload: { ...p, oldest: null },
    });
  });

  it('drops the bitmap when the description would be too long', () => {
    const oldest = Array.from({ length: 2000 }, (_, i) => i % 3 === 0);
    const description = describeSettings(
      payload({ items: 2000, placed: 10, oldest }),
    );
    expect(description.length).toBeLessThanOrEqual(300);
    const decoded = decodeSettings(description);
    expect(decoded.kind === 'valid' && decoded.payload.oldest).toBeNull();
  });

  it('reads the token from an edited or escaped description', () => {
    const token = describeSettings(payload()).split('· ')[1];
    expect(decodeSettings(`Mine &amp; yours ${token}`).kind).toBe('valid');
  });

  it('tells missing and broken configs apart', () => {
    expect(decodeSettings('Just a playlist').kind).toBe('none');
    expect(decodeSettings(null).kind).toBe('none');
    expect(decodeSettings('scs1:abc.d').kind).toBe('invalid');
    expect(
      decodeSettings(describeSettings(payload()).replace('.d.', '.z.')).kind,
    ).toBe('invalid');
  });

  it('packs six flags per character', () => {
    const bits = [true, false, true, true, false, false, true];
    const text = encodeBits(bits);
    expect(text).toHaveLength(2);
    expect(decodeBits(text, bits.length)).toEqual(bits);
    expect(decodeBits(text, 20)).toBeNull();
    expect(decodeBits('!', 1)).toBeNull();
  });
});
