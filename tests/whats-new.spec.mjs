import {
  channelTags,
  groupByVersion,
  validate,
} from '../scripts/whats-new.mjs';
import repository from '../whats-new.json';

const entry = (id, extra = {}) => ({
  id,
  type: 'new',
  en: `${id} en`,
  it: `${id} it`,
  ...extra,
});

const tag = (version, ids) => ({
  version,
  date: `${version} date`,
  ids: new Set(ids),
});

describe('validate', () => {
  it('accepts the whats-new.json of the repository', () => {
    expect(() => validate(repository)).not.toThrow();
  });

  it('rejects duplicate ids, unknown types and missing texts', () => {
    expect(() => validate([entry('a'), entry('a')])).toThrow(/duplicate/);
    expect(() => validate([entry('a', { type: 'bug' })])).toThrow(/type/);
    expect(() => validate([entry('a', { it: ' ' })])).toThrow(/"it"/);
    expect(() => validate([entry('a', { since: 'v1.0.0' })])).toThrow(/since/);
  });
});

describe('channelTags', () => {
  const tags = [
    'v1.0.0-beta.10',
    'v1.0.0',
    'v1.0.0-beta.2',
    'v1.1.0-beta.1',
    'v1.10.0',
    'v1.2.0',
    'other',
  ];

  it('keeps the betas, in version order', () => {
    expect(channelTags(tags, 'beta')).toEqual([
      'v1.0.0-beta.2',
      'v1.0.0-beta.10',
      'v1.1.0-beta.1',
    ]);
  });

  it('keeps the releases, in version order', () => {
    expect(channelTags(tags, 'production')).toEqual([
      'v1.0.0',
      'v1.2.0',
      'v1.10.0',
    ]);
  });
});

describe('groupByVersion', () => {
  const entries = [
    entry('d'),
    entry('c', { type: 'fixed' }),
    entry('b'),
    entry('a'),
  ];

  it('puts each entry under the first tag that has it, newest first', () => {
    expect(
      groupByVersion(entries, {
        channel: 'beta',
        tagged: [
          tag('v1.0.0-beta.1', ['a']),
          tag('v1.0.0-beta.2', ['a', 'b', 'c']),
        ],
        current: { version: 'v1.0.0-beta.3', date: 'now' },
      }),
    ).toEqual([
      {
        version: 'v1.0.0-beta.3',
        date: 'now',
        changes: [{ type: 'new', en: 'd en', it: 'd it' }],
      },
      {
        version: 'v1.0.0-beta.2',
        date: 'v1.0.0-beta.2 date',
        changes: [
          { type: 'fixed', en: 'c en', it: 'c it' },
          { type: 'new', en: 'b en', it: 'b it' },
        ],
      },
      {
        version: 'v1.0.0-beta.1',
        date: 'v1.0.0-beta.1 date',
        changes: [{ type: 'new', en: 'a en', it: 'a it' }],
      },
    ]);
  });

  it('collects what no tag has under the version being built', () => {
    const versions = groupByVersion(entries, {
      channel: 'beta',
      tagged: [tag('v1.0.0-beta.1', ['a'])],
      current: { version: 'v1.0.0-beta.1-2-gabc1234', date: 'now' },
    });
    expect(versions.map((v) => [v.version, v.changes.length])).toEqual([
      ['v1.0.0-beta.1-2-gabc1234', 3],
      ['v1.0.0-beta.1', 1],
    ]);
  });

  it('groups production from release to release', () => {
    const versions = groupByVersion(entries, {
      channel: 'production',
      tagged: [tag('v1.0.0', ['a', 'b'])],
      current: { version: 'v1.1.0', date: 'now' },
    });
    expect(versions.map((v) => [v.version, v.changes.length])).toEqual([
      ['v1.1.0', 2],
      ['v1.0.0', 2],
    ]);
  });

  it('pins history to its beta, and keeps beta-only entries out of production', () => {
    const history = [
      entry('fix', { since: 'v1.0.0-beta.1', beta: true }),
      entry('feature', { since: 'v1.0.0-beta.1' }),
    ];
    const options = { tagged: [], current: { version: 'v1.0.0', date: 'now' } };
    expect(
      groupByVersion(history, { ...options, channel: 'beta' }).map((v) => [
        v.version,
        v.changes.length,
      ]),
    ).toEqual([['v1.0.0-beta.1', 2]]);
    expect(
      groupByVersion(history, { ...options, channel: 'production' }).map(
        (v) => [v.version, v.changes.length],
      ),
    ).toEqual([['v1.0.0', 1]]);
  });

  it('drops versions without changes', () => {
    expect(
      groupByVersion([entry('a')], {
        channel: 'beta',
        tagged: [tag('v1.0.0-beta.1', ['a']), tag('v1.0.0-beta.2', ['a'])],
        current: { version: 'v1.0.0-beta.3', date: 'now' },
      }).map((v) => v.version),
    ).toEqual(['v1.0.0-beta.1']);
  });
});
