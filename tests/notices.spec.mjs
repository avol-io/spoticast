import { validateNotices } from '../scripts/notices.mjs';
import repository from '../notices/notices.json';

const notice = (id, extra = {}) => ({
  id,
  date: '2026-11-29',
  title: { en: `${id} title`, it: `${id} titolo` },
  body: { en: `${id} body`, it: `${id} testo` },
  ...extra,
});

describe('validateNotices', () => {
  it('accepts the published file', () => {
    expect(() => validateNotices(repository)).not.toThrow();
  });

  it('accepts optional channels and expiry', () => {
    expect(() =>
      validateNotices([
        notice('a', { channels: ['beta'], until: '2026-12-15' }),
        notice('b', { date: '2026-11-29T10:00:00Z' }),
      ]),
    ).not.toThrow();
  });

  it('rejects malformed notices', () => {
    expect(() => validateNotices({})).toThrow(/array/);
    expect(() => validateNotices([notice('a'), notice('a')])).toThrow(
      /duplicate/,
    );
    expect(() => validateNotices([notice('a', { date: '29/11' })])).toThrow(
      /date/,
    );
    expect(() =>
      validateNotices([notice('a', { body: { en: 'x', it: ' ' } })]),
    ).toThrow(/"body\.it"/);
    expect(() =>
      validateNotices([notice('a', { channels: ['prod'] })]),
    ).toThrow(/channels/);
    expect(() => validateNotices([notice('a', { until: 'soon' })])).toThrow(
      /until/,
    );
  });
});
