// Backend providers.
//
// TeamClaude was built around one upstream (Anthropic), so the things that
// differ per backend — which host to reach, how to present the account's
// credential, which request paths belong to it — were inlined at the call
// sites. Adding a second subscription backend (OpenAI's Codex) makes those the
// axis of variation, so they live here instead.
//
// This is deliberately NOT a translation layer. Each provider is a passthrough:
// the client speaks that provider's own protocol and the body is forwarded
// untouched. All that changes is which account's credential is injected, and
// where the request is sent. Converting between provider protocols would mean
// re-serialising tool calls, streaming events and cache breakpoints, which is
// exactly the fidelity loss this proxy exists to avoid.

import { classificationPath } from './classification-path.js';
import { envVar } from './brand.js';

/** Providers keyed by the value used in an account's `provider` field. */
export const PROVIDERS = {
  anthropic: {
    id: 'anthropic',
    label: 'Anthropic',
    upstream: 'https://api.anthropic.com',
    // Anthropic pins the account inside the request body (metadata.user_id),
    // so the body rewrites apply here and only here.
    rewritesBody: true,
    // No provider opinion on the header wait: a streamed completion delivers
    // its first token in seconds, so the fleet default already fits.
    headersTimeoutMs: null,
  },
  // Zhipu's GLM behind its Anthropic-compatible endpoint: the client speaks the
  // Messages API unchanged and an API key authenticates it, so this is the same
  // passthrough as Anthropic minus the Anthropic-only body rewrites.
  glm: {
    id: 'glm',
    label: 'GLM',
    upstream: 'https://open.bigmodel.cn/api/anthropic',
    rewritesBody: false,
    // A GLM reasoning turn holds the response head open the way the ChatGPT
    // backend does (see codex below), and for longer on a large context.
    headersTimeoutMs: 600_000,
  },
  codex: {
    id: 'codex',
    label: 'Codex',
    // A Codex subscription authenticates against the ChatGPT backend, not the
    // API platform: the OAuth token is a ChatGPT token and api.openai.com
    // rejects it with "Missing scopes: api.responses.write".
    upstream: 'https://chatgpt.com',
    // OpenAI carries the account in a request header, so no body rewrite is
    // needed — and the Anthropic-specific tool-pair repair would be wrong to
    // apply to a Responses API body.
    rewritesBody: false,
    // The ChatGPT backend holds the response head open while the model
    // reasons, so time-to-first-byte here measures the length of the reasoning
    // rather than the health of the socket: a large-context turn passes two
    // minutes before its first byte and is still perfectly alive. Cutting it
    // does not degrade gracefully either — the client re-sends, pays for a
    // fresh reasoning run, and hits the same wall, so one short deadline turns
    // into a loop of them. Five minutes is the wait that keeps the
    // dead-socket guard useful while leaving a long reasoning turn alone.
    headersTimeoutMs: 300_000,
  },
  // Google Antigravity (`agy`): a Google AI subscription signed in with OAuth,
  // spent through Cloud Code PA's `v1internal` API. The account is the bearer
  // token alone, so nothing in the body changes.
  antigravity: {
    id: 'antigravity',
    label: 'Antigravity',
    upstream: 'https://daily-cloudcode-pa.googleapis.com',
    rewritesBody: false,
    // A streamed turn holds the response head while the model thinks, as the
    // ChatGPT backend does.
    headersTimeoutMs: 300_000,
  },
};

export const DEFAULT_PROVIDER = 'anthropic';

/**
 * The provider an account belongs to. Accounts written before providers
 * existed have no `provider` field and are Anthropic, so the default keeps
 * every existing config working untouched.
 *
 * @param {Record<string, any>|null|undefined} account
 * @returns {keyof typeof PROVIDERS}
 */
export function providerOf(account) {
  const id = account?.provider;
  return (id && PROVIDERS[id]) ? id : DEFAULT_PROVIDER;
}

/**
 * Whether an account is a SUBSCRIPTION, and therefore tied to the app whose plan
 * it belongs to.
 *
 * An OAuth login is one: a Claude Max token is issued to Claude and a ChatGPT
 * token to Codex, and neither plan can be spent by the other's client. Those
 * accounts are partitioned by provider, strictly.
 *
 * An API key is not. It is metered capacity rather than a seat — nothing about
 * it says which app may spend it — so it stays eligible for any caller, unless
 * its config binds it to a provider (see isProviderBound). That is
 * what lets a third-party backend (a `upstream` + `modelMap` account) serve
 * whichever app is asking, instead of being fenced off by a provider field it
 * never set.
 */
