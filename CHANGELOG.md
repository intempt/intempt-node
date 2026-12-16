# Changelog

All notable changes to this package are documented here.
This project follows [Semantic Versioning](https://semver.org/).

## [6.2.0] - 2026-12-16

### Added

- `choose` reads `variantKey` from each `/v1/choose` row (string only) and puts it on the choice; the
  exposure item sends `variantKey` with `variantId` when present. A row without it sends the same item as before.

### Fixed

- `setConfig({ org | project | apiKey | sourceId })` now throws the same `TypeError` as `init` instead of
  silently ignoring the removed option.

## [6.1.0] - 2026-12-06

### Changed

- `choose` goes to `POST /v1/choose`, always with `exposure: false`; each choice carries
  `experienceId` and `variantId`, and reading its `body` queues the exposure. An empty body is a body.
- Flag reads (`variation*`, `allFlags`) read the `flags` map of the `/v1/choose` answer instead of
  `/flags/*`. The shape is UNVERIFIED until audience-service ships it.
- `recommend` goes to `POST /v1/feeds/{feedId}/data`, `consent.*` to `POST /v1/consents/data`.
- Exposures are batched to `POST /v1/expose` (up to 100, 1 s timer, flushed by `close()`).

### Removed

- The flag change stream, the 60 s fresh cache and `/flags/*` calls. `IntemptRouteUnavailableError` is
  no longer thrown; the export stays.

## [6.0.0] - 2026-12-06

### Changed

- **BREAKING: `Intempt.init` takes only the short source token** (24 chars, lowercase Crockford
  base32, no dots; contracts.md C-7.2b). `org`, `project`, `apiKey` and `sourceId` are removed and
  throw; the long `a.b.c` source token is no longer parsed.
- **BREAKING: track goes only to `POST /v1/track`** with `Authorization: Source <token>`. `/track`
  and `/sources/{id}/track` are removed.
- **BREAKING: the 1.x `SDK` shim, `ApiKeyCredentials` and `parseTokenClaims` are removed.**

### Removed (until the gateway has a route for the source token)

- `choose`, `recommend`, `consent.*` and the flag reads send no request. `choose` and the flag
  reads serve their defaults; `recommend` rejects and `consent.*` resolve `false`, with
  `IntemptRouteUnavailableError`.

## [5.0.0] - 2026-12-02

### Added

- **`allFlags` reports exposure on first read** (F32 hybrid exposure). The map `allFlags` returns
  sends `POST /flags/expose {identification, key, variationId}` the first time each served key is
  read from it, once per key per map, so a page that prefetches 12 flags and reads one records one
  exposure. Fire-and-forget, bounded by `flagTimeout`; a failure is logged once and never throws or
  delays the read. `Object.keys` and `in` record nothing; spreading, `Object.entries` or
  `JSON.stringify` read every value and so expose every served key.

### Changed

- **`optOut()` discards the buffered events at once** (SDK-API-CONTRACT optOut). Before, they were
  dropped only at send, so an `optIn()` before the next flush still sent events captured before the
  `optOut()`. A batch already being sent is dropped by the send-time gate.
- **Flags are read from the flag routes** (F32/F33). `variation`, `variationDetail` and the typed
  calls send one key to `POST /flags/evaluate`; `allFlags` and a `disableExposure` read go to
  `POST /flags/all`, which records no exposure. Flags are never read through
  `/optimization/choose-api` any more, so a key that names an API experiment or personalization
  rather than a flag now returns the caller's default (404 from `/flags/evaluate`). Read those
  with the new `choose()`.
- The four 1.x `chooseExperimentsBy*` / `choosePersonalizationsBy*` helpers still throw, but their
  message now points at `choose(context, { names | groups })` (and `variation()` for flags)
  instead of `variation()` alone.
- **No flag read throws** (S11). An empty or invalid key, a context the service cannot resolve
  and a missing default used to throw a `TypeError`; they now return the default with
  `reason: 'error'` and `errorCode` `FLAG_NOT_FOUND`, `TARGETING_KEY_MISSING` or `GENERAL`
  (missing default: `undefined`), with one warning per key. `allFlags` returns `{}` instead of
  throwing. A 404 is `FLAG_NOT_FOUND`, any other failure `GENERAL`.
- Flag reads time out after `flagTimeout`, 2 s by default (new option, also on `setConfig`);
  tracking keeps `timeout` (10 s).
- `FlagContext.sessionId` is sent to `/flags/evaluate` and `/flags/expose`, so the flag's exposure
  records the session as an experience's does (Beso 2026-11-26). It is never an identifier, and
  `/flags/all` gets none.

### Deprecated

- **`waitForInitialization()`** does nothing (there is nothing to load); removed in the next major.

### Added

- `choose(context, { names, groups, disableExposure })` reads experiments and personalizations
  from `POST /optimization/choose-api` and resolves `Choice[]` (`name`, `group`, `body`, plus
  `experienceId`, `variantId` and `reason` when the server sends them). It resolves `[]` and logs
  once when the service cannot answer; it rejects with `TypeError` for a context with no usable
  identity or a name outside `[a-zA-Z0-9_-]`. Passing neither `names` nor `groups` evaluates and
  exposes every eligible API experience: always pass one.
- `variationDetail` carries the server's answer (F6): `reason` passed through unmapped
  (`targeted`, `not_targeted`, `not_in_rollout`, `off`, `not_client_side`, ...), plus
  `variationId` and `valueType` when sent. `FlagReason` is now open to reasons added later. An
  answer without a reason still reads `off`.
- Typed reads check the type (F30): the expected type is the default's type, checked against the
  server's `valueType` when sent, else the JavaScript type. A mismatch returns the default with
  `reason: 'error'` and `errorCode: 'TYPE_MISMATCH'` in `variationDetail`. This also applies to
  `variation`/`variationDetail` with a boolean, string, number or object default; a `null` default
  expects no type. `jsonVariation` accepts any JSON value, arrays and scalars included.
- Last-known value on failure (F15): when a flag read times out, cannot connect, gets a 5xx,
  429 or 408, or an unparseable answer, the last value served for that key and identity in the
  last 24 h is returned with `reason: 'cached'` (at most 10,000 entries per client). A 400, 401,
  403 or 404 never falls back; an unserved answer or a 404 forgets the entry.
- The first flag read of a client waits for the change stream it opens before asking the server
  (flag-stream-cache-F10). Its answer was never cached because it started before the stream
  connected, so the next read asked the server again. A connect attempt that is refused or has not
  opened after 500 ms is replaced by one immediate retry, also given 500 ms; the whole wait never
  exceeds `flagTimeout`. If the retry fails too, the read goes ahead uncached as before and the
  stream reconnects on its usual 1 s to 60 s backoff. Later reconnects are never waited for.
- `intempt-nodejs-sdk/flags`: a flags-only entry (`IntemptFlags.init`) that loads the flag module
  and the shared core only, never the batcher, ingest or consent.

## [4.1.0] - unreleased

### Added

- `hasOptedOut()` on the client, the negation of `isOptedIn()`, matching the
  Android, Swift and React Native SDKs.

### Fixed

- `ecommerce.ordered()` gives each product line its own `eventId`. The lines
  shared one id, as in 1.x, so the server kept only one line of the order. The
  deprecated 1.x shim's `productOrdered()` sends the new wire form too.

## [4.0.0] - 2026-11-13

### Changed — BREAKING

- **Delivery failures no longer reject** (INT-7444, CONTRACT-R2 §S2). `track`,
  `trackBatch`, `identify` and `group` resolve `true` when the event was
  accepted (queued in batch mode, delivered in direct mode) and `false`
  otherwise; they used to resolve `void` and reject with `IntemptApiError`.
  The `ecommerce` helpers resolve either way. Callers that caught a rejected
  `IntemptApiError` from these calls must move to `onDeliveryFailure` or the
  returned boolean. Programming errors still reject.
- **Consent failures are reported, not thrown** (ruling R2). `consent.grant`
  and `consent.revoke` resolve `true` when the record was stored and `false`
  otherwise; they used to resolve `void` and reject with `IntemptApiError`. A
  failure is logged at error and fires `onDeliveryFailure` once with
  `kind: 'terminal'` (the server answered) or `kind: 'dropped'` (timeout, or
  never reached: consent has no queue), `eventCount: 1` and `eventIds: []`. The
  1.x `SDK.consent`/`consents` shim resolves on a delivery failure too.
- **A full queue drops the oldest waiting event** (ruling R4). At
  `batch.maxQueue` the oldest event that no send is carrying is dropped and
  reported `dropped` with its `eventIds`; the new event is queued and `track`
  resolves `true`. It used to drop the new event and resolve `false`. When every
  queued event is in flight, the new event is still dropped.

### Changed

- **Every ingestion request is sent once** (INT-7436, CONTRACT-R2 §S1). 429 and
  503 are resent once after `Retry-After` clamped to 1–60 s (1 s when absent);
  a wait above 5 s, or past the `close()` budget, drops instead. Every other
  status, and a timeout after the request was written, drops with no resend:
  the server may already have stored it and ingestion does not de-duplicate.
  Removed: exponential backoff, the 5-failure circuit breaker, and 413 halving
  in both batch mode and direct-mode `trackBatch()` (lower `maxRequestEvents`
  instead). A batch that never reached the server (DNS, refused connection) is
  kept for the next timed flush (or an explicit `flush()`) in batch mode;
  reaching `batch.size` meanwhile starts no resend. Consent writes follow the
  same policy.
- **A stale keep-alive socket no longer loses a batch** (ruling R5). A reused
  socket that fails with `ECONNRESET`/`EPIPE` before any response byte is
  reconnected once at once; if that also fails before the write, the batch is
  treated as never reached. A fresh socket lost after the write, and any
  timeout, still drop with no resend. `ENETDOWN` and TLS handshake failures
  (certificate and protocol-version errors) are now never-reached as well.
- **`flush()` and `close()` resolve `{ sent, failed }`** (INT-7444). `close()`
  is the contract's `shutdown()`; events it cannot send are counted as failed.

### Added

- **`onDeliveryFailure(failure)` config listener** (INT-7444). Fires once per
  batch on its final outcome with `{ kind, status?, eventCount, eventIds,
retryAfter?, terminal }`; `transport` fires once per kept batch, not on every
  flush. A listener that throws is caught and logged.
- **Flag failures are reported** (INT-7454, CONTRACT-R2 §S3). A new
  `onFlagError(error)` config hook receives `{ key, kind, status? }` (`kind` is
  `auth`, `bad_request`, `server`, `timeout`, `network` or `parse`; `key` is
  `null` for `allFlags`). The default is still returned and nothing throws. A
  401/403 is logged at error once per client, naming the key prefix and
  sourceId. `IntemptApiError.timedOut` marks a request that ran past `timeout`.
- **`variationDetail(key, context, defaultValue)`** (INT-7454). Resolves
  `{ value, reason, error? }`; `reason` is `'error'` on a failed read and
  `'off'` otherwise, since the platform sends no reason (INT-7457).

- **Evaluation without exposure** (INT-7456, CONTRACT-R2 §S4). `allFlags()`
  sends `exposure: false`; `variation`, `variationDetail` and the typed helpers
  take `{ disableExposure: true }` as a fourth argument for a read that shows
  nothing. A default read sends no `exposure` field, so it records as before.
  The field takes effect once audience-service honours it.

### Fixed

- A 200 whose `choices` is not an array made `variation()` reject with
  `choices.find is not a function`; it now returns the default and reports
  `parse` (INT-7454).

## [3.1.0] - unreleased

### Changed

- **Consent is sent while opted out** (INT-7437, ruling D-5). After `optOut()`
  consent records were dropped silently, so a person who had opted out could not
  withdraw consent. `grant` and `revoke` are now sent regardless of opt-out, as
  the client SDKs do; tracking writes stay suppressed.
- **A flag's detail reason no longer reads `reason` off the choose response**
  (INT-7457). choose-api never sends one; the reason is the fixed `UNANSWERED`,
  as intempt-php already reports. No public effect: `variation()` returns only
  the value.
- **`sourceId` is validated at `Intempt.init`** (INT-7455). It must be a positive
  64-bit integer as a string of digits (`^[1-9][0-9]{0,18}$`, at most
  9223372036854775807), which is what the API parses. A value such as `"abc"`
  used to pass init and then fail every call that carried it; it now throws.

## [3.0.2] - 2026-11-06

### Fixed

- **Publishing works again.** 3.0.1 was tagged but never reached npm: npm
  refuses trusted publishing from self-hosted CI runners, so its release run
  failed. 3.0.2 carries the same code as 3.0.1 and is the first version
  published with the `trackBatch()` 413 fix below.

## [3.0.1] - 2026-11-02 (not published to npm)

### Fixed

- **Direct-mode `trackBatch()` now halves on 413**, as `maxRequestEvents` and
  `trackBatch` documented. It used to rethrow the first 413, so a server ceiling
  below `maxRequestEvents` delivered none of the call's events. A rejected
  request is resent in two halves, the narrowed width applies to the rest of the
  call, and events keep their order. A single event that still answers 413 is
  rethrown as `IntemptApiError`. Batch mode was already correct.

## [3.0.0] — 2026-09-03

### Removed — BREAKING

- **`alias()` is gone**, along with the `AliasOptions` type and its
  `previousUserId` option, the `anotherUserId` field on `WirePayloadItem`, and
  `SDK.alias()` on the 1.x shim. Calling any of them is now a `TypeError`.

  Linking two user identities is the platform's job, not the caller's, and the
  platform already does it: two identities that ever share an identifier — the
  same device, the same email, the same phone — converge on one profile with
  nobody declaring the link. `alias()` only ever added reach for two user ids
  that share nothing at all, which is an id-scheme migration and belongs in a
  server-side backfill rather than in a method any integration can call by
  mistake. A wrong call permanently fuses two real people, and the merge has no
  inverse.

  The reserved-name error on `track()` changes with it, from
  `use identify(), group() or alias()` to `use identify() or group()`.

  **There is no replacement, and most callers need none.** `identify({ userId })`
  already stitches a known user to their prior activity. A second id you hold for
  a known user (CRM id, billing id) belongs in `traits`/`userAttributes`, where
  email and phone are resolution keys in their own right. A whole-user-base
  re-keying should be run as a server-side backfill.

## [2.1.0] — 2026-09-01

### Added — reading flags

`variation` and `variationDetail`'s value half, reached through `client.variation(key, context,
defaultValue)`, plus the `FlagContext` type. Evaluation is server-side: the SDK sends an identity
and the keys it wants to `/optimization/choose-api` and returns what comes back. It derives nothing
locally, which is enforced by a CI guard rather than by convention — an SDK cannot re-derive a draw
it did not witness, so any client-side bucket arithmetic would disagree with the platform for some
people, silently.

Every read returns the caller's default when the service cannot answer, in the caller's own type.
`defaultValue` is required for exactly that reason: a flag read sits on the request path, and a
personalization outage must not become an outage of the thing being personalized.

`allFlags(context)` returns every key assigned to that person as a name -> value map, matching
`allFlags` in php, swift, java and reactnative and `all_flags` in python.

> ⚠ **`allFlags()` is a hazard, not a convenience, and it does not belong on a request path.** It
> sends no `names`, so the service evaluates every experience the person is eligible for — and on
> this endpoint an evaluation **is an exposure**. Two costs, both silent: the denominator of every
> running server experiment fills with people who were never shown anything (uniformly across arms,
> so it reads as an experiment that stopped detecting rather than a broken one), and a `once` /
> `once_per_visit` experience is marked displayed for keys nobody rendered, after which
> `variation()` on those keys returns your default **forever**, indistinguishably from an outage.
>
> Use it to enumerate — a debug endpoint, an admin view, a one-off audit. **Two keys on a request
> path is two `variation()` calls, not one `allFlags()`.** The request carries no
> exposure-suppression field (`ExperienceApiChooseRequest` is `{identification, names, groups,
device, sessionId, productId, timestamp}`), so no SDK can make this safe; that needs an
> `exposure: false` on `POST /optimization/choose-api`, or a separate non-recording route.

### Deliberately absent

- **`variationDetail()` as a public method.** It would carry a `reason`, and the serving response
  does not send one, so the only honest reason this SDK could return is "unknown" for every call.

### Validated at the call site, not absorbed

A flag read returns your default when Intempt cannot answer. It does **not** do that for a mistake
you can fix, because absorbing one produces an integration that looks healthy while every key reads
its default forever:

- **A context the service cannot resolve now throws.** It needs either a `userId`, or a `profileId`
  together with a `sourceId` configured on the client. An empty context, a blank `userId`, a
  `profileId` with no configured `sourceId`, and an absent context all used to reach the service, be
  rejected there, and come back as a silent default.
- **`accountId` is refused explicitly.** `FlagContext extends Identifiers`, so TypeScript accepted
  it while `#choose` sent only `userId`/`profileId`/`sourceId` — an account-only caller was
  type-checked, silently dropped, and served defaults forever. The error now says so by name.
