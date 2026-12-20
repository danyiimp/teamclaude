# Fork additions

Opt-in behaviour this fork adds on top of upstream TeamClaude. Every item is off (or inert) unless its account
field or environment variable is set, so a config that sets none of them behaves exactly as upstream.

## GLM provider

A `glm` provider for Zhipu's Anthropic-compatible endpoint (`https://open.bigmodel.cn/api/anthropic`, API key sent
as `x-api-key`, 10-minute header wait). An account joins it with `"provider": "glm"`:

```json
{ "name": "glm", "provider": "glm", "type": "apikey", "apiKey": "your-glm-api-key" }
```

- A request whose model starts with `glm` (`glm-5.3`, …) is classified as a GLM request and selects the GLM pool,
  whatever path it arrived on.
- `TEAMCLAUDE_ALL_ANTHROPIC_TO_GLM=1` classifies every `claude-*` model as GLM as well — a switch that moves a whole
  fleet onto GLM without touching the clients.
- `modelMap` accepts a `"*"` key, applied to every model the map does not name, so one entry translates whatever
  Claude ids the clients send: `"modelMap": { "*": "glm-5.3" }`.

Upstream already serves GLM as a [third-party backend](accounts.md#third-party-backend-accounts) (`upstream` +
`modelMap` + a route). The provider adds the partition and the switch on top.

## Antigravity provider

An `antigravity` provider pools Google accounts signed in to Google Antigravity (Google AI Pro / Ultra) for the
Antigravity CLI, `agy`, and rotates them on quota. It is the same passthrough as Codex: agy speaks its own protocol,
the proxy only puts the serving account's token on each request.

What agy does on the wire (measured on agy 1.5.22 and 1.6.1):