export function isSubscriptionAccount(account) {
  return account?.type === 'oauth';
}

/**
 * Whether upstream can bill `account` past its plan limits: a subscription
 * login, Anthropic's ("extra usage") or Codex's (ChatGPT credits). An API key
 * has no plan limit to serve past, and a third-party backend (`upstream`) is
 * metered by someone else. Says nothing about the operator's opt-in
 * (`allowExtraUsage`); works on a config entry and on a manager account alike.
 *
 * @param {Record<string, any>|null|undefined} account
 */
export function canBillPastPlan(account) {
  if (account?.type !== 'oauth' || account.upstream) return false;
  const provider = providerOf(account);
  return provider === DEFAULT_PROVIDER || provider === 'codex';
}

/**
 * Whether an account's config binds it to its provider: `providerBound` when
 * set, else whether the entry names a `provider` at all. An entry that says
 * `"provider": "glm"` is a GLM key, and spending it on a Claude or Codex
 * request would send that request to the wrong backend.
 *
 * Read off the config entry. The live account carries it as `providerBound`,
 * because makeAccount writes `provider` onto every account.
 *
 * @param {Record<string, any>|null|undefined} acct
 * @returns {boolean}
 */
export function accountProviderBound(acct) {
  return typeof acct?.providerBound === 'boolean' ? acct.providerBound : Object.hasOwn(acct ?? {}, 'provider');
}

/**
 * Whether `account` serves only its own provider's requests: every
 * subscription, and an API key whose config binds it (accountProviderBound).
 *
 * @param {Record<string, any>|null|undefined} account
 * @returns {boolean}
 */
export function isProviderBound(account) {
  return isSubscriptionAccount(account) || accountProviderBound(account);
}

/**
 * Whether `account` is a candidate for a request arriving on `provider`'s path.
 *
 * The partition above, stated as the predicate rather than as its complement,
 * because two places need it and they must not drift: selection expresses it as
 * an exclusion (`_excludeOtherProviders`), while the exhaustion report needs the
 * set itself — how many accounts the request could ever have landed on, and
 * whose windows may speak for when it becomes servable again.
 *
 * @param {Record<string, any>|null|undefined} account
 * @param {string} provider
 * @returns {boolean}
 */
export function canServeProvider(account, provider) {
  return providerOf(account) === provider || !isProviderBound(account);
}

// The hosts each provider is reached on, for MITM interception.
//
// MITM is the mode that works without the client cooperating: a CLI that only
// honours HTTPS_PROXY has no base-URL to redirect, so if the proxy will not
// intercept the provider's host, that provider is simply unreachable through
// it. Codex is exactly that case.
const PROVIDER_HOSTS = {
  'api.anthropic.com': 'anthropic',
  'open.bigmodel.cn': 'glm',
  'chatgpt.com': 'codex',
  'daily-cloudcode-pa.googleapis.com': 'antigravity',
  'aicode.googleapis.com': 'antigravity',
};

// Hosts an agy signed in with the placeholder login (antigravity-auth.js)
// reaches besides Cloud Code: it renews the placeholder at the token endpoint
// and looks its owner up at userinfo. Intercepted with the Antigravity hosts;
// the proxy answers the placeholder's calls itself and relays every other
// request to the host as sent, on the client's own credential.
const ANTIGRAVITY_AUX_HOSTS = ['oauth2.googleapis.com', 'www.googleapis.com'];

/**
 * The origin an intercepted Antigravity request goes back to: the host agy
 * asked for. agy reaches two Google APIs with the same token, Cloud Code
 * (`v1internal:*`) and AI Code (`aicode.googleapis.com`, `v1alpha:*`,
 * `v1main:*`), so on these hosts the host, not the path, says which pool
 * serves the request and where it is sent. Null for any other host.
 * @param {string|null|undefined} host
 */
export function antigravityOriginFor(host) {
  return host && PROVIDER_HOSTS[host] === 'antigravity' ? `https://${host}` : null;
}

/** Whether `host` is one of the Antigravity placeholder helper hosts. */
export function isAntigravityAuxHost(host) {
  return ANTIGRAVITY_AUX_HOSTS.includes(host);
}