- **A key must match the platform's own pattern**, so a key the service would answer with a 400
  fails at the call site instead.

### Fixed

- `scripts/check-no-local-bucketing.mjs` reported success on a tree it had never read: a missing
  source root produced zero files, zero breaches and exit 0, so a `src/` rename or a typo in the
  workflow's own `GUARD_SRC` would have turned the guard job green while it checked nothing. A
  missing root and a zero-file scan are both errors now, reported before the allowlist checks, and
  the pass line states the file count.
- The guard's failure message cited **`R36`**, which does not resolve in `brain` — the only `R36`
  there is an unrelated i18n rule. Corrected to `EXP-ASSIGN-001..005`, which do resolve.

## [2.0.0] — 2026-08-12

Rebuilt on a Mixpanel-derived core (see `NOTICE`). The surface is now
data in, decisions out: no admin or console operations.

### Security

- **Removed `tests/intempt.spec.ts`, which contained a live staging API key
  and was published to npm.** `.npmignore` listed `test` while the directory
  was `tests`, and it also excluded `dist/` — the directory `main` points at.
  Replaced with a `files` allowlist plus a CI check that fails the build if
  anything outside `dist/` and the docs enters the tarball.
  The exposed key has since been revoked. It remains in this repository's git
  history and in the published 1.0.1 tarball, which is why revocation rather
  than removal was the fix.
