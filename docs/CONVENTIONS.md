# Conventions

**The cross-SDK surface is not decided here.** Every Intempt SDK conforms to
`intempt-swift/docs/SDK-API-CONTRACT.md`, which is the single authority on method names, argument
order, defaults and what is deliberately withheld. This file covers what is specific to Node and TypeScript and
to this repo. Where the two disagree, the contract wins and this file is the bug.

> **Pending contract revision: `intempt-swift` [#8](https://github.com/intempt/intempt-swift/pull/8), still open.**
> The contract as it stands on `intempt-swift` `main` carries a section headed _"`experiments()` is
> deliberately NOT in any SDK"_, whose action table tells `node` / `python` / `php` they _must not
> be written with it_. #8 is the change that supersedes that decision and permits the `variation()`
> surface described here; it must land before or with this PR. (An earlier revision, #7, is
> **closed** — folded into #8 — so any reference to #7 is stale.) Until #8 merges, a reader who
> follows the citation above reaches a document that contradicts this file; that is the ordering,
> not a disagreement about the surface.

## The rules that come from the contract

- **Flags are read from the flag routes, never from choose-api** (F32/F33, Beso 2026-11-17/20).
  `variation()` and the typed calls send one key to `POST /flags/evaluate`; `allFlags()` and a
  `{ disableExposure: true }` read go to `POST /flags/all`. `choose()` serves experiments and
  personalizations over choose-api (one method; the four 1.x choose methods stay removed and their
  error points at `choose()`). An experiment key on `/flags/evaluate` is a 404 and returns the
  caller's default. The evaluator lives in `src/flag-evaluator.ts` (internal) and the
  public entry in `src/flags.ts`, published alone as `intempt-nodejs-sdk/flags`. Both import only
  the shared core (config, source-token, transport, utils, types);
  `tests/flags-standalone.test.ts` runs the entry with tracking deleted.
- **`defaultValue` is REQUIRED, everywhere, and is never optional.** It is what a caller receives on
  a network failure, a timeout, an unknown key or a malformed response. A flag SDK that throws when
  the service is unreachable takes the application down with it, which is the opposite of what a
  kill switch is for.
- **A wrong-typed value falls back; it is never coerced.** A flag configured as a string and read as
  a boolean returns the caller's default, not `true`. Coercion makes a misconfiguration look like a
  deliberate value.
- **`variationDetail` reports a failure, not a cause** (INT-7454, CONTRACT-R2 §S3). A read that
  failed returns the default with `reason: 'error'` and a `FlagError`
  `{key, kind: auth|bad_request|server|timeout|network|parse, status?}`, which also reaches the
  `onFlagError` hook. 408 is `timeout` and 429 is `server`, as in php. An answered read carries the
  server's `reason` (passed through unmapped, F6), `variationId` and `valueType`; an older server
  that sends no reason reads `off`. A 401/403 is logged at
  error once per client, naming the key prefix and sourceId, and at debug after.
- **Last-known value on failure and a 60 s cache** (F15; Beso 2026-11-18). When a read fails with a
  timeout, a network error, a 5xx, 429 or 408, or an unparseable answer, the last value served for
  that key and identity (source + profile, else user) is returned with `reason: 'cached'`, for up to
  24 h; at most 10,000 entries per client, oldest dropped. A 400, 401/403 or 404 never falls back,
  and an answer that serves nothing (off, killed, not targeted) or a 404 forgets the entry.
  While the change stream (`src/flag-stream.ts`, `GET /flags/stream`, opened by the first read) is
  connected, a read is answered from that cache without asking the server, for up to 60 s per key
  and identity; a `flags_changed` event drops the named keys (all of them when `keys` is empty), and
  with the stream down every read asks the server. A read that finds the stream's first connect in
  flight waits for it, so its answer starts after the open and can be cached (flag-stream-cache-F10).
  An attempt that fails or has not opened after 500 ms is replaced by one immediate retry, also
  given 500 ms, and the read keeps waiting; the whole wait is capped at `flagTimeout` (Beso
  2026-12-01). A failed retry releases the read untrusted and the stream backs off as usual; a
  later reconnect is never waited for. An answer from `/flags/all` (`disableExposure`)
  never serves a later exposing read, because only `/flags/evaluate` records the exposure, and an
  exposing read in a different `sessionId` (trimmed; blank is none) than the one the entry was recorded
  under asks the server too, so the new session's exposure is recorded; a recorded answer may serve a
  `disableExposure` read in any session. The stream holds one socket of the caller's agent for as
  long as the client is open, so a `config.agent` capped with `maxSockets` needs at least 2, or a
  `streamAgent` for the stream (the SDK warns at construction when neither holds). The SDK never
  builds that second agent itself: cloning would drop the caller's TLS and proxy settings.
- **Exposure is chosen by route** (F32 hybrid exposure, Beso 2026-11-17). `/flags/evaluate` records
  the exposure on the server, at the moment code reads the flag, so a single read records.
  `/flags/all` publishes nothing: the fetch behind `allFlags()` and a `{ disableExposure: true }`
  read (sent as `/flags/all` with that one key) never mark anyone exposed. Neither route has an
  `exposure` field. The map `allFlags()` returns reports exposure on read instead: the first
  property read of each served key sends `POST /flags/expose {identification, key, variationId}`
  once for that map (same identification as evaluate, the variationId the server assigned).
  Fire-and-forget, bounded by `flagTimeout`, never throws, never delays the read, never reaches
  `onFlagError`. A key served nothing or without a variationId sends nothing. The server dedupes per
  visitor + flag + variation and answers 202 with nothing published for a shipped/off flag (D3,
  D14). A `disableExposure` read keeps no set and never exposes.

- **`profileId` outranks `userId`, and callers must be told so.** The platform resolves a PROFILE
  entity keyed on `profileId` whenever it is non-blank and only falls through to `userId` when it is
  not, so passing both means assignment is device-scoped and `userId` is ignored. Pass one
  identifier and hold it constant; the sample models exactly one.
- **`sessionId` is what makes `once_per_visit` per-visit.** Unset, the platform stores the literal
  `"default"`, which never differs from itself — so the experience serves once and never again, and
  every exposure event is stamped `"default"`. A caller with no session concept may leave it unset,
  in which case `once_per_visit` degrades to `once` on this channel. That is a choice to make
  knowingly, not a default to inherit.
- **Evaluation is REMOTE only.** No local rule engine, no flag store to poll, and no hashing
  utility: the server buckets, so no second implementation can disagree with it. `check-no-local-bucketing.mjs`
  enforces this in CI and a new bucketing helper will fail the build.
- **No flag read throws** (S11, Beso 2026-11-18). A caller mistake returns the default with
  `reason: 'error'` and an OpenFeature code, and logs one warning per key so a typo stays visible:
  an empty or invalid key is `FLAG_NOT_FOUND` (as is a 404 from `/flags/evaluate`), a context the
  service cannot resolve is `TARGETING_KEY_MISSING`, a missing default resolves `undefined` with
  `GENERAL`. A service failure is `GENERAL` and also reaches `onFlagError`. Only a closed client
  still rejects: that is a lifecycle error, not a flag read. Flag reads time out after
  `flagTimeout` (2 s by default, the same in every SDK); tracking keeps its 10 s `timeout`.

## Errors

Two tiers, and they are not interchangeable: a configuration mistake surfaces when the config is
built, and an API failure carries the status, the body and any `Retry-After`. Ingestion writes and
`consent.grant`/`consent.revoke` never reject for a delivery failure: they resolve `false`, log at
error, and are sent once (429/503 resent once), and the final outcome goes
to `onDeliveryFailure` (INT-7436/INT-7444, CONTRACT-R2 §S1/S2). A request that never reached the
server is the one failure a batch is kept for, because nothing can have been stored.

## Wire shape

The ingest envelope is shared byte-for-byte across the server SDKs:

```
{"track": [{"name": "<event>", "payload": [{eventId, timestamp, profileId?, userId?, accountId?,
                                            data?, userAttributes?, accountAttributes?}]}]}
```

**An absent field is omitted, never sent as null** — a present key is an assertion about the entity.
A divergence here does not fail any test; it ingests cleanly and never appears in a report.

## Credentials

The only credential is the 24-character **source token**, sent as `Authorization: Source <token>`
(contracts.md C-7.2b) — not Basic, not Bearer. It is the whole configuration: the gateway resolves
the org, project and source from it. In 6.0.0 only `POST /v1/track` accepts it; the flag, choose,
recommend and consent routes have none yet. Never log the token and never put it in a URL.

## Node specifics

- **TypeScript is the contract.** Omitting a field from an option type does not forbid it: excess-property
  checks fire only on fresh object literals, so a variable passed in still carries the extra key to the
  wire. Use `field?: never` to actually refuse one, and prove type-level rules with `@ts-expect-error`
  tests where an unused directive fails the build.
- **No bare `git push`, no floating dependency ranges in the published package.**
- `npm run verify:consumer` builds a consumer against the packed tarball. An export nothing imports has
  not shipped, and that job is what catches it.
