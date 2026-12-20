// Google Antigravity (`agy`) credentials.
//
// agy signs in to Google with OAuth and calls Cloud Code PA
// (`daily-cloudcode-pa.googleapis.com/v1internal:*`) with the access token as
// `Authorization: Bearer`. Measured on agy 1.6.1:
//
// - `agy login` opens Google's consent page for the CLI's login client
//   (LOGIN_CLIENT_ID below) with PKCE, scope `flexible-api`, `access_type=offline`
//   and the fixed redirect https://antigravity.google/oauth-callback, which shows
//   the code for the user to paste back.
// - The stored login is `{ token: { access_token, refresh_token, expiry, … },
//   auth_method, id_token_email }`: in the macOS Keychain (service `gemini`,
//   account `antigravity`, through /usr/bin/security with a `go-keyring-base64:`
//   prefix), else in ~/.gemini/antigravity-cli/antigravity-oauth-token (Linux,
//   SSH, AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1). It does not say which client
//   minted it.
// - agy renews that token at oauth2.googleapis.com/token with REFRESH_CLIENT_ID
//   and a client secret, form-encoded. Both of agy's clients are "installed app"
//   clients that Google refuses to serve without their secret.
//
// The secrets ship inside the agy binary and nowhere else, so they are not
// written into this repository: they are read from the agy binary on this
// machine and matched to their client by asking the token endpoint (see
// clientSecretFor).

import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname, delimiter } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import { proxyFetch } from './upstream-fetch.js';
import { tokenPairFromResponse } from './oauth.js';
import { envVar } from './brand.js';
import { openBrowser } from './login-flow.js';
import { safeLine } from './safe-text.js';
/** @typedef {import('./types.js').CodedError} CodedError */

const execFileAsync = promisify(execFile);

export const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const AUTHORIZE_ENDPOINT = 'https://accounts.google.com/o/oauth2/auth';
export const USERINFO_URL = 'https://www.googleapis.com/oauth2/v2/userinfo';
const REDIRECT_URI = 'https://antigravity.google/oauth-callback';
const LOGIN_SCOPE = 'https://www.googleapis.com/auth/flexible-api';
/** The client `agy login` signs in with. */
export const LOGIN_CLIENT_ID = '884354919052-36trc1jjb3tguiac32ov6cod268c5blh.apps.googleusercontent.com';
/** The client agy renews a stored login with, whichever client minted it. */
export const REFRESH_CLIENT_ID = '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com';

/** Where agy keeps a login when it does not use the OS keyring. */
export const DEFAULT_AGY_TOKEN_FILE = '~/.gemini/antigravity-cli/antigravity-oauth-token';
/** `importFrom` value that reads agy's own login: the Keychain on macOS, else the file. */
export const AGY_STORE = 'agy';
const KEYRING_PREFIX = 'go-keyring-base64:';

// The credential `teamclaude run --agy` seeds for an agy that is not signed in.
// It authenticates nothing: the proxy answers agy's renewal of it and its
// userinfo lookup itself, and replaces it on every Cloud Code request with the
// token of the pool account that serves the request. Never sent to Google.
export const PLACEHOLDER_ACCESS_TOKEN = 'teamclaude-agy-placeholder-access';
export const PLACEHOLDER_REFRESH_TOKEN = 'teamclaude-agy-placeholder-refresh';
const PLACEHOLDER_EMAIL = 'pool@teamclaude.invalid';
// The scopes a renewal by REFRESH_CLIENT_ID reports, given back on the
// placeholder's renewal so it reads like a real one.
const PLACEHOLDER_SCOPES = [
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/cclog',
  'https://www.googleapis.com/auth/experimentsandconfigs',
].join(' ');

const resolveHome = (/** @type {string} */ p, home = homedir()) => p.replace(/^~(?=$|\/)/, home);

/**
 * Parse a stored agy login, from the Keychain or the token file.
 * Accepts the current `{ token: {...} }` wrapper and a bare oauth2 token.
 * @param {string} raw
 */
export function parseAgyLogin(raw) {
  let text = String(raw || '').trim();
  if (text.startsWith(KEYRING_PREFIX)) text = Buffer.from(text.slice(KEYRING_PREFIX.length), 'base64').toString('utf8');
  const data = JSON.parse(text);
  const token = data?.token && typeof data.token === 'object' ? data.token : data;
  const expiry = Date.parse(token?.expiry);
  return {
    accessToken: token?.access_token,
    refreshToken: token?.refresh_token,
    expiresAt: Number.isFinite(expiry) ? expiry : null,
    email: typeof data?.id_token_email === 'string' ? data.id_token_email : undefined,
    authMethod: typeof data?.auth_method === 'string' ? data.auth_method : undefined,
  };
}