- API keys now travel in an `Authorization: Basic` header instead of an
  `?apiKey=` query parameter. The server accepts both, but logs
  "API key received via query parameter — this is deprecated and insecure"
  for every query-parameter request.
- Errors no longer dump the request object, which carried the key in its URL.
  `ApiKeyCredentials` masks the secret in `toString`, `util.inspect` and
  `JSON.stringify`.

### Fixed

- **Unbounded event resend.** With no batching configured — the documented
  default — every call resent the entire in-memory buffer, because the
  immediate path never cleared it. N events produced N(N+1)/2 records.
- **Silent event loss.** There was no `flush()` or `close()`. Events buffered
  below the `maxSize` threshold were never sent. Both now exist, plus an
  optional `beforeExit` flush.
- **Events dropped mid-flush.** The buffer was cleared after an awaited send,
  discarding anything appended during the request. The batcher now removes only
  the slice it actually sent.
- **`NODE_ENV=test` retargeted staging.** Any consumer running their own test
  suite shipped data to `api.staging.intempt.com`. Host is now configuration.
- **`optOut()` only gated tracking.** Consent records, experiment lookups and
  feed reads all kept sending. It now suppresses every write path. Read-side
  `decide` calls are intentionally unaffected.
- **Consent timestamps were discarded by the server.** The API compares
  `timestamp * 1000` against millisecond bounds, so the field is epoch
  _seconds_; the SDK sent milliseconds, so the server always substituted its
  own receive time. Now sent in seconds, with client-side range validation.
