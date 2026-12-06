/*
    The agent/proxy setup and the response-classification shape are adapted from
    mixpanel-node (lib/mixpanel-node.js send_request),
    Copyright (c) 2012 Carl Sverre, released under the MIT license.
    See NOTICE.

    The transport itself is not inherited: Intempt takes a JSON POST body and a
    Basic Authorization header, not a base64 query string.
*/

import http from 'node:http';
import https from 'node:https';
import { HttpsProxyAgent } from 'https-proxy-agent';
import type { SourceTokenCredentials } from './source-token';
import type { ResolvedConfig } from './types';
import { LIB_HEADER, LIB_NAME, LIB_VERSION } from './stamp';

/** Three missed 15 s heartbeats (contract C2): the stream is treated as dead and reopened. */
export const STREAM_IDLE_MS = 45_000;

export interface StreamHandlers {
  onOpen(): void;
  onMessage(event: string, data: string): void;
  onClose(): void;
}

export interface StreamHandle {
  close(): void;
}

/** The call has no route for the short source token in this version, so nothing was sent. */
export class IntemptRouteUnavailableError extends Error {
  readonly call: string;

  constructor(call: string) {
    super(
      `${call}: no route for the source token yet; this call is not available in this version`,
    );
    this.name = 'IntemptRouteUnavailableError';
    this.call = call;
  }
}

/** A non-2xx response, or a transport failure with no response at all. */
export class IntemptApiError extends Error {
  readonly status?: number;
  readonly body?: string;
  readonly retryAfterMs?: number;
  readonly cause?: unknown;
  /** The request ran past `timeout`. Without it a timeout reads like any other status-less failure. */
  readonly timedOut: boolean;

  constructor(
    message: string,
    detail: {
      status?: number;
      body?: string;
      retryAfterMs?: number;
      cause?: unknown;
      timedOut?: boolean;
    } = {},
  ) {
    super(message);
    this.name = 'IntemptApiError';
    // Assigned unconditionally. These four are declared class fields and the
    // target is ES2022, so `useDefineForClassFields` already defines every one of
    // them as an own property set to undefined before this runs. Guarding each
    // assignment with `!== undefined` therefore changed nothing an caller could
    // observe — `'status' in error` is true either way — and mutation testing
    // flagged all four conditionals as unkillable for that reason.
    this.status = detail.status;
    this.body = detail.body;
    this.retryAfterMs = detail.retryAfterMs;
    this.cause = detail.cause;
    this.timedOut = detail.timedOut === true;
  }

  /** True for statuses worth retrying: 408, 429, and any 5xx. */
  get retryable(): boolean {
    if (this.status === undefined) return true; // transport error or timeout
    return this.status === 408 || this.status === 429 || this.status >= 500;
  }
}

/**
 * How a pooled keep-alive socket the server already closed fails the next write. On a REUSED
 * socket before any response byte this means the request never reached a live peer (ruling R5),
 * so it is reconnected once, the way undici, URLSession and Java's HttpClient do internally.
 */
const STALE_SOCKET_CODES = new Set(['ECONNRESET', 'EPIPE']);

/** Failures on a reused socket before any response byte, both on the first try and the reconnect. */
const staleSocketFailures = new WeakSet<IntemptApiError>();

/** True when the request and its one reconnect both died on a stale pooled socket: never reached. */
export function staleSocketFailure(error: IntemptApiError): boolean {
  return staleSocketFailures.has(error);
}

export interface TransportResponse<T = unknown> {
  status: number;
  body: T;
  raw: string;
}

function parseRetryAfter(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return seconds * 1000;
  }
  const date = Date.parse(value);
  if (!Number.isNaN(date)) {
    return Math.max(0, date - Date.now());
  }
  return undefined;
}

/**
 * Owns the sockets and the credential. One instance per client, so keep-alive
 * agents and the cached Basic value are reused across every request.
 */
export class Transport {
  #config: ResolvedConfig;
  readonly #credentials: SourceTokenCredentials;
  readonly #agents: { http: http.Agent; https: https.Agent } | null;
  readonly #proxyAgent: HttpsProxyAgent<string> | null;

