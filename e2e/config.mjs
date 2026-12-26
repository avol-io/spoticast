import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const env = existsSync(resolve(root, '.env'))
  ? readFileSync(resolve(root, '.env'), 'utf8')
  : '';
const setting = (name, fallback = '') =>
  process.env[name] ??
  env.match(new RegExp(`^${name}=["']?([^"'\\r\\n]*)`, 'm'))?.[1] ??
  fallback;

export const ROOT = root;
export const ORIGIN = 'http://127.0.0.1:4200';
export const CLIENT_ID = setting('VITE_SPOTIFY_CLIENT_ID');
/** The only podcast the tests may play, queue and archive (La Zanzara). */
export const SHOW_ID = setting('E2E_SHOW_ID', '2xQtCpDNsCQNC3ORZyAclC');
/** Name of a Connect device for the tests on another device; empty: skipped. */
export const REMOTE_DEVICE = setting('E2E_DEVICE');

/** Tokens, browser profile and the list of test playlists; never committed. */
const dir = resolve(import.meta.dirname, '.state');
mkdirSync(dir, { recursive: true, mode: 0o700 });
export const statePath = (name) => resolve(dir, name);
export const load = (name, fallback) =>
  existsSync(statePath(name))
    ? JSON.parse(readFileSync(statePath(name), 'utf8'))
    : fallback;
export const save = (name, value) =>
  writeFileSync(statePath(name), JSON.stringify(value, null, 1), {
    mode: 0o600,
  });
export const forget = (name) =>
  rmSync(statePath(name), { recursive: true, force: true });
