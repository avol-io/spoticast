// Checks notices/notices.json, the notices published by the notices workflow
// (and read by the app, src/features/notices/notices.ts). Run as a script it
// exits with an error when the file is invalid: node scripts/notices.mjs
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SOURCE = 'notices/notices.json';

const LANGUAGES = ['en', 'it'];
const CHANNELS = ['production', 'beta'];
const DATE = /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:\d{2}))?$/;

const isDate = (value) =>
  typeof value === 'string' &&
  DATE.test(value) &&
  !Number.isNaN(Date.parse(value));

export function validateNotices(notices) {
  if (!Array.isArray(notices)) throw new Error(`${SOURCE}: expected an array`);
  const ids = new Set();
  for (const notice of notices) {
    const where = `${SOURCE}: notice ${JSON.stringify(notice?.id)}`;
    if (typeof notice?.id !== 'string' || !notice.id)
      throw new Error(`${where}: missing id`);
    if (ids.has(notice.id)) throw new Error(`${where}: duplicate id`);
    ids.add(notice.id);
    if (!isDate(notice.date))
      throw new Error(`${where}: date must be an ISO date`);
    for (const field of ['title', 'body'])
      for (const language of LANGUAGES)
        if (
          typeof notice[field]?.[language] !== 'string' ||
          !notice[field][language].trim()
        )
          throw new Error(`${where}: missing "${field}.${language}"`);
    if (
      notice.channels !== undefined &&
      (!Array.isArray(notice.channels) ||
        notice.channels.length === 0 ||
        notice.channels.some((c) => !CHANNELS.includes(c)))
    )
      throw new Error(`${where}: channels must list ${CHANNELS.join(', ')}`);
    if (notice.until !== undefined && !isDate(notice.until))
      throw new Error(`${where}: until must be an ISO date`);
  }
  return notices;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = resolve(fileURLToPath(import.meta.url), '../..');
  validateNotices(JSON.parse(readFileSync(resolve(root, SOURCE), 'utf8')));
  console.log(`${SOURCE} is valid.`);
}
