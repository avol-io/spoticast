// "What's new" in the app: turns whats-new.json (hand-written, user-friendly
// entries, newest first) into the whats-new.json served next to the app, with
// the entries grouped by the version that first shipped them.
//
// Nobody writes version numbers: an entry belongs to the first tag of the
// channel whose whats-new.json contains its id (betas: vX.Y.Z-beta.N, so
// deploy to deploy; production: vX.Y.Z, so release to release). Entries no
// tag has yet belong to the version being built.
import { execFileSync } from 'node:child_process';

export const SOURCE = 'whats-new.json';
const TYPES = ['new', 'improved', 'fixed'];
const LANGUAGES = ['en', 'it'];
const BETA_TAG = /^v(\d+)\.(\d+)\.(\d+)-beta\.(\d+)$/;
const STABLE_TAG = /^v(\d+)\.(\d+)\.(\d+)$/;

/**
 * Checks the hand-written entries: unique ids, a known type, a text in every
 * language. Throws, so a broken file fails the build rather than the app.
 */
export function validate(entries) {
  if (!Array.isArray(entries)) throw new Error(`${SOURCE}: expected an array`);
  const ids = new Set();
  for (const entry of entries) {
    const where = `${SOURCE}: entry ${JSON.stringify(entry?.id)}`;
    if (typeof entry?.id !== 'string' || !entry.id)
      throw new Error(`${where}: missing id`);
    if (ids.has(entry.id)) throw new Error(`${where}: duplicate id`);
    ids.add(entry.id);
    if (!TYPES.includes(entry.type))
      throw new Error(`${where}: type must be one of ${TYPES.join(', ')}`);
    for (const language of LANGUAGES)
      if (typeof entry[language] !== 'string' || !entry[language].trim())
        throw new Error(`${where}: missing "${language}" text`);
    if (entry.since !== undefined && !BETA_TAG.test(entry.since))
      throw new Error(`${where}: since must be a vX.Y.Z-beta.N tag`);
  }
  return entries;
}

/** Tags of the channel, oldest first. */
export function channelTags(tags, channel) {
  const pattern = channel === 'beta' ? BETA_TAG : STABLE_TAG;
  const key = (tag) => tag.match(pattern).slice(1).map(Number);
  return tags
    .filter((tag) => pattern.test(tag))
    .sort((a, b) => {
      const [ka, kb] = [key(a), key(b)];
      const i = ka.findIndex((n, j) => n !== kb[j]);
      return i < 0 ? 0 : ka[i] - kb[i];
    });
}

/**
 * Groups the entries by version, newest first.
 *
 * - `tagged`: the channel's tags, oldest first, with their date and the ids
 *   their whats-new.json holds.
 * - `current`: the version being built and its date; it collects what no tag
 *   holds (it may itself be the newest tag).
 * - `since` pins an entry to a beta older than whats-new.json (history); the
 *   production channel ignores it.
 */
export function groupByVersion(entries, { channel, tagged, current }) {
  const beta = channel === 'beta';
  const versions = new Map(
    [...tagged, current].map(({ version, date }) => [
      version,
      { version, date, changes: [] },
    ]),
  );
  for (const entry of entries) {
    if (entry.beta && !beta) continue;
    const version =
      (beta && entry.since) ||
      tagged.find((tag) => tag.ids.has(entry.id))?.version ||
      current.version;
    if (!versions.has(version))
      versions.set(version, { version, date: undefined, changes: [] });
    versions.get(version).changes.push({
      type: entry.type,
      en: entry.en,
      it: entry.it,
    });
  }
  const order = channelTags([...versions.keys()], channel);
  const rank = (version) => {
    const i = order.indexOf(version);
    // The local build (e.g. v1.0.0-beta.13-2-gabc1234) comes after every tag.
    return i < 0 ? Infinity : i;
  };
  return [...versions.values()]
    .filter((v) => v.changes.length > 0)
    .sort((a, b) => rank(b.version) - rank(a.version));
}

function git(...args) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

/** Ids of whats-new.json at a tag (none when the file didn't exist yet). */
function idsAt(tag) {
  try {
    const entries = JSON.parse(git('show', `${tag}:${SOURCE}`));
    return new Set(Array.isArray(entries) ? entries.map((e) => e?.id) : []);
  } catch {
    return new Set();
  }
}

/**
 * Builds the served file from the working tree and the git tags. Without
 * tags (a shallow checkout) everything goes under the version being built.
 */
export function buildWhatsNew(entries, { channel, version, date }) {
  let tags = [];
  try {
    tags = channelTags(git('tag', '-l', 'v*').split('\n'), channel);
  } catch {
    // Not a git checkout.
  }
  const tagged = tags.map((tag) => ({
    version: tag,
    date: git('log', '-1', '--format=%cI', tag),
    ids: idsAt(tag),
  }));
  return groupByVersion(validate(entries), {
    channel,
    tagged,
    current: { version, date },
  });
}
