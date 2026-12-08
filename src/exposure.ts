import type { Identifiers, ResolvedConfig } from './types';
import { compact, visitorHeaders } from './utils';
import { IntemptApiError } from './transport';
import type { Transport } from './transport';

/** C-5.7: one `POST /v1/expose` carries 1..100 items. */
const MAX_BATCH = 100;
const DEFAULT_INTERVAL_MS = 1_000;

export type ExposureItem =
  | {
      experienceId: number;
      variantId: number | null;
      variantKey?: string | null;
      at?: number;
    }
  | { key: string; variationId: number; at?: number };

export interface ExposureWho {
  identification: Identifiers;
  sessionId?: string;
}

export interface ExposureDeps {
  transport: Transport;
  config(): ResolvedConfig;
  intervalMs?: number;
}

interface Group {
  who: ExposureWho;
  items: ExposureItem[];
}

/**
 * Exposures recorded when code reads a variant or flag value, sent in batches. Fire-and-forget: a
 * lost exposure costs one data point and never a value, a throw or a wait for the reader. Imports
 * only the shared core so the `./flags` entry stays free of tracking modules.
 */
export class ExposureQueue {
  readonly #deps: ExposureDeps;
  readonly #groups = new Map<string, Group>();
  readonly #inflight = new Set<Promise<void>>();
  #timer: NodeJS.Timeout | undefined;
  #closed = false;
  #warned = false;

  constructor(deps: ExposureDeps) {
    this.#deps = deps;
  }

  add(who: ExposureWho, item: ExposureItem): void {
    if (this.#closed) return;
    const id = JSON.stringify([who.identification, who.sessionId ?? null]);
    let group = this.#groups.get(id);
    if (group === undefined) {
      group = { who, items: [] };
      this.#groups.set(id, group);
    }
    group.items.push({ ...item });
    if (group.items.length >= MAX_BATCH) {
      this.#groups.delete(id);
      this.#send(group);
    }
    this.#arm();
  }

  #arm(): void {
    if (this.#timer !== undefined || this.#groups.size === 0) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.flush();
    }, this.#deps.intervalMs ?? DEFAULT_INTERVAL_MS);
    this.#timer.unref();
  }

  async flush(): Promise<void> {
    const groups = [...this.#groups.values()];
    this.#groups.clear();
    for (const group of groups) this.#send(group);
    await Promise.allSettled(this.#inflight);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
    // Closed before the flush is awaited: an add() during the await would otherwise re-arm the
    // timer and send after close() resolved.
    this.#closed = true;
    await this.flush();
  }

  #send(group: Group): void {
    const { transport, config } = this.#deps;
    const body = compact({
      identification: group.who.identification,
      sessionId: group.who.sessionId,
      exposures: group.items,
    });
    const run = (async () => {
      try {
        await transport.post(transport.gatewayPath('expose'), body, {
          timeout: config().flagTimeout,
          headers: visitorHeaders(group.who.identification),
        });
      } catch (error) {
        this.#failed(error);
        // Nothing left the machine, so a resend cannot duplicate; a reached or ambiguous failure is
        // dropped (at-least-once is never promised, Beso 2026-12-08).
        if (error instanceof IntemptApiError && error.unreached && !this.#closed)
          this.#requeue(group);
      }
    })();
    this.#inflight.add(run);
    void run.finally(() => this.#inflight.delete(run));
  }

  #requeue(group: Group): void {
    const id = JSON.stringify([group.who.identification, group.who.sessionId ?? null]);
    const queued = this.#groups.get(id);
    if (queued === undefined) {
      this.#groups.set(id, group);
    } else {
      queued.items.unshift(...group.items);
    }
    this.#arm();
  }

  #failed(error: unknown): void {
    if (this.#warned) return;
    this.#warned = true;
    const status = error instanceof IntemptApiError ? ` ${error.status}` : '';
    this.#deps
      .config()
      .logger.warn(
        `[intempt] exposures were not recorded (${status.trim() || 'network'}); further failures are not logged`,
      );
  }
}
