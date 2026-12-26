/**
 * Gets a Spotify token before the tests: reuses the saved one, else asks
 * the user to log in with the browser (OAuth PKCE: no password involved).
 */
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { CLIENT_ID, forget, ORIGIN, ROOT } from './config.mjs';
import { currentTokens, requestTokens } from './spotify.mjs';

const REDIRECT = `${ORIGIN}/callback`;
const WAIT_MS = 15 * 60_000;

function appScopes() {
  const source = readFileSync(resolve(ROOT, 'src/lib/spotify/auth.ts'), 'utf8');
  const list = /SCOPES = \[([\s\S]*?)\]/.exec(source)[1];
  return [...list.matchAll(/'([^']+)'/g)].map((match) => match[1]);
}

/** Resolves with the code from the browser, or from a pasted address. */
function waitForCode(url, state) {
  return new Promise((done, fail) => {
    /** @returns an error message, or null when it was the right address */
    const accept = (address) => {
      let params;
      try {
        params = new URL(address, REDIRECT).searchParams;
      } catch {
        return 'This is not an address.';
      }
      if (params.get('state') !== state)
        return 'This address belongs to another login: use the link above.';
      const code = params.get('code');
      finish(code ? null : new Error('Access was denied.'), code);
      return null;
    };
    const server = createServer((req, res) => {
      const { pathname } = new URL(req.url, REDIRECT);
      if (pathname === '/') return res.writeHead(302, { Location: url }).end();
      if (pathname !== '/callback') return res.writeHead(404).end();
      const error = accept(req.url);
      res
        .writeHead(error ? 400 : 200, {
          'Content-Type': 'text/plain; charset=utf-8',
          Connection: 'close',
        })
        .end(error ?? 'Done: close this tab and go back to the terminal.');
    });
    const input = createInterface({ input: process.stdin });
    input.on('line', (line) => {
      const error = line.trim() && accept(line.trim());
      if (error) console.log(error);
    });
    const timer = setTimeout(
      () => finish(new Error('Nobody logged in within 15 minutes.')),
      WAIT_MS,
    );
    const finish = (error, code) => {
      clearTimeout(timer);
      input.close();
      process.stdin.unref?.();
      server.close();
      if (error) fail(error);
      else done(code);
    };
    server.on('error', (error) =>
      finish(
        error.code === 'EADDRINUSE'
          ? new Error('Port 4200 is in use: stop the dev server to log in.')
          : error,
      ),
    );
    server.listen(4200, '127.0.0.1', () =>
      console.log(
        [
          '',
          'The tests use the real Spotify player: log in once.',
          '',
          `  1. Open ${ORIGIN}/ and accept.`,
          '  2. If the last page does not load, paste its address here.',
          '',
        ].join('\n'),
      ),
    );
  });
}

async function login() {
  if (!CLIENT_ID) throw new Error('Set VITE_SPOTIFY_CLIENT_ID in .env first.');
  const verifier = randomBytes(48).toString('base64url');
  const state = randomBytes(16).toString('base64url');
  const url = `https://accounts.spotify.com/authorize?${new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT_ID,
    scope: appScopes().join(' '),
    redirect_uri: REDIRECT,
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    state,
  })}`;
  await requestTokens({
    grant_type: 'authorization_code',
    code: await waitForCode(url, state),
    redirect_uri: REDIRECT,
    code_verifier: verifier,
  });
  console.log('Logged in.');
}

if (process.argv.includes('--forget')) {
  forget('tokens.json');
  console.log('Token deleted.');
} else {
  const saved = await currentTokens().catch((error) => {
    // Offline is not a reason to log in again; a refused token is.
    if (!error.rejected) throw error;
    forget('tokens.json');
    return null;
  });
  const missing =
    saved &&
    appScopes().some((scope) => !saved.scope.split(' ').includes(scope));
  if (!saved || missing) await login();
  else console.log('Using the saved Spotify login.');
}
