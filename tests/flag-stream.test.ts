import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONNECT_ATTEMPT_MS, FlagStream } from '../src/flag-stream';
import type { StreamHandle, StreamHandlers } from '../src/flag-stream';
import { IntemptFlags } from '../src/flags';
import type { Logger } from '../src';
import { Transport } from '../src/transport';
import { ApiKeyCredentials } from '../src/credentials';
import { resolveConfig } from '../src/config';

// Deliberately NOT importing ./helpers: it loads `nock`, which patches http.ClientRequest at import
// time, so these loopback sockets would be nock passthroughs and the SSE stream would test the
// harness (CLAUDE.md, Testing).
const ORG = 'acme';
const PROJECT = 'web';
const API_KEY = 'pfx0123456789abcdef.sec0123456789abcdef';
const testLogger = (): Logger => ({
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
});

/**
 * F15 stream half (C2): one SSE connection to `/flags/stream`, reconnect backoff 1 s doubling to
 * 60 s, a 60 s cache per (key, person) used only while connected, dropped at once on a
 * `flags_changed` event. The connection is a local fake server on loopback; no real network.
 */
const STREAM_PATH = `/v1/${ORG}/projects/${PROJECT}/flags/stream`;
const EVALUATE_PATH = `/v1/${ORG}/projects/${PROJECT}/flags/evaluate`;
const ALL_PATH = `/v1/${ORG}/projects/${PROJECT}/flags/all`;