- **`profileId` was required where the API does not require it.** The server
  accepts any one of `userId`, `profileId` or `accountId` and copies `userId`
  into `profileId`.
- Errors carry the HTTP status, response body and `Retry-After` instead of a
  generic `Failed to send request`.

### Added

- `Intempt.init({ org, project, apiKey, sourceId?, ... })` replaces the
  positional constructor.
- Configuration: `host`, `protocol`, `path`, `timeout`, `keepAlive`, `logger`,
  `debug`, `batch`, `maxRequestEvents`, plus `setConfig()`.
- Keep-alive HTTP agents and `HTTPS_PROXY` / `HTTP_PROXY` support.
- `trackBatch()`, chunked at `maxRequestEvents` (default 50) so one call cannot
  become one oversized request.
- Optional buffering via `batch`, with a documented retry policy: 413 halves
  the batch, 429 honours `Retry-After`, 5xx and timeouts back off
  exponentially, other 4xx drop the batch, and five consecutive failures stop
  the batcher rather than looping. A run of single-event 413 drops is reported once
  as a likely gateway body-limit problem.
- `flush()`, `close()`, `buffered`, `isOptedIn()`.
- `timestamp` on `track()`, accepting a `Date` or epoch milliseconds.
  Note: whether the event store honours a client-supplied timestamp or stamps
  ingest time is **unverified**; do not treat this as a backfill guarantee yet.