/** @param {{ exec?: typeof execFileAsync }} [opts] */
async function readAgyKeychain({ exec = execFileAsync } = {}) {
  const { stdout } = await exec('/usr/bin/security', ['find-generic-password', '-s', 'gemini', '-a', 'antigravity', '-w']);
  return stdout;
}

/**
 * Read an agy login. `from` is `agy` (agy's own store: the Keychain on macOS,
 * falling back to the token file) or a path to a token file.
 *
 * A placeholder seeded by `teamclaude run --agy` is refused: pooling it would
 * hand Google a token that means nothing.
 * @param {string} [from]
 * @param {{ home?: string, platform?: string, readKeychain?: () => Promise<string> }} [opts]
 */
export async function importAntigravityCredentials(from = AGY_STORE, { home = homedir(), platform = process.platform, readKeychain = readAgyKeychain } = {}) {
  let raw = null;
  let keychainErr = null;
  if (from === AGY_STORE && platform === 'darwin') {
    try { raw = await readKeychain(); } catch (err) { keychainErr = err; }
  }
  if (!raw) {
    const path = resolveHome(from === AGY_STORE ? DEFAULT_AGY_TOKEN_FILE : from, home);
    try {
      raw = await readFile(path, 'utf8');
    } catch (err) {
      const why = keychainErr ? `; the macOS Keychain item gemini/antigravity could not be read either (${safeLine(keychainErr.message, 120)})` : '';
      throw new Error(`no agy login at ${path}: ${err.code === 'ENOENT' ? 'file not found' : safeLine(err.message, 120)}${why}`);
    }
  }
  const { accessToken, refreshToken, expiresAt, email } = parseAgyLogin(raw);
  if (refreshToken === PLACEHOLDER_REFRESH_TOKEN) {
    throw new Error('that agy login is the TeamClaude placeholder, not a Google account: sign agy in first (agy login), or use teamclaude login --antigravity');
  }
  return { accessToken, refreshToken, expiresAt, ...(email ? { email } : {}) };
}

// ── Client secrets ──────────────────────────────────────────────────────────

/** Where to look for the agy binary, in order. */
export function agyBinaryCandidates(env = process.env, home = homedir()) {
  const out = [];
  const pinned = envVar('AGY_BIN', env);
  if (pinned) out.push(resolveHome(pinned, home));
  for (const dir of String(env.PATH || '').split(delimiter)) if (dir) out.push(join(dir, 'agy'));
  out.push(join(home, '.local', 'bin', 'agy'), '/opt/agent-tools/bin/agy', '/usr/local/bin/agy');
  return [...new Set(out)];
}

/** @type {Map<string, Promise<string>>} */
const secretCache = new Map();

/**
 * Whether the token endpoint takes `secret` as `clientId`'s: a refresh with a
 * made-up token comes back `invalid_grant` for the right secret and
 * `invalid_client` for a wrong one. Nothing is minted either way.
 * @param {string} clientId
 * @param {string} secret
 * @param {{ fetchImpl?: typeof proxyFetch, routing?: any }} [opts]
 */
async function secretMatches(clientId, secret, { fetchImpl = proxyFetch, routing = null } = {}) {
  const res = await fetchImpl(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({ client_id: clientId, client_secret: secret, grant_type: 'refresh_token', refresh_token: 'teamclaude-client-probe' }).toString(),
    signal: AbortSignal.timeout(15_000),
    routing,
  });
  const text = await res.text();
  let error = null;
  try { error = JSON.parse(text)?.error ?? null; } catch { /* not JSON */ }
  return error === 'invalid_grant';
}

/**
 * The client secret Google expects with `clientId`: from the agy binary on this
 * machine (TEAMCLAUDE_AGY_BIN, then PATH and the usual install places), matched
 * by secretMatches. Memoised per client for the life of the process; a failure
 * is not, so a later call can find an agy installed since.
 * @param {string} clientId
 * @param {{ env?: NodeJS.ProcessEnv, home?: string, read?: (p: string) => Promise<Buffer>, match?: typeof secretMatches }} [opts]
 * @returns {Promise<string>}
 */