describe('FlagStream reconnect', () => {
  let handlers: StreamHandlers[];
  let closed: number;
  const open = (h: StreamHandlers): StreamHandle => {
    handlers.push(h);
    return { close: () => void closed++ };
  };

  beforeEach(() => {
    vi.useFakeTimers();
    handlers = [];
    closed = 0;
  });
  afterEach(() => vi.useRealTimers());

  it('retries the first attempt at once, then after 1 s, doubling to a 60 s ceiling', () => {
    const stream = new FlagStream({ open, onChange: () => {}, onState: () => {} });
    stream.start();
    const waits: number[] = [];
    for (let i = 0; i < 9; i++) {
      const before = handlers.length;
      handlers[before - 1]!.onClose();
      let waited = 0;
      while (handlers.length === before) {
        vi.advanceTimersByTime(1);
        waited++;
      }
      waits.push(waited);
    }
    expect(waits).toEqual([0, 1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]);
    stream.close();
  });

  it('starts over at 1 s after a connection was made', () => {
    const stream = new FlagStream({ open, onChange: () => {}, onState: () => {} });
    stream.start();
    handlers[0]!.onClose();
    handlers[1]!.onClose();
    vi.advanceTimersByTime(1000);
    handlers[2]!.onClose();
    vi.advanceTimersByTime(2000);
    handlers[3]!.onOpen();
    handlers[3]!.onClose();
    vi.advanceTimersByTime(999);
    expect(handlers).toHaveLength(4);
    vi.advanceTimersByTime(1);
    expect(handlers).toHaveLength(5);
    stream.close();
  });

  it('reports connected only between open and close, and stops on close()', () => {
    const states: boolean[] = [];
    const stream = new FlagStream({
      open,
      onChange: () => {},
      onState: (c) => void states.push(c),
    });
    stream.start();
    stream.start();
    expect(handlers).toHaveLength(1);
    handlers[0]!.onOpen();
    expect(stream.connected).toBe(true);
    stream.close();
    expect(closed).toBe(1);
    expect(stream.connected).toBe(false);
    vi.advanceTimersByTime(120_000);
    expect(handlers).toHaveLength(1);
    expect(states).toEqual([true, false]);
  });

  it('turns a flags_changed event into its keys; a malformed one drops everything', () => {
    const seen: string[][] = [];
    const stream = new FlagStream({
      open,
      onChange: (k) => void seen.push(k),
      onState: () => {},
    });
    stream.start();
    const h = handlers[0]!;
    h.onMessage('flags_changed', '{"reason":"kill","keys":["a","b"]}');
    h.onMessage('flags_changed', '{"reason":"change","keys":[]}');
    h.onMessage('flags_changed', 'not json');
    h.onMessage('other', '{"keys":["x"]}');
    expect(seen).toEqual([['a', 'b'], [], []]);
    stream.close();
  });

  it('firstOpen waits only on the first attempt, and resolves after the state change', async () => {
    const order: string[] = [];
    const stream = new FlagStream({
      open,
      onChange: () => {},
      onState: (c) => void order.push(`state:${c}`),
    });
    expect(stream.firstOpen(500)).toBeUndefined();
    stream.start();
    const waiting = stream.firstOpen(500)!.then(() => void order.push('released'));
    handlers[0]!.onOpen();
    await waiting;
    expect(order).toEqual(['state:true', 'released']);
    expect(stream.firstOpen(500)).toBeUndefined();
    handlers[0]!.onClose();
    vi.advanceTimersByTime(1000);
    expect(handlers).toHaveLength(2);
    expect(stream.firstOpen(500)).toBeUndefined();
    stream.close();
  });

  // Beso 2026-12-01: a first attempt that fails or has not opened after CONNECT_ATTEMPT_MS is
  // abandoned for ONE immediate retry, which the read keeps waiting on; a failed retry releases the
  // read and the stream falls back to the normal backoff.
  const settled = (p: Promise<void>) => {
    let done = false;
    void p.then(() => void (done = true));
    return () => done;
  };

  it('a first attempt not open after 500 ms is abandoned and retried at once; the retry opening releases', async () => {
    const states: boolean[] = [];
    const stream = new FlagStream({
      open,
      onChange: () => {},
      onState: (c) => void states.push(c),
    });
    stream.start();
    const done = settled(stream.firstOpen(2_000)!);
    await vi.advanceTimersByTimeAsync(CONNECT_ATTEMPT_MS - 1);
    expect(handlers).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(closed).toBe(1);
    expect(handlers).toHaveLength(2);
    expect(done()).toBe(false);
    handlers[0]!.onOpen();
    await vi.advanceTimersByTimeAsync(0);
    expect(stream.connected).toBe(false);
    expect(done()).toBe(false);
    handlers[1]!.onOpen();
    await vi.advanceTimersByTimeAsync(0);
    expect(done()).toBe(true);
    expect(states).toEqual([true]);
    expect(stream.firstOpen(2_000)).toBeUndefined();
    stream.close();
  });

  it('a refused first attempt is retried at once; a failed retry releases and backs off 1 s', async () => {
    const stream = new FlagStream({ open, onChange: () => {}, onState: () => {} });
    stream.start();
    const done = settled(stream.firstOpen(2_000)!);
    handlers[0]!.onClose();
    expect(handlers).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(done()).toBe(false);
    handlers[1]!.onClose();
    await vi.advanceTimersByTimeAsync(0);
    expect(done()).toBe(true);
    expect(stream.firstOpen(2_000)).toBeUndefined();
    await vi.advanceTimersByTimeAsync(999);
    expect(handlers).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(handlers).toHaveLength(3);
    expect(stream.firstOpen(2_000)).toBeUndefined();
    handlers[2]!.onClose();
    await vi.advanceTimersByTimeAsync(1_999);
    expect(handlers).toHaveLength(3);
    stream.close();
  });

  it('a retry not open after 500 ms is abandoned, releases the read, and backs off 1 s', async () => {
    const stream = new FlagStream({ open, onChange: () => {}, onState: () => {} });
    stream.start();
    const done = settled(stream.firstOpen(2_000)!);
    await vi.advanceTimersByTimeAsync(CONNECT_ATTEMPT_MS);
    expect(handlers).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(CONNECT_ATTEMPT_MS - 1);
    expect(done()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done()).toBe(true);
    expect(closed).toBe(2);
    handlers[1]!.onOpen();
    expect(stream.connected).toBe(false);
    await vi.advanceTimersByTimeAsync(999);
    expect(handlers).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(handlers).toHaveLength(3);
    expect(stream.firstOpen(2_000)).toBeUndefined();
    handlers[2]!.onOpen();
    expect(stream.connected).toBe(true);
    stream.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("the read's own bound caps the wait while the stream keeps trying", async () => {
    const stream = new FlagStream({ open, onChange: () => {}, onState: () => {} });
    stream.start();
    const done = settled(stream.firstOpen(300)!);
    await vi.advanceTimersByTimeAsync(299);
    expect(done()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done()).toBe(true);
    const later = settled(stream.firstOpen(2_000)!);
    await vi.advanceTimersByTimeAsync(CONNECT_ATTEMPT_MS - 300);
    expect(handlers).toHaveLength(2);
    handlers[1]!.onOpen();
    await vi.advanceTimersByTimeAsync(0);
    expect(later()).toBe(true);
    stream.close();
  });

  it('a later reconnect is never abandoned at 500 ms', async () => {
    const stream = new FlagStream({ open, onChange: () => {}, onState: () => {} });
    stream.start();
    handlers[0]!.onOpen();
    handlers[0]!.onClose();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(handlers).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(10 * CONNECT_ATTEMPT_MS);
    expect(closed).toBe(0);
    expect(handlers).toHaveLength(2);
    handlers[1]!.onOpen();
    expect(stream.connected).toBe(true);
    stream.close();
  });

  it('close() releases a waiting read and cancels the abandon timer', async () => {
    const stream = new FlagStream({ open, onChange: () => {}, onState: () => {} });
    stream.start();
    const done = settled(stream.firstOpen(2_000)!);
    stream.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(done()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(handlers).toHaveLength(1);
  });
});

describe('flag cache with a stream', () => {
  let server: http.Server;
  let sse: http.ServerResponse[];
  let streamHits: number;
  let streamAuth: string | undefined;
  let evaluateAnswers: Array<Record<string, unknown>>;
  let evaluateHits: number;
  let allHits: number;
  let streamDelay: number;
  let streamStatus: number;
  let streamPlan: Array<{ delay?: number; status?: number }>;
  let evaluateDelay: number;

  beforeEach(async () => {
    sse = [];
    streamDelay = 0;
    evaluateDelay = 0;
    streamStatus = 200;
    streamPlan = [];
    streamHits = 0;
    evaluateHits = 0;
    allHits = 0;
    evaluateAnswers = [];
    server = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === STREAM_PATH) {
        streamHits++;
        streamAuth = req.headers.authorization;
        sse.push(res);
        const plan = streamPlan.shift() ?? {};
        const status = plan.status ?? streamStatus;
        setTimeout(() => {
          if (status !== 200) {
            res.writeHead(status).end();
            return;
          }
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(': hb\n\n');
        }, plan.delay ?? streamDelay);
        return;
      }
      if (req.method === 'POST' && req.url === EVALUATE_PATH) {
        req.resume();
        req.on('end', () => {
          evaluateHits++;
          const answer = evaluateAnswers.shift();
          setTimeout(() => {
            if (answer === undefined) {
              res.writeHead(503).end('{}');
              return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(answer));
          }, evaluateDelay);
        });
        return;
      }
      if (req.method === 'POST' && req.url === ALL_PATH) {
        req.resume();
        req.on('end', () => {
          allHits++;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ flags: [served('blue')] }));
        });
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  });

  afterEach(async () => {
    for (const r of sse) r.destroy();
    await new Promise<void>((r) => server.close(() => r()));
  });

  function flags() {
    return IntemptFlags.init({
      org: ORG,
      project: PROJECT,
      apiKey: API_KEY,
      host: `127.0.0.1:${(server.address() as AddressInfo).port}`,
      protocol: 'http',
      logger: testLogger(),
    });
  }

  const ctx = { userId: 'u-1' };
  const served = (value: unknown) => ({
    key: 'k',
    value,
    valueType: 'string',
    variationId: 1,
    reason: 'targeted',
  });
  const until = async (cond: () => boolean) => {
    for (let i = 0; i < 400 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
    expect(cond()).toBe(true);
  };
  /** The first read waits for the stream it starts, so its answer is trusted and the second is cached. */
  const prime = async (c: ReturnType<typeof flags>) => {
    evaluateAnswers.push(served('blue'));
    await c.variation('k', ctx, 'grey');
    await c.variation('k', ctx, 'grey');
    expect(evaluateHits).toBe(1);
  };
  const event = (data: unknown) =>
    sse[0]!.write(`event: flags_changed\ndata: ${JSON.stringify(data)}\n\n`);

  it('opens one stream with the flag auth and answers repeat reads from the cache', async () => {
    const c = flags();
    await prime(c);
    await expect(c.variation('k', ctx, 'grey')).resolves.toBe('blue');
    await expect(c.variation('k', ctx, 'grey')).resolves.toBe('blue');
    expect(evaluateHits).toBe(1);
    expect(streamHits).toBe(1);
    expect(streamAuth).toMatch(/^Basic /);
    await c.close();
  });

  it('drops the named key at once; the next read asks the server and gets the default for a kill', async () => {
    const c = flags();
    await prime(c);
    evaluateAnswers.push({ key: 'k', value: null, reason: 'killed' });
    event({ reason: 'kill', keys: ['k'] });
    await new Promise((r) => setTimeout(r, 30));
    await expect(c.variationDetail('k', ctx, 'grey')).resolves.toMatchObject({
      value: 'grey',
      reason: 'killed',
    });
    expect(evaluateHits).toBe(2);
    await c.close();
  });

  it('keeps entries for other keys, and keys [] drops every entry', async () => {
    const c = flags();
    await prime(c);
    event({ reason: 'change', keys: ['other'] });
    await new Promise((r) => setTimeout(r, 30));
    await c.variation('k', ctx, 'grey');
    expect(evaluateHits).toBe(1);
    evaluateAnswers.push(served('green'));
    event({ reason: 'change', keys: [] });
    await new Promise((r) => setTimeout(r, 30));
    await expect(c.variation('k', ctx, 'grey')).resolves.toBe('green');
    expect(evaluateHits).toBe(2);
    await c.close();
  });

  it('asks the server every call once the stream is gone, and falls back only on failure', async () => {
    const c = flags();
    await prime(c);
    sse[0]!.destroy();
    await new Promise((r) => setTimeout(r, 30));
    evaluateAnswers.push(served('green'));
    await expect(c.variation('k', ctx, 'grey')).resolves.toBe('green');
    await expect(c.variationDetail('k', ctx, 'grey')).resolves.toMatchObject({
      value: 'green',
      reason: 'cached',
    });
    await c.close();
  });

  it('close() ends the stream and does not reconnect', async () => {
    const c = flags();
    await prime(c);
    await c.close();
    await until(() => sse[0]!.destroyed || sse[0]!.writableEnded);
    await new Promise((r) => setTimeout(r, 1200));
    expect(streamHits).toBe(1);
  });

  it('an unexposed read never satisfies a later exposing read, so the exposure is recorded', async () => {
    const c = flags();
    const other = { userId: 'u-2' };
    evaluateAnswers.push(served('blue'));
    await c.variation('k', ctx, 'grey');
    await until(() => sse.length === 1);
    await new Promise((r) => setTimeout(r, 20));
    await c.variation('k', other, 'grey', { disableExposure: true });
    await c.variation('k', other, 'grey', { disableExposure: true });
    expect(allHits).toBe(1);
    evaluateAnswers.push(served('blue'));
    await expect(c.variation('k', other, 'grey')).resolves.toBe('blue');
    expect(evaluateHits).toBe(2);
    await c.close();
  });

  it('a read in another session is not served from the cache, so its exposure is recorded', async () => {
    const c = flags();
    const a = { userId: 'u-1', sessionId: 'sess-a' };
    evaluateAnswers.push(served('blue'));
    await c.variation('k', a, 'grey');
    await c.variation('k', a, 'grey');
    expect(evaluateHits).toBe(1);
    await c.variation('k', { userId: 'u-1', sessionId: ' sess-a ' }, 'grey');
    await c.variation('k', a, 'grey');
    expect(evaluateHits).toBe(1);
    evaluateAnswers.push(served('blue'));
    await c.variation('k', { userId: 'u-1', sessionId: 'sess-b' }, 'grey');
    expect(evaluateHits).toBe(2);
    await c.variation('k', { userId: 'u-1', sessionId: 'sess-b' }, 'grey');
    expect(evaluateHits).toBe(2);
    evaluateAnswers.push(served('blue'));
    await c.variation('k', ctx, 'grey');
    expect(evaluateHits).toBe(3);
    await c.variation('k', { userId: 'u-1', sessionId: '   ' }, 'grey');
    expect(evaluateHits).toBe(3);
    await c.close();
  });

  it("a disableExposure read is served from any session's recorded entry", async () => {
    const c = flags();
    await prime(c);
    await c.variation('k', { userId: 'u-1', sessionId: 'other' }, 'grey', {
      disableExposure: true,
    });
    expect(allHits).toBe(0);
    await c.close();
  });

  it('a recorded read satisfies a later disableExposure read from the cache', async () => {
    const c = flags();
    await prime(c);
    await expect(c.variation('k', ctx, 'grey', { disableExposure: true })).resolves.toBe(
      'blue',
    );
    expect(allHits).toBe(0);
    await c.close();
  });
  // flag-stream-cache-F10 (batch mcp-1796071786-90): the first read of a fresh client captured
  // "not connected" before the lazy stream opened, so its answer was never trusted and the next
  // read evaluated again (3 evaluates for sess-A, sess-A, sess-B where a warm stream made 2).
  it('a read made while the stream first connects waits for it, so the next read is cached', async () => {
    streamDelay = 50;
    const c = flags();
    const a = { userId: 'u-1', sessionId: 'sess-a' };
    evaluateAnswers.push(served('blue'), served('blue'));
    await expect(c.variation('k', a, 'grey')).resolves.toBe('blue');
    await expect(c.variation('k', a, 'grey')).resolves.toBe('blue');
    expect(evaluateHits).toBe(1);
    await c.variation('k', { userId: 'u-1', sessionId: 'sess-b' }, 'grey');
    expect(evaluateHits).toBe(2);
    await c.close();
  });

  it('reads that race the first connect all wait for the same open', async () => {
    streamDelay = 50;
    const c = flags();
    evaluateAnswers.push(served('blue'), served('blue'));
    await Promise.all([c.variation('k', ctx, 'grey'), c.variation('k', ctx, 'grey')]);
    expect(evaluateHits).toBe(2);
    await c.variation('k', ctx, 'grey');
    expect(evaluateHits).toBe(2);
    expect(streamHits).toBe(1);
    await c.close();
  });

  it('waits for the first attempt and one retry, 500 ms each, then evaluates untrusted', async () => {
    streamDelay = 3_000;
    const c = flags();
    evaluateAnswers.push(served('blue'), served('blue'));
    const began = Date.now();
    await expect(c.variation('k', ctx, 'grey')).resolves.toBe('blue');
    const took = Date.now() - began;
    expect(took).toBeGreaterThanOrEqual(2 * CONNECT_ATTEMPT_MS - 20);
    expect(took).toBeLessThan(2 * CONNECT_ATTEMPT_MS + 400);
    expect(streamHits).toBe(2);
    await c.variation('k', ctx, 'grey');
    expect(evaluateHits).toBe(2);
    await c.close();
  });

  it('a first connect still pending at 500 ms is replaced by one retry, whose open serves the read', async () => {
    streamPlan = [{ delay: 3_000 }];
    const c = flags();
    evaluateAnswers.push(served('blue'), served('blue'));
    const began = Date.now();
    await expect(c.variation('k', ctx, 'grey')).resolves.toBe('blue');
    const took = Date.now() - began;
    expect(took).toBeGreaterThanOrEqual(CONNECT_ATTEMPT_MS - 20);
    expect(took).toBeLessThan(CONNECT_ATTEMPT_MS + 400);
    expect(streamHits).toBe(2);
    await c.variation('k', ctx, 'grey');
    expect(evaluateHits).toBe(1);
    await c.close();
  });

  it('a refused first connect is retried at once, and the retry serves the read', async () => {
    streamPlan = [{ status: 503 }];
    const c = flags();
    evaluateAnswers.push(served('blue'), served('blue'));
    const began = Date.now();
    await c.variation('k', ctx, 'grey');
    expect(Date.now() - began).toBeLessThan(CONNECT_ATTEMPT_MS / 2);
    expect(streamHits).toBe(2);
    await c.variation('k', ctx, 'grey');
    expect(evaluateHits).toBe(1);
    await c.close();
  });

  it('caps the wait at flagTimeout when that is shorter', async () => {
    streamDelay = 3_000;
    const c = IntemptFlags.init({
      org: ORG,
      project: PROJECT,
      apiKey: API_KEY,
      host: `127.0.0.1:${(server.address() as AddressInfo).port}`,
      protocol: 'http',
      logger: testLogger(),
      flagTimeout: 100,
    });
    evaluateAnswers.push(served('blue'));
    const began = Date.now();
    await c.variation('k', ctx, 'grey');
    expect(Date.now() - began).toBeLessThan(CONNECT_ATTEMPT_MS - 100);
    await c.close();
  });

  it('a stream refused twice releases the waiting read at once and is not waited for again', async () => {
    streamStatus = 503;
    const c = flags();
    evaluateAnswers.push(served('blue'), served('blue'));
    const began = Date.now();
    await c.variation('k', ctx, 'grey');
    expect(Date.now() - began).toBeLessThan(CONNECT_ATTEMPT_MS / 2);
    expect(streamHits).toBe(2);
    streamDelay = 3_000;
    streamStatus = 200;
    await new Promise((r) => setTimeout(r, 1_100));
    expect(streamHits).toBe(3);
    const again = Date.now();
    await c.variation('k', ctx, 'grey');
    expect(Date.now() - again).toBeLessThan(CONNECT_ATTEMPT_MS / 2);
    expect(evaluateHits).toBe(2);
    await c.close();
  });

  // The guards below were exercised only by the first-read race before F10; each is the case where
  // an answer must not be served as fresh even though the stream is connected when it is read.
  it('an answer from before a reconnect is not fresh: changes while down were missed', async () => {
    const c = flags();
    await prime(c);
    sse[0]!.destroy();
    await until(() => sse.length === 2);
    await new Promise((r) => setTimeout(r, 30));
    evaluateAnswers.push(served('green'));
    await expect(c.variation('k', ctx, 'grey')).resolves.toBe('green');
    expect(evaluateHits).toBe(2);
    await c.variation('k', ctx, 'grey');
    expect(evaluateHits).toBe(2);
    await c.close();
  });

  it('an answer is fresh for 60 s, not longer', async () => {
    const c = flags();
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    await prime(c);
    clock.mockReturnValue(now + 60_000);
    await c.variation('k', ctx, 'grey');
    expect(evaluateHits).toBe(1);
    clock.mockReturnValue(now + 60_001);
    evaluateAnswers.push(served('blue'));
    await c.variation('k', ctx, 'grey');
    expect(evaluateHits).toBe(2);
    clock.mockRestore();
    await c.close();
  });

  it.each([
    ['a flags_changed naming the key', () => event({ reason: 'change', keys: ['k'] })],
    ['a flags_changed with keys []', () => event({ reason: 'change', keys: [] })],
    ['the stream dropping', () => sse[0]!.destroy()],
  ])('an answer in flight during %s is not cached', async (name, during) => {
    const c = flags();
    await prime(c);
    event({ reason: 'change', keys: ['k'] });
    await new Promise((r) => setTimeout(r, 30));
    evaluateDelay = 60;
    evaluateAnswers.push(served('blue'));
    const read = c.variation('k', ctx, 'grey');
    await until(() => evaluateHits === 2);
    during();
    await read;
    evaluateDelay = 0;
    await until(() => sse.length === (name === 'the stream dropping' ? 2 : 1));
    await new Promise((r) => setTimeout(r, 30));
    evaluateAnswers.push(served('blue'));
    await c.variation('k', ctx, 'grey');
    expect(evaluateHits).toBe(3);
    await c.close();
  });

  it('an answer in flight for another key survives a flags_changed for a different key', async () => {
    const c = flags();
    await prime(c);
    event({ reason: 'change', keys: ['k'] });
    await new Promise((r) => setTimeout(r, 30));
    evaluateDelay = 60;
    evaluateAnswers.push(served('blue'));
    const read = c.variation('k', ctx, 'grey');
    await until(() => evaluateHits === 2);
    event({ reason: 'change', keys: ['other'] });
    await read;
    await c.variation('k', ctx, 'grey');
    expect(evaluateHits).toBe(2);
    await c.close();
  });

  it('close() releases a read waiting on the first connect', async () => {
    streamDelay = 3_000;
    const c = flags();
    evaluateAnswers.push(served('blue'));
    const began = Date.now();
    const read = c.variation('k', ctx, 'grey');
    await until(() => sse.length === 1);
    await c.close();
    await read;
    expect(Date.now() - began).toBeLessThan(CONNECT_ATTEMPT_MS / 2);
  });
});

describe('openStream socket', () => {
  let server: http.Server;
  let sockets: Array<import('node:net').Socket>;

  beforeEach(async () => {
    sockets = [];
    server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': hb\n\n');
      sockets.push(res.socket!);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  });
  afterEach(async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((r) => server.close(() => r()));
  });

  it("does not hold the process open: the client socket is unref'd", async () => {
    const config = resolveConfig({
      org: ORG,
      project: PROJECT,
      apiKey: API_KEY,
      host: `127.0.0.1:${(server.address() as AddressInfo).port}`,
      protocol: 'http',
      logger: testLogger(),
    });
    const transport = new Transport(config, new ApiKeyCredentials(API_KEY));
    const made: http.ClientRequest[] = [];
    const real = http.request;
    const spy = vi.spyOn(http, 'request').mockImplementation(((...args: unknown[]) => {
      const req = (real as (...a: unknown[]) => http.ClientRequest)(...args);
      made.push(req);
      return req;
    }) as typeof http.request);
    let opened = false;
    const handle = transport.openStream(STREAM_PATH, {
      onOpen: () => void (opened = true),
      onMessage: () => {},
      onClose: () => {},
    });
    for (let i = 0; i < 400 && !opened; i++) await new Promise((r) => setTimeout(r, 5));
    spy.mockRestore();
    expect(opened).toBe(true);
    const handleOf = (made[0]!.socket as unknown as { _handle: { hasRef(): boolean } })
      ._handle;
    expect(handleOf.hasRef()).toBe(false);
    handle.close();
    transport.destroy();
  });

  // n2:impact:F1: the stream holds one socket for as long as the client is open, so on a caller
  // agent capped at maxSockets 1 every POST queued behind it. `streamAgent` takes the stream
  // off that agent.
  const streamConfig = (extra: Record<string, unknown>) =>
    resolveConfig({
      org: ORG,
      project: PROJECT,
      apiKey: API_KEY,
      host: `127.0.0.1:${(server.address() as AddressInfo).port}`,
      protocol: 'http',
      logger: testLogger(),
      ...extra,
    });
  const waitOpen = async (transport: Transport): Promise<StreamHandle> => {
    let opened = false;
    const handle = transport.openStream(STREAM_PATH, {
      onOpen: () => void (opened = true),
      onMessage: () => {},
      onClose: () => {},
    });
    for (let i = 0; i < 400 && !opened; i++) await new Promise((r) => setTimeout(r, 5));
    expect(opened).toBe(true);
    return handle;
  };

  it('opens the stream on streamAgent, leaving a capped agent free for requests', async () => {
    const agent = new http.Agent({ maxSockets: 1 });
    const streamAgent = new http.Agent({ keepAlive: false });
    const transport = new Transport(
      streamConfig({ agent, streamAgent }),
      new ApiKeyCredentials(API_KEY),
    );
    const handle = await waitOpen(transport);
    expect(Object.keys(streamAgent.sockets)).toHaveLength(1);
    expect(Object.keys(agent.sockets)).toHaveLength(0);
    handle.close();
    transport.destroy();
    agent.destroy();
    streamAgent.destroy();
  });

  it('leaves streamAgent for the caller to destroy', async () => {
    const streamAgent = new http.Agent({ keepAlive: false });
    const destroy = vi.spyOn(streamAgent, 'destroy');
    const transport = new Transport(
      streamConfig({ streamAgent }),
      new ApiKeyCredentials(API_KEY),
    );
    transport.destroy();
    expect(destroy).not.toHaveBeenCalled();
    streamAgent.destroy();
  });

  it('warns once at construction when the caller agent is capped below 2 and no streamAgent is set', () => {
    const warn = vi.fn();
    const logger = { ...testLogger(), warn };
    const agent = new http.Agent({ maxSockets: 1 });
    new Transport(streamConfig({ agent, logger }), new ApiKeyCredentials(API_KEY));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain('streamAgent');
    agent.destroy();
  });

  it.each([
    ['an uncapped agent', { agent: new http.Agent() }],
    [
      'a capped agent with a streamAgent',
      { agent: new http.Agent({ maxSockets: 1 }), streamAgent: new http.Agent() },
    ],
    ['no agent', {}],
  ])('does not warn for %s', (_name, extra) => {
    const warn = vi.fn();
    new Transport(
      streamConfig({ ...extra, logger: { ...testLogger(), warn } }),
      new ApiKeyCredentials(API_KEY),
    );
    expect(warn).not.toHaveBeenCalled();
  });
});