- `X-Intempt-Lib: intempt-node/<version>` on every request. Nothing is added to
  the event payload: a new payload field could affect a downstream event schema,
  and a header cannot.
- Dev dependencies carry no known vulnerabilities: `vitest` and
  `@vitest/coverage-v8` moved to 3.x, clearing six advisories in the vite chain.
  The published package has no runtime dependency beyond `https-proxy-agent`.
- Every internal is a true `#private` field, so no part of the object graph
  reaches the transport, the credential, or a namespace's dependencies.
- `maxConcurrentRequests` (default 1) to overlap the chunks of one
  `trackBatch()` call. Bounded parallelism via a shared cursor; a failure rejects
  only after every sibling request has settled.
- `agent` to supply your own `https.Agent` for mutual TLS, a private CA, or an
  explicit proxy policy. When set it is used verbatim, the SDK creates none of its
  own, and `close()` does not destroy it.
- **`optOut()` now suppresses events already buffered.** The batcher called
  `Ingest.send` directly, bypassing the gate `#submit` applies, so a `flush()`,
  `close()` or exit hook still transmitted events captured before the opt-out. A
  consent revocation between capture and flush was not honoured. The buffer is now
  discarded with a warning.
- **`profileId` is no longer reachable from the v2 surface.** The option types
  extended an internal interface that carried it, so `client.track('e', { profileId })`
  compiled. It is now declared `profileId?: never` — omitting it was not enough,
  because excess-property checks only fire on fresh object literals, so a variable
  carrying the field still compiled. The 1.x `SDK` shim still sends it.