export function clientSecretFor(clientId, { env = process.env, home = homedir(), read = (p) => readFile(p), match = secretMatches } = {}) {
  const cached = secretCache.get(clientId);
  if (cached) return cached;
  const found = (async () => {
    const tried = [];
    for (const path of agyBinaryCandidates(env, home)) {
      if (!existsSync(path)) continue;
      tried.push(path);
      let bytes;
      try { bytes = await read(path); } catch { continue; }
      const candidates = [...new Set(bytes.toString('latin1').match(/GOCSPX-[A-Za-z0-9_-]{28}/g) || [])];
      for (const secret of candidates) {
        if (await match(clientId, secret)) return secret;
      }
    }
    throw new Error(tried.length
      ? `none of the client secrets in ${tried.join(', ')} is accepted for the Antigravity client ${clientId.split('-')[0]}`
      : 'no agy binary found to read the Antigravity client secret from: install agy, or point TEAMCLAUDE_AGY_BIN at it');
  })();
  secretCache.set(clientId, found);
  found.catch(() => secretCache.delete(clientId));
  return found;
}

// ── Refresh ─────────────────────────────────────────────────────────────────

/**
 * Renew an Antigravity access token. Same contract as the Anthropic and Codex
 * refreshes: `{ accessToken, refreshToken, expiresAt }`, the refresh token kept
 * as is since Google does not rotate it.
 *
 * `clientId` is the client the account's token belongs to when known (a
 * `teamclaude login --antigravity` stores LOGIN_CLIENT_ID); otherwise agy's own
 * choice, REFRESH_CLIENT_ID, with LOGIN_CLIENT_ID tried once if Google says
 * the token is not that client's.
 * @param {string} refreshToken
 * @param {{ clientId?: string|null }} [client]
 * @param {import('./account-routing.js').RoutingProxy|null} [routing]
 * @param {{ budgetMs?: number }} [opts]
 */
export async function refreshAntigravityToken(refreshToken, { clientId = null } = {}, routing = null, { budgetMs = Infinity } = {}) {
  const timeoutMs = Math.min(Number(envVar('REFRESH_TIMEOUT_MS')) || 30_000, budgetMs);
  if (!(timeoutMs > 0)) throw new Error('Antigravity token refresh ran out of time');
  const clients = clientId ? [clientId] : [REFRESH_CLIENT_ID, LOGIN_CLIENT_ID];
  /** @type {CodedError|null} */
  let last = null;
  for (const id of clients) {
    const secret = await clientSecretFor(id);
    const res = await proxyFetch(TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ client_id: id, client_secret: secret, grant_type: 'refresh_token', refresh_token: refreshToken }).toString(),
      signal: AbortSignal.timeout(timeoutMs),
      routing,
    });
    if (res.ok) return { ...tokenPairFromResponse(await res.json(), { previousRefreshToken: refreshToken }), clientId: id };
    const text = await res.text();
    let error = null;
    try { error = JSON.parse(text)?.error ?? null; } catch { /* not JSON */ }
    last = /** @type {CodedError} */ (new Error(`Antigravity token refresh failed (${res.status}): ${safeLine(text, 300)}`));
    last.status = res.status;
    // Only `invalid_grant` is the refresh token itself refused (see isRefreshRejection).
    /** @type {any} */ (last).grantRefused = error === 'invalid_grant';
    if (error !== 'unauthorized_client') break;
  }
  throw last;
}

// ── Sign-in ─────────────────────────────────────────────────────────────────