// Hosts adjacent to a provider that must NOT be intercepted.
//
// `ab.chatgpt.com` is OpenAI's own telemetry/experiment endpoint. It carries no
// inference, nothing here would rewrite, and terminating it would mean
// presenting our leaf for a host we have no reason to read — so it is
// blind-tunnelled like any unrelated host. Listed rather than left to fall
// through, because `chatgpt.com` matching by suffix would otherwise swallow it.
const NEVER_INTERCEPT = new Set(['ab.chatgpt.com']);

/**
 * The provider reached on `host`, or null when the host is not one we intercept.
 *
 * Exact match, never a suffix: a subdomain of a provider is a different service
 * (see NEVER_INTERCEPT), and matching loosely would have the proxy terminate TLS
 * for hosts nobody asked it to read.
 */
export function providerForHost(host) {
  if (!host || NEVER_INTERCEPT.has(host)) return null;
  return PROVIDER_HOSTS[host] || null;
}

/** Whether `host` is one we deliberately refuse to intercept. */
export function isNeverIntercepted(host) {
  return NEVER_INTERCEPT.has(host);
}

/** Hosts to intercept for the providers this config actually uses. */
export function interceptHostsFor(accounts = []) {
  const wanted = new Set();
  for (const [host, id] of Object.entries(PROVIDER_HOSTS)) {
    // Anthropic is always intercepted — it is the default provider and the
    // configured `upstream` may name a different host anyway. A non-default
    // provider is intercepted only when an account actually uses it, so an
    // Anthropic-only fleet never has its ChatGPT traffic terminated.
    if (id === DEFAULT_PROVIDER || accounts.some(a => providerOf(a) === id)) wanted.add(host);
  }
  if (accounts.some(a => providerOf(a) === 'antigravity')) for (const host of ANTIGRAVITY_AUX_HOSTS) wanted.add(host);
  return [...wanted];
}

/** Whether `id` names a provider we know how to talk to. */
export function isKnownProvider(id) {
  return Object.hasOwn(PROVIDERS, id);
}

// Request paths that belong to Codex rather than Anthropic.
//
// The Codex CLI appends `/responses` and `/models` to whatever `base_url` it is
// given, so pointing it at `<proxy>/backend-api/codex` makes it emit exactly
// the paths the ChatGPT backend already expects. That keeps this a pure
// passthrough — the proxy forwards the path verbatim and never rewrites it —
// and it keeps the Codex namespace clearly separated from Anthropic's `/v1/*`.
const CODEX_PATHS = ['/backend-api/codex'];

// Cloud Code PA's RPCs are `POST /v1internal:<method>` (and a few
// `/v1internal/…` resources). agy pointed at the proxy by CLOUD_CODE_URL, or
// intercepted on daily-cloudcode-pa.googleapis.com, sends exactly these.
const ANTIGRAVITY_PATH = /^\/v1internal(?:[:/]|$)/;

const GLM_MODEL = /^glm(?:-|$)/i;
const CLAUDE_MODEL = /^claude(?:-|$)/i;

/**
 * Which provider should serve a request path.
 *
 * This is what lets one port serve both CLIs: Claude Code posts to
 * `/v1/messages` and Codex to `/backend-api/codex/responses`, so the path alone
 * says which pool of accounts is eligible. No second listener, no
 * client-supplied hint that could disagree with the body.
 *
 * The one exception is the model: a `glm-*` model can only be served by a GLM
 * account, so it selects the GLM pool whatever path it arrived on. With
 * TEAMCLAUDE_ALL_ANTHROPIC_TO_GLM=1 every `claude-*` model goes there too — a
 * switch for moving a whole fleet onto GLM without touching the clients, whose
 * model ids the GLM account's `modelMap` (a `"*"` key included) translates.
 */
export function providerForPath(url, model = null) {
  // Antigravity serves Claude models too, under its own path: its body's model
  // must not draw it into the GLM switch below.
  if (ANTIGRAVITY_PATH.test(classificationPath(url))) return 'antigravity';
  if (typeof model === 'string') {
    if (GLM_MODEL.test(model)) return 'glm';
    if (envVar('ALL_ANTHROPIC_TO_GLM') === '1' && CLAUDE_MODEL.test(model)) return 'glm';
  }
  // Read on the classification path, never rewritten: the request goes out with
  // the path exactly as it arrived, so this test has to read it the way the
  // parser and the receiving server will. Otherwise
  // `/backend-api/codex/..%2fconversations` classifies as Codex and lands
  // somewhere else entirely, and `/backend-api\codex/responses` — which
  // `new URL()` folds to a Codex path before sending it — does not classify as
  // Codex at all, so it draws the wrong pool's credential.
  const path = classificationPath(url);
  return CODEX_PATHS.some(p => path === p || path.startsWith(`${p}/`))
    ? 'codex'
    : DEFAULT_PROVIDER;
}