- **`recommend()` is refused after `close()`,** like every other method. It was the
  one ungated call, and since `close()` destroys the agents while `Agent.destroy()`
  reaps only idle sockets, it opened a socket nothing would release.
- **`setConfig()` rejects `keepAlive` and `agent` at compile time** rather than
  throwing at runtime. Both are fixed at construction.
- **A closed client throws instead of silently discarding writes.** Matches the
  promise that nothing is swallowed. Opting out remains a quiet no-op, which is
  intended; using a closed client is a programming error.
- **413 no longer oscillates, and no longer halves throughput permanently.** The
  halved width was originally restored after the next success, so the following
  request was oversized again and the batcher alternated 413/200 indefinitely at
  double the request count, with the breaker never tripping because each success
  cleared the failure tally. The first fix restored the width only once a
  full-width send succeeded — but the batch is sliced to the current width, so that
  comparison could never be true again and the reduction became permanent for the
  life of the client. Mutation testing found it: the comparison was unkillable
  because no input could reach it. The width now doubles back toward full after ten
  consecutive successful sends that filled it.
- **`close()` is bounded at 30 seconds** and reports how many events it abandoned.
  It used to await a full drain with no ceiling, so with `flushMs: 60000` a shutdown
  hook could block for roughly 24 minutes against a failing endpoint while an
  un-`unref`'d retry timer held the event loop open. `flush()` is unchanged and
  stays unbounded.
