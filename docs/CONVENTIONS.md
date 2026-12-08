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

- **Flags are read from the choose answer** (6.1.0; plan.md Decisions 6 Dec items 17-30). `variation()`,
  the typed calls and `allFlags()` send `POST /v1/choose` with `exposure: false` (`names: [key]` for
  one key, none for all) and read `flags[key]` through one parse function (`parseFlag`, UNVERIFIED
  against the server until audience-service ships the shape). `choose()` serves experiments and
  personalizations over the same route. A key missing from `flags` returns the caller's default.
  The evaluator lives in `src/flag-evaluator.ts` (internal) and the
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
- **Last-known value on failure** (F15; Beso 2026-11-18). When a read fails with a timeout, a network
  error, a 5xx, 429 or 408, or an unparseable answer, the last value served for that key and identity
  is returned with `reason: 'cached'`, for up to 24 h; at most 10,000 entries per client, oldest
  dropped. A 400 or 401/403 never falls back, and an answer that serves nothing (off, killed, not
  targeted) or lacks the key forgets the entry. There is no stream and no fresh cache: every read asks
  the server.
- **Exposure is recorded on read** (6.1.0). The server is always asked with `exposure: false`. When
  code reads a flag value, a `choose()` body (a getter that spread and `JSON.stringify` also trigger)
  or a key of the `allFlags()` map, the exposure is queued in `src/exposure.ts` and sent in batches
  of up to 100 to `POST /v1/expose` (items `{experienceId, variantId}` or `{key, variationId}`),
  flushed on a 1 s timer and on `close()`. Fire-and-forget, never throws, never delays the read;
  nothing is sent after `close()`. A served-nothing flag or a choice without ids exposes nothing.
  `disableExposure` never exposes.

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
the org, project and source from it. 6.1.0 sends it to `/v1/track`, `/v1/choose` (flags included),
`/v1/expose`, `/v1/feeds/{feedId}/data` and `/v1/consents/data`, the routes C-7.2b specifies; only
`/v1/track` is exercised against a real gateway (`scripts/e2e.mjs`), the rest is UNVERIFIED live.
Never log the token and never put it in a URL.

## Node specifics

- **TypeScript is the contract.** Omitting a field from an option type does not forbid it: excess-property
  checks fire only on fresh object literals, so a variable passed in still carries the extra key to the
  wire. Use `field?: never` to actually refuse one, and prove type-level rules with `@ts-expect-error`
  tests where an unused directive fails the build.
- **No bare `git push`, no floating dependency ranges in the published package.**
- `npm run verify:consumer` builds a consumer against the packed tarball. An export nothing imports has
  not shipped, and that job is what catches it.