/**
 * Put the account's credential on an outgoing request.
 *
 * Mutates `headers` in place, mirroring how the forward path already builds
 * them. Returns nothing: the caller owns the object.
 *
 * - Anthropic OAuth, Codex and Antigravity use `Authorization: Bearer`.
 * - Anthropic API keys and GLM use `x-api-key`.
 * - Codex additionally needs `ChatGPT-Account-Id`, which is how OpenAI scopes
 *   a token to one ChatGPT account. It is the direct counterpart of the
 *   `account_uuid` that the Anthropic path patches into the request body —
 *   a header here, so no body rewrite is involved.
 */
export function applyAuthHeaders(headers, account) {
  const provider = providerOf(account);
  if (provider === 'glm') {
    headers['x-api-key'] = account.credential;
    return;
  }
  if (provider === 'codex') {
    headers['authorization'] = `Bearer ${account.credential}`;
    if (account.accountId) headers['chatgpt-account-id'] = account.accountId;
    return;
  }
  if (provider === 'antigravity') {
    headers['authorization'] = `Bearer ${account.credential}`;
    return;
  }
  if (account.type === 'oauth') {
    headers['authorization'] = `Bearer ${account.credential}`;
  } else {
    headers['x-api-key'] = account.credential;
  }
}

/** Where a local-AI account lives, for the questions asked of its upstream
 * before a request is sent (is it Anthropic? is it loopback?). */
export const LOCAL_AI_UPSTREAM = 'http://127.0.0.1';

/**
 * Upstream base URL for an account: its own override first, then the
 * provider's default, then the configured Anthropic upstream.
 *
 * The configured `upstream` stays the Anthropic default rather than a global
 * one, because it predates providers and existing configs set it meaning
 * "where Anthropic lives". Applying it to Codex would silently send OpenAI
 * traffic to an Anthropic host.
 */
export function upstreamFor(account, configuredUpstream) {
  // A local-AI account is served by the managed oxinfer instance on loopback;
  // the request path puts its real address in (server.js forwardRequest), so
  // this only answers where it lives: never the fleet upstream.
  if (account?.localAI) return LOCAL_AI_UPSTREAM;
  if (account?.upstream) return account.upstream;
  const provider = providerOf(account);
  if (provider !== DEFAULT_PROVIDER) return PROVIDERS[provider].upstream;
  return configuredUpstream || PROVIDERS.anthropic.upstream;
}

/** Whether the Anthropic-only body rewrites apply to this account. */
export function rewritesBody(account) {
  return PROVIDERS[providerOf(account)].rewritesBody;
}

/**
 * How long to wait for this account's upstream to send response HEADERS, when
 * nothing more specific has been asked for.
 *
 * `null` means the provider has no opinion and the fleet default applies. The
 * number is a default, not a setting: `TEAMCLAUDE_UPSTREAM_HEADERS_TIMEOUT_MS`
 * and a per-call `headersTimeoutMs` both still win over it (see
 * resolveHeadersTimeout in upstream-fetch.js).
 *
 * @param {Record<string, any>|null|undefined} account
 * @returns {number|null}
 */
export function defaultHeadersTimeoutFor(account) {
  return PROVIDERS[providerOf(account)].headersTimeoutMs;
}

/** Whether `account` is served by a process on this machine rather than by a
 *  vendor endpoint — typically a local translating proxy in front of another
 *  backend.
 *
 *  Keyed on the upstream resolving to loopback. Pairing the account against a
 *  declared local process does not generalise: such a declaration carries a
 *  COMMAND rather than a port, and the port sits inside its argv, where every
 *  program spells it differently. A loopback upstream says the same thing
 *  directly, and says it for a hand-started process too. A remote third-party
 *  backend (DeepSeek, GLM) keeps a public host and is not caught.
 *
 * @param {any} account
 */
export function isLocalUpstream(account) {
  if (account?.localAI) return true;
  if (!account?.upstream) return false;
  let hostname;
  try { hostname = new URL(account.upstream).hostname; }
  catch { return false; } // not a URL we can judge — treat it as a normal account
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase(); // URL brackets IPv6
  return host === 'localhost' || host === '::1' || /^127\./.test(host);
}
