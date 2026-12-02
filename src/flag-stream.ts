import type { StreamHandle, StreamHandlers } from './transport';

export type { StreamHandle, StreamHandlers };

const BACKOFF_START_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;
/**
 * How long each of the first two connect attempts may take before it is abandoned (Beso
 * 2026-12-01). The connect measured ~190 ms against staging (flag-stream-cache-F10).
 */
export const CONNECT_ATTEMPT_MS = 500;

export interface FlagStreamDeps {
  open(handlers: StreamHandlers): StreamHandle;
  /** `[]` means "drop every entry": a malformed event cannot be trusted to name its keys. */
  onChange(keys: string[]): void;
  onState(connected: boolean): void;
}

/**
 * The one SSE connection to `/flags/stream` (F15, contract C2): reconnects with a backoff of 1 s
 * doubling to 60 s, reset by a successful open. Timers are unref'd so an idle stream never keeps
 * the process alive; `close()` is final.
 */
export class FlagStream {
  readonly #deps: FlagStreamDeps;
  #handle: StreamHandle | undefined;
  #timer: NodeJS.Timeout | undefined;
  #delay = BACKOFF_START_MS;
  #connected = false;
  #closed = false;
  /**
   * True until the first attempt, or its one immediate retry, opens or gives up (Beso 2026-12-01).
   * Only then is a read held; a later reconnect never holds one.
   */
  #first = true;
  #retried = false;
  #attemptTimer: NodeJS.Timeout | undefined;
  #waiters: Array<() => void> = [];

  constructor(deps: FlagStreamDeps) {
    this.#deps = deps;
  }

  get connected(): boolean {
    return this.#connected;
  }

  start(): void {
    if (this.#closed || this.#handle !== undefined || this.#timer !== undefined) return;
    this.#connect();
  }

  close(): void {
    this.#closed = true;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#handle?.close();
    this.#handle = undefined;
    this.#setConnected(false);
    this.#settle();
  }

  /**
   * While the first attempt or its retry is in flight: a promise that resolves when one opens, both
   * fail, or `ms` pass, whichever is first. Otherwise undefined, so a read never waits on a backoff
   * or a later reconnect. The timers are ref'd on purpose: a script awaiting its first read must not
   * exit mid-wait just because the stream socket is unref'd.
   */
  firstOpen(ms: number): Promise<void> | undefined {
    if (!this.#first || this.#handle === undefined) return undefined;
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.#waiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  #connect(): void {
    const handle = this.#deps.open({
      onOpen: () => {
        if (this.#handle !== handle) return;
        this.#delay = BACKOFF_START_MS;
        this.#setConnected(true);
        this.#settle();
      },
      onMessage: (event, data) => {
        if (this.#handle !== handle || event !== 'flags_changed') return;
        this.#deps.onChange(keysOf(data));
      },
      onClose: () => {
        if (this.#handle !== handle) return;
        this.#handle = undefined;
        this.#setConnected(false);
        if (this.#first) {
          this.#firstFailed();
          return;
        }
        this.#schedule();
      },
    });
    this.#handle = handle;
    if (this.#first) {
      // Cleared whenever this attempt settles (#firstFailed, #settle), so it only fires on `handle`.
      this.#attemptTimer = setTimeout(() => {
        this.#handle = undefined;
        handle.close();
        this.#firstFailed();
      }, CONNECT_ATTEMPT_MS);
    }
  }

  /** One immediate retry, no backoff; when that fails too, release the reads and back off. */
  #firstFailed(): void {
    clearTimeout(this.#attemptTimer);
    if (!this.#retried) {
      this.#retried = true;
      this.#connect();
      return;
    }
    this.#settle();
    this.#schedule();
  }

  #schedule(): void {
    if (this.#closed) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#connect();
    }, this.#delay);
    this.#timer.unref();
    this.#delay = Math.min(this.#delay * 2, BACKOFF_MAX_MS);
  }

  /** After `onState`, so a released read starts no earlier than the connection it trusts. */
  #settle(): void {
    this.#first = false;
    clearTimeout(this.#attemptTimer);
    const waiters = this.#waiters;
    this.#waiters = [];
    for (const release of waiters) release();
  }

  #setConnected(connected: boolean): void {
    if (this.#connected === connected) return;
    this.#connected = connected;
    this.#deps.onState(connected);
  }
}

function keysOf(data: string): string[] {
  try {
    const keys = (JSON.parse(data) as { keys?: unknown }).keys;
    if (Array.isArray(keys) && keys.every((k) => typeof k === 'string')) return keys;
  } catch {
    // falls through: an unreadable event drops everything
  }
  return [];
}
