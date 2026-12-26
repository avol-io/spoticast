import {
  compareVersions,
  unseenVersions,
  type VersionNotes,
} from './whats-new';

vi.mock('../../lib/build-info', () => ({
  APP_BUILD: { ...__APP_BUILD__, version: 'v1.0.0-beta.9' },
}));

const list = (...versions: string[]): VersionNotes[] =>
  versions.map((version) => ({ version, changes: [] }));
const names = (versions: VersionNotes[]) => versions.map((v) => v.version);

describe('compareVersions', () => {
  it('orders betas by number and before their stable version', () => {
    const versions = [
      'v1.1.0-beta.1',
      'v1.0.0',
      'v1.0.0-beta.10',
      'v1.0.0-beta.9',
    ];
    expect(versions.sort((a, b) => compareVersions(a, b) ?? 0)).toEqual([
      'v1.0.0-beta.9',
      'v1.0.0-beta.10',
      'v1.0.0',
      'v1.1.0-beta.1',
    ]);
    expect(compareVersions('v1.0.0', 'v1.0.0')).toBe(0);
  });

  it('has no order for local builds', () => {
    expect(compareVersions('v1.0.0-beta.9-2-gabc1234', 'v1.0.0')).toBe(
      undefined,
    );
  });
});

describe('unseenVersions', () => {
  const versions = list(
    'v1.0.0-beta.14',
    'v1.0.0-beta.13',
    'v1.0.0-beta.10',
    'v1.0.0-beta.8',
  );

  it('goes from the seen version, listed or not, up to the target', () => {
    expect(
      names(unseenVersions(versions, 'v1.0.0-beta.9', 'v1.0.0-beta.13')),
    ).toEqual(['v1.0.0-beta.13', 'v1.0.0-beta.10']);
    expect(
      names(unseenVersions(versions, 'v1.0.0-beta.13', 'v1.0.0-beta.14')),
    ).toEqual(['v1.0.0-beta.14']);
  });

  it('starts from the running version when the seen one is a local build', () => {
    expect(names(unseenVersions(versions, 'dev', 'v1.0.0-beta.10'))).toEqual([
      'v1.0.0-beta.10',
    ]);
  });

  it('shows only the latest version when the target is a local build', () => {
    expect(names(unseenVersions(versions, 'dev', 'dev'))).toEqual([
      'v1.0.0-beta.14',
    ]);
  });
});