  constructor(config: ResolvedConfig, credentials: SourceTokenCredentials) {
    this.#config = config;
    this.#credentials = credentials;

    // A caller-supplied agent wins outright: if someone configured mTLS or a
    // private CA, silently layering our own proxy agent over it would break it.
    if (config.agent) {
      this.#agents = null;
      this.#proxyAgent = null;
      // The stream holds one socket for as long as the client is open (n2:impact:F1), so a cap
      // of 1 would queue every request behind it. The agent cannot be cloned without dropping
      // the caller's TLS and proxy settings, so say so instead of failing silently.
      if (!config.streamAgent && config.agent.maxSockets < 2) {
        config.logger.warn(
          'Intempt: the agent has maxSockets below 2, and the flag stream holds one socket for as ' +
            'long as the client is open, so requests queue behind it. Raise maxSockets to 2 or ' +
            'pass streamAgent.',
        );
      }
      return;
    }

    const keepAlive = config.keepAlive;
    this.#agents = {
      http: new http.Agent({ keepAlive }),
      https: new https.Agent({ keepAlive }),
    };

    const proxyUrl = process.env.HTTPS_PROXY ?? process.env.HTTP_PROXY;
    this.#proxyAgent = proxyUrl ? new HttpsProxyAgent(proxyUrl, { keepAlive }) : null;
  }

  setConfig(config: ResolvedConfig): void {
    this.#config = config;
  }

  /** The gateway route for the source token; `/v1/track` is the only one built so far. */
  gatewayPath(route: 'track'): string {
    return `${this.#config.path}/v1/${route}`;
  }

  /**
   * Calls that used `/v1/{org}/projects/{project}` have no route for the short token yet
   * (plan.md Decisions 6 Dec, item 7); failing here keeps them from reaching an old route.
   */
  pendingRoute(call: string): never {
    throw new IntemptRouteUnavailableError(call);
  }

  /** `timeout` overrides the client-wide one for this request: flag reads use `flagTimeout`. */
  async post<T = unknown>(
    path: string,
    body: unknown,
    { timeout = this.#config.timeout }: { timeout?: number } = {},
  ): Promise<TransportResponse<T>> {
    const payload = Buffer.from(JSON.stringify(body), 'utf8');
    const requestLib = this.#config.protocol === 'https' ? https : http;
    // Always defined: #agents is only null when config.agent was supplied, and a
    // supplied agent takes precedence, so there is no case with neither.
    const agent: http.Agent =
      this.#config.agent ?? this.#proxyAgent ?? this.#agents![this.#config.protocol];

    if (this.#config.debug) {
      this.#config.logger.debug('[intempt] POST', path, body);
    }

    const options: http.RequestOptions = {
      host: this.#config.host,
      method: 'POST',
      path,
      agent,
      timeout,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': payload.byteLength,
        Authorization: this.#credentials.toAuthorizationHeader(),
        [LIB_HEADER]: `${LIB_NAME}/${LIB_VERSION}`,
      },
    };
    if (this.#config.port !== undefined) {
      options.port = this.#config.port;
    }

    try {
      return await this.#exchange<T>(requestLib, options, payload);
    } catch (error) {
      if (!(error instanceof IntemptApiError) || !staleSocketFailure(error)) throw error;
      // The agent dropped the dead socket, so this takes a fresh one unless another idle socket
      // is also stale; that second failure leaks out still marked, and delivery keeps the batch.
      return this.#exchange<T>(requestLib, options, payload);
    }
  }

  #exchange<T>(
    requestLib: typeof http | typeof https,
    options: http.RequestOptions,
    payload: Buffer,
  ): Promise<TransportResponse<T>> {
    return new Promise<TransportResponse<T>>((resolveRaw, rejectRaw) => {
      // A request can end without emitting either `response` or `error`: a socket
      // destroyed elsewhere, or an error value that is not an Error instance.
      // Without this guard the promise never settles and the caller waits
      // forever, which is worse than any failure we could report.
      let settled = false;
      const resolve = (value: TransportResponse<T>): void => {
        if (settled) return;
        settled = true;
        resolveRaw(value);
      };
      const reject = (error: unknown): void => {
        if (settled) return;
        settled = true;
        rejectRaw(error);
      };

      let responded = false;
      const request = requestLib.request(options, (res) => {
        responded = true;
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          const status = res.statusCode ?? 0;

          if (status < 200 || status >= 300) {
            const retryAfterMs = parseRetryAfter(
              res.headers['retry-after'] as string | undefined,
            );
            reject(
              new IntemptApiError(`Intempt API responded ${status}`, {
                status,
                body: raw,
                ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
              }),
            );
            return;
          }

          let parsed: unknown = undefined;
          if (raw.length > 0) {
            try {
              parsed = JSON.parse(raw);
            } catch {
              parsed = raw;
            }
          }
          resolve({ status, body: parsed as T, raw });
        });
      });

      request.on('timeout', () => {
        request.destroy(
          new IntemptApiError(
            `Intempt API request timed out after ${options.timeout}ms`,
            { timedOut: true },
          ),
        );
      });

      request.on('error', (error: unknown) => {
        if (error instanceof IntemptApiError) {
          reject(error);
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        const failure = new IntemptApiError(`Intempt API request failed: ${message}`, {
          cause: error,
        });
        const code = (error as { code?: unknown } | null)?.code;
        if (
          request.reusedSocket &&
          !responded &&
          typeof code === 'string' &&
          STALE_SOCKET_CODES.has(code)
        ) {
          staleSocketFailures.add(failure);
        }
        reject(failure);
      });

      // Last resort. `close` always fires, so if nothing settled the promise by
      // now, nothing ever will.
      request.on('close', () => {
        // Deferred by one tick: `close` can be emitted before a queued response
        // `end` handler runs. If the response did complete, `settled` is already
        // true and this is a no-op.
        setImmediate(() => {
          reject(new IntemptApiError('Intempt API request closed without a response'));
        });
      });

      request.write(payload);
      request.end();
    });
  }

  /**
   * A long-lived GET read as server-sent events. `onClose` fires exactly once, for a refused
   * status, a socket error, an idle stream (no bytes, heartbeat comments included, for
   * STREAM_IDLE_MS) or the server ending it; `close()` ends it without firing `onClose`.
   */
  openStream(path: string, handlers: StreamHandlers): StreamHandle {
    const requestLib = this.#config.protocol === 'https' ? https : http;
    const agent: http.Agent =
      this.#config.streamAgent ??
      this.#config.agent ??
      this.#proxyAgent ??
      this.#agents![this.#config.protocol];
    const options: http.RequestOptions = {
      host: this.#config.host,
      method: 'GET',
      path,
      agent,
      headers: {
        Accept: 'text/event-stream',
        'Cache-Control': 'no-cache',
        Authorization: this.#credentials.toAuthorizationHeader(),
        [LIB_HEADER]: `${LIB_NAME}/${LIB_VERSION}`,
      },
    };
    if (this.#config.port !== undefined) {
      options.port = this.#config.port;
    }

    let finished = false;
    let idle: NodeJS.Timeout | undefined;
    const finish = (notify: boolean): void => {
      if (finished) return;
      finished = true;
      clearTimeout(idle);
      request.destroy();
      if (notify) handlers.onClose();
    };
    const armIdle = (): void => {
      clearTimeout(idle);
      idle = setTimeout(() => finish(true), STREAM_IDLE_MS);
      idle.unref();
    };

    const request = requestLib.request(options, (res) => {
      if (res.statusCode !== 200) {
        this.#config.logger.debug(`[intempt] flag stream refused with ${res.statusCode}`);
        res.resume();
        finish(true);
        return;
      }
      res.setEncoding('utf8');
      armIdle();
      handlers.onOpen();
      let buffer = '';
      let event = '';
      let data: string[] = [];
      res.on('data', (chunk: string) => {
        armIdle();
        buffer += chunk;
        let at: number;
        while ((at = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, at).replace(/\r$/, '');
          buffer = buffer.slice(at + 1);
          if (line === '') {
            if (data.length > 0) handlers.onMessage(event || 'message', data.join('\n'));
            event = '';
            data = [];
          } else if (line.startsWith('event:')) {
            event = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            data.push(line.slice(5).replace(/^ /, ''));
          }
        }
      });
      res.on('end', () => finish(true));
      res.on('error', () => finish(true));
    });
    request.on('error', () => finish(true));
    // A stream that never ends must not keep the process alive: the idle timer is unref'd, the
    // socket is what would still pin the event loop after one flag read.
    request.on('socket', (socket) => socket.unref());
    request.end();
    return { close: () => finish(false) };
  }

  /** Releases keep-alive sockets so a process can exit promptly. */
  destroy(): void {
    // A caller-supplied agent is the caller's to destroy.
    this.#agents?.http.destroy();
    this.#agents?.https.destroy();
    // Behind HTTPS_PROXY/HTTP_PROXY this is the agent every request actually
    // used, so skipping it left live keep-alive sockets open and the process
    // hanging — precisely what destroy() exists to prevent.
    this.#proxyAgent?.destroy();
  }
}