- **Upstream.** REST on `https://daily-cloudcode-pa.googleapis.com/v1internal:<method>` (`loadCodeAssist`,
  `fetchAvailableModels`, `retrieveUserQuotaSummary`, `streamGenerateContent`, …) and on
  `https://aicode.googleapis.com/v1alpha:*` / `v1main:*` (AI Code, which Google routes some accounts' config to).
  Both take `Authorization: Bearer <Google access token>`; nothing in the body names the account.
- **Login.** `agy login` signs in with OAuth client `884354919052-…` (PKCE, scope `flexible-api`,
  `access_type=offline`, redirect `https://antigravity.google/oauth-callback`, which shows a code to paste). The stored
  login is `{ token: { access_token, refresh_token, expiry }, auth_method, id_token_email }`, in the macOS Keychain
  (service `gemini`, account `antigravity`) or in `~/.gemini/antigravity-cli/antigravity-oauth-token` (Linux, SSH,
  `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`).
- **Refresh.** `POST https://oauth2.googleapis.com/token`, form-encoded `grant_type=refresh_token` with client
  `1071006060591-…` and that client's secret. Google refuses both agy clients without their secret, and does not rotate
  the refresh token. The secrets ship only inside the agy binary, so they are not in this repository: TeamClaude reads
  them from the agy binary on the machine (`TEAMCLAUDE_AGY_BIN`, then `PATH`, `~/.local/bin/agy`,
  `/opt/agent-tools/bin/agy`) and matches each to its client by asking the token endpoint (a made-up refresh token
  answers `invalid_grant` for the right secret, `invalid_client` for a wrong one). The proxy host therefore needs agy
  installed.
- **Quota.** A spent quota is a `429` with `status: RESOURCE_EXHAUSTED` and a `google.rpc.ErrorInfo` reason
  `QUOTA_EXHAUSTED` (`quotaResetDelay`, `quotaResetTimeStamp`), often with a `google.rpc.RetryInfo` `retryDelay`; there
  are no rate-limit headers. `retrieveUserQuotaSummary` reports per model group (Gemini; Claude and GPT) a `5h` and a
  `weekly` bucket as `remainingFraction` + `resetTime`.
- **Proxy.** agy honours `HTTPS_PROXY` and trusts an extra CA from `AGY_CA_CERT` (also on macOS, where Go ignores
  `SSL_CERT_FILE`). `CLOUD_CODE_URL` replaces its Cloud Code base URL (`http://` accepted).
- **Eligibility.** Antigravity decides per account whether it may serve (`loadCodeAssist` → `ineligibleTiers`, e.g.
  `UNSUPPORTED_LOCATION`), so an ineligible pool account fails the same way through the proxy as it does directly.

### Adding accounts

```bash
teamclaude login --antigravity                 # consent link, paste the code Google's page shows
teamclaude login --antigravity --import        # take the login agy itself holds (Keychain / token file)
teamclaude login --antigravity --import <file> # a copied antigravity-oauth-token file
```

`--name` labels the row (default: the account's email). A login is stored with its own tokens; Google does not rotate
the refresh token, so the row and the agy that signed in renew it independently. Do not `agy logout` an account that
is pooled: it may revoke the token. An entry can also read agy's own store at every start, like a Codex entry reads
`~/.codex/auth.json`:

```json
{ "name": "me@example.com", "type": "oauth", "provider": "antigravity" }
```

(`"importFrom": "agy"` is that default; a path names a token file.) `accounts[].oauthClientId` records which OAuth
client a token belongs to; a login sets it, an import leaves it unset and the first refresh learns it.

### Running agy through the pool

```bash
teamclaude run --agy -- -p "hello"      # MITM route (default); arguments after -- go to agy
teamclaude run --agy --no-mitm          # base-URL route: CLOUD_CODE_URL=http://127.0.0.1:<port>
```

- **MITM route** sets `HTTPS_PROXY`/`HTTP_PROXY` to the proxy (a `TC_ACCT` pin rides in its userinfo), `NO_PROXY`, and
  `AGY_CA_CERT` to the TeamClaude CA. The proxy intercepts `daily-cloudcode-pa.googleapis.com` and
  `aicode.googleapis.com`, serves every request there from the pool and sends it back to the host agy asked for.
- **No local login needed.** If agy is not signed in on the machine, `run --agy` seeds agy's token file with a
  placeholder login and sets `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`. The placeholder is never sent to Google: the proxy
  also intercepts `oauth2.googleapis.com` and `www.googleapis.com`, answers the placeholder's renewal and its
  `/oauth2/v2/userinfo` lookup itself (agy shows `pool@teamclaude.invalid`), and relays every other request on those
  hosts untouched, on the client's own credential. An agy that is signed in keeps its own login for everything outside
  the two Antigravity hosts.
- **Base-URL route** needs agy signed in (any account): only Cloud Code goes through the proxy, the AI Code calls and
  the login's own renewal go to Google directly on that login.

To launch agy yourself (a hub runtime), use the same environment `run --agy` builds:

```bash
HTTPS_PROXY=http://127.0.0.1:3456 HTTP_PROXY=http://127.0.0.1:3456 NO_PROXY=localhost,127.0.0.1,::1 \
AGY_CA_CERT=~/.config/teamclaude-ca.pem AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy …
```

with `~/.gemini/antigravity-cli/antigravity-oauth-token` holding the placeholder `run --agy` writes
(`{"token":{"access_token":"teamclaude-agy-placeholder-access","token_type":"Bearer","refresh_token":"teamclaude-agy-placeholder-refresh","expiry":"2099-01-01T00:00:00Z"},"auth_method":"consumer","id_token_email":"pool@teamclaude.invalid"}`),
or with a real agy login there. The CA path is `teamclaude-ca.pem` beside the config file. A proxy started before the
first Antigravity account was added has a certificate that does not name the Google hosts: restart it.

### Rotation

A `429` whose body says `QUOTA_EXHAUSTED` holds the account for its stated reset (at most five hours, after which a
weekly limit is simply asked about again) and the request moves to the next Antigravity account, like a rejected
Claude window. A `429` without it (`RATE_LIMIT_EXCEEDED`) takes the existing throttle path. A `401` forces a refresh and
a retry; a refresh answered `invalid_grant` puts the account in `error` (`teamclaude login --antigravity`). When every
Antigravity account is spent, agy gets the pool refusal in Google's shape (`429`, `RESOURCE_EXHAUSTED`,
`QUOTA_EXHAUSTED`, `quotaResetDelay`), which it stops on instead of retrying.

Not covered: quota readings for the dashboard (no probe reads `retrieveUserQuotaSummary` yet, so the bars stay
`unknown`), the per-model-group split of a quota (a spent group holds the whole account), callback.net sync of
Antigravity rows, and the TUI login panel (sign in from a terminal). A config without an Antigravity account in the
accounts list is untouched: none of the Google hosts is intercepted and no path is classified differently, except that
`/v1internal…` requests always classify as Antigravity.

## Exact-model routing on a gateway

`accounts[].strictModel: true` sends `x-strict-model: true` on every request of that account. Some
Anthropic-compatible gateways substitute a different model when the requested one is unavailable; the header asks
those that support it to refuse instead, so a session never runs on a model it did not ask for. Gateways that do not
know the header ignore it. A config reload applies an edit live.

## Provider-bound API keys

Upstream keeps an API-key account eligible for every provider's requests: only subscriptions are partitioned. Here an
API-key account whose entry names a `provider` is bound to it, the way a subscription is — a `"provider": "glm"` key
never serves a Claude or Codex request, and an `"provider": "anthropic"` key never serves a GLM one. An entry without
a `provider` stays unbound, as upstream. `accounts[].providerBound` (`true`/`false`) overrides the inference either
way, and a reload applies it live. The final account check refuses a bound account handed to another provider's
request with a plain `400` naming the binding, whether it came from a pin, a hop or selection.

With a [fallback tier](routing.md#fallback-tiers) held closed, a request whose preferred accounts all failed for a
reason other than quota (a refused credential, a transport error that failed over) ends with a `502`
"No preferred account served this request … Lower fallback tiers remain closed …" instead of a rate-limit `429`, so
the client and the log say why the last-resort tier was not used. Under `holdSeconds` a transport failure is retried
by the hold first. The upstream "every account refused the credential" `502` now counts only the accounts that could
serve the request (provider, route, open tier, not disabled).

## Last request body per session

`TEAMCLAUDE_LAST_BODIES=1` keeps, in memory, the last request body each session sent upstream (after the proxy's own
rewrites) — the only exact record of the context a session had at that moment, since a transcript lacks the system
prompt and the tool definitions. Off by default; with it off the route does not exist.

- `GET /teamclaude/last-bodies` lists `{session, ts, url, model, account, size}` for every kept session.
- `GET /teamclaude/last-bodies?session=<id>` returns the raw body; its metadata (url, model, account and a whitelist
  of request headers: `anthropic-beta`, `anthropic-version`, `user-agent`, `x-app`, `content-type`, … — never a
  credential) is URI-encoded JSON in the `x-snap-meta` response header.

Served to loopback callers only (the same test as the key exemption: a loopback peer, no forwarding header,
`trustLoopback` not off), whatever key a caller presents. Only completions are kept (`/messages`, `/responses`, not
`count_tokens`) of requests that carry a session id. The record holds a reference to the buffer already read for the
forward, never writes to disk, and is capped at 400 sessions and 7 days; memory use is up to 400 request bodies.

## Refusal log

`TEAMCLAUDE_SAFEGUARDS_LOG=<file>` appends one JSON line to that file for every model refusal
(`stop_reason: "refusal"`), streamed or buffered. Unset (the default) records nothing. A refusal reaches the proxy as
an ordinary `200`, and the proxy is the only place that knows which account served it:

```json
{"ts":"…","account":"so…72497f","model":"claude-…","session":"…","request_id":"req_…","status":200,"stream":true,"req":1,"category":"cyber","explanation":"…","recommended_model":"…"}
```

`category`, `explanation` and `recommended_model` come from the refusal's `stop_details`. An account name that is
an e-mail address is masked the way the [429 diagnostic](configuration.md#environment-variables) masks it (first two
characters and a short hash, stable across lines). The line is appended without waiting and any failure is
swallowed, so the log never delays or changes an answer.

## Environment variables

| Variable | Effect |
|---|---|
| `TEAMCLAUDE_ALL_ANTHROPIC_TO_GLM=1` | Classify every `claude-*` model as a GLM request |
| `TEAMCLAUDE_LAST_BODIES=1` | Keep each session's last request body; serve it on loopback `GET /teamclaude/last-bodies` |
| `TEAMCLAUDE_SAFEGUARDS_LOG=<file>` | Append one JSON line per model refusal to `<file>` |
| `TEAMCLAUDE_AGY_BIN=<path>` | The agy binary to read the Antigravity OAuth client secrets from |

Like every TeamClaude variable, each is also read as `TEAMROUTER_*`, which wins when both are set.
