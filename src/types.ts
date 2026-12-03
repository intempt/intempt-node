import type { Agent } from 'node:http';
import type { DeliveryFailure } from './delivery';
import type { FlagError } from './flag-evaluator';

/** Minimal logger contract. `console` satisfies it. */
export interface Logger {
  trace(message?: unknown, ...args: unknown[]): void;
  debug(message?: unknown, ...args: unknown[]): void;
  info(message?: unknown, ...args: unknown[]): void;
  warn(message?: unknown, ...args: unknown[]): void;
  error(message?: unknown, ...args: unknown[]): void;
}

export interface BatchOptions {
  /** Events buffered before an automatic flush. */
  size?: number;
  /** Milliseconds between automatic flushes. */
  flushMs?: number;
  /** Hard ceiling on buffered events; further events are dropped and logged. */
  maxQueue?: number;
  /** Flush any remaining events on `process.beforeExit`. Default true. */
  flushOnExit?: boolean;
}

export interface IntemptConfig {
  /** Required with `apiKey`; with `token` it comes from the token's claims. */
  org?: string;
  /** Required with `apiKey`; with `token` it comes from the token's claims. */
  project?: string;
  /** Legacy public API key, in `<prefix>.<secret>` form. Use `token` instead. */
  apiKey?: string;
  /**
   * Per-source client token. Carries org, project and source, so none of those are needed.
   * Pass it here in code only.
   */
  token?: string;
  /**
   * Ingestion source. When present, events go to `/sources/{sourceId}/track`.
   * Required by the server for consent records that identify by `profileId`.
   */
  sourceId?: string;
  host?: string;
  protocol?: 'http' | 'https';
  /** Path prefix before `/v1`. Empty by default. */
  path?: string;
  /** Per-request timeout in milliseconds. */
  timeout?: number;
  /**
   * Timeout for a flag read, in milliseconds. Default 2000, the same in every SDK (S11); a flag
   * read sits on the caller's request path, where tracking's 10 s would stall a page.
   */
  flagTimeout?: number;
  keepAlive?: boolean;
  logger?: Logger;
  debug?: boolean;
  /**
   * `false` (default) sends one request per call and resolves when the server
   * responds. An object enables buffering; see `flush()` and `close()`.
   */
  batch?: false | BatchOptions;
  /**
   * Hard ceiling on events per HTTP request, applied in both modes. The
   * server's real ceiling is not published. A request answered 413 is dropped
   * and reported, not halved and resent (INT-7436): lower this instead.
   */
  maxRequestEvents?: number;
  /**
   * How many requests a single `trackBatch()` may have in flight at once.
   * Defaults to 1 (sequential). Raising it trades bandwidth for wall-clock on
   * large batches.
   */
  maxConcurrentRequests?: number;
  /**
   * Supply your own agent to control TLS: a private CA, a client certificate
   * for mTLS, or an explicit proxy policy. When set, the SDK does not create
   * keep-alive agents and ignores `keepAlive`, `HTTPS_PROXY` and `HTTP_PROXY` —
   * the agent you pass is used verbatim.
   */
  agent?: Agent;
  /**
   * The agent for the flag change stream (`GET /flags/stream`), which holds one socket for as
   * long as the client is open. Set it when `agent` is capped with `maxSockets`: on the same
   * agent the stream takes one of those sockets and a cap of 1 queues every request behind it.
   * Like `agent`, it is used verbatim and is yours to destroy. Defaults to the agent requests use.
   */
  streamAgent?: Agent;
  /**
   * Called once per batch whose delivery finally failed, never per attempt
   * (INT-7444). Delivery problems never reject `track()` and friends; this is
   * where they surface. A listener that throws is caught and logged. Fixed at
   * construction.
   */
  onDeliveryFailure?: (failure: DeliveryFailure) => void;
  /**
   * Called once per flag read that failed and returned the caller's default (INT-7454). A
   * listener that throws is caught and logged. Replaceable through `setConfig`.
   */
  onFlagError?: (error: FlagError) => void;
}

export interface ResolvedBatchOptions extends Required<BatchOptions> {}

export interface ResolvedConfig {
  org: string;
  project: string;
  sourceId?: string;
  host: string;
  port?: number;
  protocol: 'http' | 'https';
  path: string;
  timeout: number;
  flagTimeout: number;
  keepAlive: boolean;
  logger: Logger;
  debug: boolean;
  batch: false | ResolvedBatchOptions;
  maxRequestEvents: number;
  maxConcurrentRequests: number;
  agent?: Agent;
  streamAgent?: Agent;
  onDeliveryFailure?: (failure: DeliveryFailure) => void;
  onFlagError?: (error: FlagError) => void;
}