- **A gateway that rejects every single event now says so.** After three
  consecutive single-event 413 drops with nothing accepted in between, the SDK logs
  once that the gateway's body limit is the likely cause. The tally is diagnostic
  only. Two interim versions used it to change behaviour and both were worse than
  what they fixed: stopping batching stranded the queue and discarded every later
  event, and pinning the width to one event capped throughput to one event per round
  trip, so the widening ramp had to climb back and any faster producer overflowed
  `maxQueue`. The width still returns to full after a drop.
- **A zero or past `Retry-After` no longer becomes a hot loop.** `0` is not
  nullish, so it was honoured literally: five attempts inside 50ms, then a
  stranded queue. Only a positive value is honoured, with a 100ms floor.
- Dropping a non-retryable batch no longer counts toward the circuit breaker, so
  one 400 after four transient 500s no longer stops batching on the next blip.
- `recommend()` no longer lets `userId: ''` win over a valid `accountId` and post
  `{"id":"","type":"account"}`, which is unresolvable.
- Blank identifiers are rejected on `group`, `alias` and `consent`, not just
  `track`. All three were truthiness checks that a run of spaces satisfied.
- `destroy()` releases the proxy agent. Behind `HTTPS_PROXY` that is the agent
  every request used, so `close()` was leaving live keep-alive sockets open.
- The `config` snapshot is frozen through `batch`, which previously shared the
  live options object with the batcher: `config.batch.maxQueue = 0` silently made
  every later event look queue-full.
- `setConfig({ keepAlive })` and `setConfig({ agent })` now throw instead of
  silently doing nothing. Both are read once, when the agents are built.
- **A request always settles.** A `close` guard rejects if a request ends without
  emitting either a response or an error, so a caller can never be left awaiting a
  promise that resolves nowhere. Real dead-socket cases — destroyed before the
  response, destroyed mid-body, closed with zero bytes — are covered over an actual
  socket in the integration suite.
- **A logger that throws cannot fail a request.** The caller's logger is wrapped,
  so an unrelated bug in someone's logging setup no longer loses an event.
- Whitespace-only identifiers are rejected. `userId: '   '` is truthy in
  JavaScript and would have keyed a profile on a blank string.
- `IntemptApiError` with `status`, `body`, `retryAfterMs` and `retryable`.
- 264 tests with an 80% coverage gate, in five layers: `nock` unit tests, a
  real-socket integration suite on loopback, a consumer-install check that packs
  the tarball and runs a sample app against it, an adversarial suite written to
  break the SDK rather than confirm it, and an opt-in contract test against a real
  project.
- `examples/basic`, a runnable sample app covering every method. It installs the
  packed tarball rather than the source tree, and typechecks against the shipped
  `.d.ts` under `exactOptionalPropertyTypes` with `skipLibCheck` off — stricter
  than the library's own build. Offline against a bundled mock by default; give it
  credentials and project object ids and it runs against the real API, which is
  the only configuration that exercises the published artifact over the network.