/** @param {{ state: string, codeChallenge: string }} args */
export function buildAntigravityAuthUrl({ state, codeChallenge }) {
  const url = new URL(AUTHORIZE_ENDPOINT);
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('client_id', LOGIN_CLIENT_ID);
  url.searchParams.set('code_challenge', codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('prompt', 'consent');
  url.searchParams.set('redirect_uri', REDIRECT_URI);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', LOGIN_SCOPE);
  url.searchParams.set('state', state);
  return url.toString();
}

/**
 * The authorization code in what the user pasted: the code itself, or the
 * callback URL it came on (whose state must match).
 * @param {string} input
 * @param {string} expectedState
 * @returns {string|null}
 */
export function parseAntigravityCallback(input, expectedState) {
  const text = String(input || '').trim();
  if (!text) return null;
  if (/^https?:\/\//i.test(text)) {
    const url = new URL(text);
    const error = url.searchParams.get('error');
    if (error) throw new Error(`Google refused the sign-in: ${safeLine(error, 80)}`);
    const state = url.searchParams.get('state');
    if (state && state !== expectedState) throw new Error('that callback URL belongs to another sign-in attempt (state mismatch)');
    return url.searchParams.get('code');
  }
  return text;
}

/** @param {string} accessToken @param {any} [routing] */
export async function fetchGoogleEmail(accessToken, routing = null) {
  const res = await proxyFetch(USERINFO_URL, { headers: { Authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(15_000), routing });
  if (!res.ok) return undefined;
  const data = await res.json().catch(() => null);
  return typeof data?.email === 'string' ? data.email : undefined;
}

/**
 * Sign a Google account in to Antigravity from a terminal, the way `agy login
 * --no-browser` does: show the consent link, take the code the callback page
 * shows, exchange it with PKCE. Returns the credential shape the import does.
 * @param {{ noBrowser?: boolean, routing?: any, input?: NodeJS.ReadableStream, output?: NodeJS.WritableStream }} [opts]
 */
export async function loginAntigravity({ noBrowser = false, routing = null, input = process.stdin, output = process.stderr } = {}) {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const state = randomBytes(16).toString('base64url');
  const url = buildAntigravityAuthUrl({ state, codeChallenge: challenge });
  output.write(`\nOpen this URL in a browser and sign in with the Google account to pool:\n\n  ${url}\n\n`);
  if (!noBrowser) openBrowser(url);
  const rl = createInterface({ input, output });
  /** @type {string|null} */
  let code = null;
  try {
    while (!code) {
      const answer = await new Promise((resolve) => rl.question('Paste the authorization code (or the full callback URL): ', resolve));
      try { code = parseAntigravityCallback(String(answer), state); } catch (err) { output.write(`${err instanceof Error ? err.message : err}\n`); }
    }
  } finally {
    rl.close();
  }
  const secret = await clientSecretFor(LOGIN_CLIENT_ID);
  const res = await proxyFetch(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({ client_id: LOGIN_CLIENT_ID, client_secret: secret, code, code_verifier: verifier, grant_type: 'authorization_code', redirect_uri: REDIRECT_URI }).toString(),
    signal: AbortSignal.timeout(30_000),
    routing,
  });
  if (!res.ok) throw new Error(`Antigravity token exchange failed (${res.status}): ${safeLine(await res.text(), 300)}`);
  const tokens = tokenPairFromResponse(await res.json());
  if (!tokens.refreshToken) throw new Error('Google returned no refresh token for this sign-in');
  return { ...tokens, clientId: LOGIN_CLIENT_ID, email: await fetchGoogleEmail(tokens.accessToken, routing) };
}

// ── Placeholder login for a pooled agy ──────────────────────────────────────

/** Whether a request's Authorization header carries the placeholder. */
export function isPlaceholderBearer(value) {
  return typeof value === 'string' && value.trim() === `Bearer ${PLACEHOLDER_ACCESS_TOKEN}`;
}

/** Whether a token-endpoint form body renews the placeholder. */
export function isPlaceholderRefresh(body) {
  try { return new URLSearchParams(Buffer.from(body || '').toString('utf8')).get('refresh_token') === PLACEHOLDER_REFRESH_TOKEN; }
  catch { return false; }
}

/** The token endpoint's answer to a renewal of the placeholder. */
export function placeholderTokenResponse() {
  return { access_token: PLACEHOLDER_ACCESS_TOKEN, expires_in: 3599, token_type: 'Bearer', scope: PLACEHOLDER_SCOPES };
}

/** The userinfo answer for the placeholder: the pool, not one person. */
export function placeholderUserinfo(email = PLACEHOLDER_EMAIL) {
  return { id: '0', email, verified_email: true, name: 'TeamClaude pool', given_name: 'TeamClaude', family_name: 'pool', picture: '' };
}

/**
 * Seed agy's token file with the placeholder, unless it already holds a login.
 * Returns what it found: `seeded`, `placeholder` (already seeded) or `login`
 * (a real login is there and is left alone).
 * @param {{ home?: string }} [opts]
 */
export async function seedPlaceholderLogin({ home = homedir() } = {}) {
  const path = resolveHome(DEFAULT_AGY_TOKEN_FILE, home);
  try {
    const current = parseAgyLogin(await readFile(path, 'utf8'));
    if (current.refreshToken === PLACEHOLDER_REFRESH_TOKEN) return 'placeholder';
    if (current.refreshToken) return 'login';
  } catch { /* absent or unreadable: seed it */ }
  const body = JSON.stringify({
    token: { access_token: PLACEHOLDER_ACCESS_TOKEN, token_type: 'Bearer', refresh_token: PLACEHOLDER_REFRESH_TOKEN, expiry: '2099-01-01T00:00:00Z' },
    auth_method: 'consumer',
    id_token_email: PLACEHOLDER_EMAIL,
  });
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp${process.pid}`;
  await writeFile(tmp, body, { mode: 0o600 });
  await rename(tmp, path);
  return 'seeded';
}

/**
 * What agy on this machine would sign in with: `login` (a Google login, in the
 * Keychain or the token file), `placeholder` (seeded by `run --agy`) or `none`.
 * @param {{ env?: NodeJS.ProcessEnv, home?: string, platform?: string, readKeychain?: () => Promise<string> }} [opts]
 */
export async function agyLoginState({ env = process.env, home = homedir(), platform = process.platform, readKeychain = readAgyKeychain } = {}) {
  if (platform === 'darwin' && env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE !== '1') {
    try {
      const stored = parseAgyLogin(await readKeychain());
      if (stored.refreshToken && stored.refreshToken !== PLACEHOLDER_REFRESH_TOKEN) return 'login';
    } catch { /* no Keychain item: the file decides */ }
  }
  try {
    const stored = parseAgyLogin(await readFile(resolveHome(DEFAULT_AGY_TOKEN_FILE, home), 'utf8'));
    if (stored.refreshToken === PLACEHOLDER_REFRESH_TOKEN) return 'placeholder';
    if (stored.refreshToken) return 'login';
  } catch { /* absent or unreadable */ }
  return 'none';
}

// ── Quota refusals ──────────────────────────────────────────────────────────

/**
 * Parse a Google duration (`"3723.4s"`, `"1h2m3s"`) into seconds, or null.
 * @param {unknown} value
 */
function durationSeconds(value) {
  if (typeof value !== 'string') return null;
  const plain = /^(\d+(?:\.\d+)?)s$/.exec(value.trim());
  if (plain) return Number(plain[1]);
  const parts = /^(?:(\d+)h)?(?:(\d+)m(?!s))?(?:(\d+(?:\.\d+)?)s)?$/.exec(value.trim());
  if (!parts || !value.trim()) return null;
  return (Number(parts[1] || 0) * 3600) + (Number(parts[2] || 0) * 60) + Number(parts[3] || 0);
}

/**
 * What a Cloud Code 429 says about the account. Google answers a spent quota
 * with `RESOURCE_EXHAUSTED` and a `google.rpc.ErrorInfo` whose reason is
 * `QUOTA_EXHAUSTED` (metadata `quotaResetDelay`, `quotaResetTimeStamp`), often
 * beside a `google.rpc.RetryInfo` `retryDelay`; a short throttle says
 * `RATE_LIMIT_EXCEEDED`. Returns `{ quota: true, resetSeconds }` for a spent
 * quota (resetSeconds null when not stated), `{ quota: false }` otherwise, and
 * null for a body that is not a Google error.
 * @param {Buffer|string|null|undefined} bytes
 * @param {number} [now]
 */
export function antigravityQuotaRefusal(bytes, now = Date.now()) {
  let error;
  try { error = JSON.parse(Buffer.from(bytes || '').toString('utf8'))?.error; } catch { return null; }
  if (!error || typeof error !== 'object') return null;
  const details = Array.isArray(error.details) ? error.details : [];
  const info = details.find((d) => typeof d?.['@type'] === 'string' && d['@type'].endsWith('google.rpc.ErrorInfo'));
  const retry = details.find((d) => typeof d?.['@type'] === 'string' && d['@type'].endsWith('google.rpc.RetryInfo'));
  const reason = typeof info?.reason === 'string' ? info.reason : '';
  const message = typeof error.message === 'string' ? error.message : '';
  const quota = /QUOTA_EXHAUSTED|QUOTA_EXCEEDED/.test(reason)
    || (!reason && error.status === 'RESOURCE_EXHAUSTED' && /quota/i.test(message));
  if (!quota) return { quota: false };
  const stamp = Date.parse(info?.metadata?.quotaResetTimeStamp);
  const resetSeconds = durationSeconds(info?.metadata?.quotaResetDelay)
    ?? (Number.isFinite(stamp) ? Math.max(0, (stamp - now) / 1000) : null)
    ?? durationSeconds(retry?.retryDelay);
  return { quota: true, resetSeconds: resetSeconds == null ? null : Math.ceil(resetSeconds) };
}