/**
 * At least one of these must be present.
 *
 * - `userId` — your own identifier for a person: an email, an internal user id.
 * - `accountId` — your own identifier for a company or account.
 *
 * Those are the only two identifiers this SDK accepts, and both are values you
 * already own. Two platform identifiers are deliberately NOT exposed:
 *
 * - `profileId` is the anonymous id the browser SDK mints and keeps on the
 *   device. A server that invents one creates an orphan profile that never
 *   stitches to a real visitor.
 * - `masterId` is assigned internally after identity resolution. There is no
 *   way to look one up from here, and a hardcoded one breaks the moment two
 *   profiles merge.
 *
 * The platform resolves identity from `userId` on its own: it sets
 * `profileId = userId` when only `userId` is given.
 */
export interface Identifiers {
  userId?: string;
  accountId?: string;
}

/**
 * Adds the anonymous browser profile id.
 *
 * Internal, and deliberately NOT part of any option type a v2 caller can reach.
 * It exists for the deprecated 1.x `SDK` shim, whose whole surface was
 * profileId-first and whose callers' data is already keyed that way.
 *
 * The v2 option types below extend `Identifiers`, not this. They used to extend
 * this one, which put `profileId` back on the public surface by structural
 * typing — `client.track('e', { profileId })` compiled — contradicting both the
 * comment on `Identifiers` and the README. Widening a public option type is not
 * the way to feed an internal field: see `InternalTrackOptions` and friends in
 * ingest.ts for the pattern, which consent.ts already used.
 *
 * @internal
 */
export interface LegacyIdentifiers extends Identifiers {
  profileId?: string;
}

/**
 * Refuses `profileId` outright rather than merely omitting it.
 *
 * Omitting was not enough: TypeScript's excess-property check only fires on fresh
 * object literals, so `const o = { userId, profileId }; client.track('e', o)`
 * compiled clean and put profileId on the wire from the pure v2 surface. `never`
 * rejects it however it arrives.
 *
 * The internal types in ingest.ts `Omit` this key before re-adding it as a string,
 * which is what keeps the 1.x shim working.
 */
interface NoProfileId {
  profileId?: never;
}

export type Properties = Record<string, unknown>;

export interface TrackOptions extends Identifiers, NoProfileId {
  properties?: Properties;
  userAttributes?: Properties;
  accountAttributes?: Properties;
  /** Event time as a `Date` or epoch milliseconds. Defaults to now. */
  timestamp?: Date | number;
}

export interface TrackEvent extends TrackOptions {
  event: string;
}

export interface IdentifyOptions extends Identifiers, NoProfileId {
  traits?: Properties;
  /** Override the reserved event name. */
  event?: string;
  timestamp?: Date | number;
}

export interface GroupOptions extends Identifiers, NoProfileId {
  accountId: string;
  attributes?: Properties;
  event?: string;
  timestamp?: Date | number;
}

export interface ConsentOptions extends NoProfileId {
  userId?: string;
  category?: string;
  /** ISO date, epoch string, or `'unlimited'` (default). */
  validUntil?: string;
  email?: string;
  message?: string;
  reason?: string;
  method?: string;
  deviceInfo?: string;
  /** Consent time as a `Date` or epoch milliseconds. Sent to the API in seconds. */
  timestamp?: Date | number;
}

/**
 * Identify with exactly one of `userId` or `accountId`. The feeds API resolves a
 * single entity from an `{id, type}` pair, so the two are mutually exclusive
 * here, unlike on the tracking calls.
 */
export interface RecommendOptions extends Identifiers, NoProfileId {
  feedId: string;
  /** Product attribute names from your catalog schema. */
  fields: string[];
  limit?: number;
  productId?: string;
}

export interface ProductLine {
  productId: string;
  quantity?: number;
}

/** One `{name, payload}` group as accepted by the track endpoint. */
export interface WirePayloadItem {
  eventId: string;
  timestamp: number;
  profileId?: string;
  userId?: string;
  accountId?: string;
  data?: Properties;
  userAttributes?: Properties;
  accountAttributes?: Properties;
}

export interface WireEvent {
  name: string;
  payload: WirePayloadItem[];
}