- `npm run verify:consumer` and `npm run test:e2e`.
- **Snowflake IDs are no longer coerced through `Number()`.** `consent` sent
  `sourceId` and `masterId` as JS numbers. A real source id such as
  `1841503112918048768` is 19 digits, past `Number.MAX_SAFE_INTEGER`, so it was
  silently rounded to `1841503112918048800` — a different source. Both fields are
  declared server-side with `LongFromStringDeserializer`, so a string is the
  correct and intended representation. Regression-tested with the real 19-digit
  id in the unit, integration and contract suites.
- **The public identifier surface is `userId` and `accountId` only.** 1.x took
  `profileId` on every call and consent additionally took `masterId`. Both are
  platform-internal: `profileId` is minted by the browser SDK on the device, and
  `masterId` is assigned after identity resolution with no way to look one up
  from a server. A server supplying either produces an orphan profile or breaks
  on merge. Verified against the live API that `userId` alone is accepted by
  `/track` (201), `/consents/data` (200) and `/optimization/choose-api` (200) —
  the platform sets `profileId = userId` itself. `profileId` remains reachable
  through the deprecated 1.x `SDK` shim, whose callers' data is already keyed
  that way, but it is typed out of the public options.
- `exports` now includes `./package.json`. Without it,
  `require('intempt/package.json')` was a hard error, which breaks bundlers and
  version-reporting tools. Found by the consumer-install check; the unit suite
  could not see it, because it imports from `src/`.
- CI on pull requests across Node 20, 22 and 24, gated on `prettier --check`,
  `oxlint`, `tsc --noEmit`, coverage, build, and a tarball-contents check.
- Publishing moved to version tags with npm provenance, and GitHub Release notes
  are generated from the commit log by `.github/scripts/generate-changelog.sh`.
- `.npmrc` sets `min-release-age=7`, so a freshly published (possibly
  compromised) dependency version cannot enter `npm ci`, and `yes=false` so `npx`
  cannot silently fetch packages.
- GitHub Actions pinned by commit digest rather than a mutable tag.
- `SECURITY.md` with a disclosure address and API-key handling guidance, plus
  `CODEOWNERS`.

### Changed

- `axios` replaced by `node:https` plus `https-proxy-agent`. One runtime
  dependency, matching mixpanel-node's approach.
- Node 20 or newer is required. Node 18 reached end of life in April 2025.
- Invalid arguments now reject. Previously most methods logged a warning and
  resolved, and the product helpers returned `{ error: true }`.
- Commerce helpers moved to `ecommerce.*`. The wire format is unchanged,
  including the shared `eventId` across order lines.

### Deprecated

- `new SDK(...)` still works and forwards to the new client, with a one-time
  warning. It will be removed in 3.0.0. Migrate with `sdk.v2`.

### Removed

- `trackingClient`, `consentsClient`, `optimizationClient` and
  `recommendationClient` properties. They were never documented but were
  reachable, so this is breaking.

### Known gaps

- Content and design generation (`image/generate`, `draft-message/generate`,
  `reply/generate`, `preflight/email`, user and account summaries) is absent.
  Those endpoints authenticate with a bearer JWT carrying a `person_id` claim;
  there is no API-key path into them. Unblocking that is a change in
  llm-wrapper, not here.
- The per-request event ceiling is a client-side default of 50. The server does
  not publish one and has no 413 handling, so measure the real limit before
  relying on it; 413 responses halve the batch at runtime in the meantime.
- Identity merge (`/users/merge`, `/accounts/merge`) is deliberately not
  exposed. It is irreversible, has no inverse endpoint, and takes internal
  numeric IDs that this SDK has no way to resolve. Use `alias()`.
- `recommend()` returning an empty `products` array is normal: it means the user
  has no recommendations right now. A feed id that does not exist in the project
  answers `400 "Name is null"`, so a 200 is itself the proof that the feed
  resolved. The contract test asserts both, the second as a negative control.

## [1.0.1] — 2024-11-13

Last release of the original SDK.
