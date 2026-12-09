import { describe, expect, it } from 'vitest';
import {
  HOST,
  ORIGIN,
  TRACK_PATH,
  client,
  nock,
  setupNock,
  testLogger,
  waitFor,
} from './helpers';

setupNock();

/**
 * Each test here closes an uncovered line that guards a real behaviour. Lines
 * that were uncovered because they were unreachable or dead were deleted or
 * simplified in the source instead, which is the honest fix for those.
 */

describe('consent: options themselves must be an object', () => {
  it.each([
    ['undefined', undefined],
    ['null', null],
    ['a string', 'userId'],
    ['a number', 7],
  ])('rejects %s rather than reading properties off it', async (_label, value) => {
    await expect(client().consent.grant(value as never)).rejects.toThrow(
      /options are required/,
    );
    expect(nock.pendingMocks()).toEqual([]);
  });

  it('names the method that was called', async () => {
    await expect(client().consent.revoke(undefined as never)).rejects.toThrow(
      /consent\.revoke: options are required/,
    );
    await expect(client().consent.grant(undefined as never)).rejects.toThrow(
      /consent\.grant: options are required/,
    );
  });
});

describe('trackBatch: the argument must be an array', () => {
  it.each([
    ['an object', { event: 'a', userId: 'u' }],
    ['a string', 'a'],
    ['undefined', undefined],
  ])('rejects %s instead of iterating it', async (_label, value) => {
    await expect(client().trackBatch(value as never)).rejects.toThrow(
      /events must be an array/,
    );
    expect(nock.pendingMocks()).toEqual([]);
  });
});

describe('reserved event names: an explicit blank override is rejected', () => {
  it.each([
    [
      'identify',
      (c: ReturnType<typeof client>) => c.identify({ userId: 'u', event: '  ' }),
    ],
    [
      'group',
      (c: ReturnType<typeof client>) =>
        c.group({ userId: 'u', accountId: 'a', event: '' }),
    ],
  ])('%s refuses a blank event rather than sending it', async (_label, call) => {
    // Passing `event` explicitly opts out of the reserved name, so a blank value
    // is a mistake rather than "use the default".
    await expect(call(client())).rejects.toThrow(
      /must be a non-empty string when provided/,
    );
    expect(nock.pendingMocks()).toEqual([]);
  });
});

describe('setConfig: the accepted paths, not just the rejected ones', () => {
  it('adopts a port when the new host carries one', async () => {
    const c = client();
    expect(c.config.port).toBeUndefined();

    c.setConfig({ host: `${HOST}:8443` });
    expect(c.config.port).toBe(8443);

    const scope = nock(`https://${HOST}:8443`).post(TRACK_PATH).reply(200, '');
    await c.track('a', { userId: 'u1' });
    scope.done();
    await c.close();
  });

  it('switches protocol, and the next request uses it', async () => {
    const c = client();
    c.setConfig({ protocol: 'http' });
    expect(c.config.protocol).toBe('http');

    const scope = nock(`http://${HOST}`).post(TRACK_PATH).reply(200, '');
    await c.track('a', { userId: 'u1' });
    scope.done();
    await c.close();
  });
});

describe('batcher: the idle timer flushes without an explicit flush()', () => {
  it('sends a partial batch once flushMs elapses', async () => {
    // Below batch.size, so only the scheduled timer can send it. This is the
    // path a long-lived process actually relies on.
    const widths: number[] = [];
    nock(ORIGIN)
      .post(TRACK_PATH, (b: { track: unknown[] }) => {
        widths.push(b.track.length);
        return true;
      })
      .reply(200, '');

    const c = client({
      logger: testLogger(),
      batch: { size: 50, flushMs: 30, maxQueue: 100, flushOnExit: false },
    });
    await c.track('a', { userId: 'u1' });
    await c.track('b', { userId: 'u1' });
    expect(c.buffered).toBe(2);

    // Wait on the end state, not on the request being observed: nock's body
    // matcher runs when the request is sent, which is before the response
    // arrives and before the batcher splices the queue.
    await waitFor(() => c.buffered === 0);

    expect(widths).toEqual([2]);
    await c.close();
  });
});

describe('batcher: the beforeExit hook actually drains', () => {
  it('flushes when the process signals it is about to exit', async () => {
    // flushOnExit is the default, and it is the only thing standing between a
    // buffered event and a process that ends normally.
    const widths: number[] = [];
    nock(ORIGIN)
      .post(TRACK_PATH, (b: { track: unknown[] }) => {
        widths.push(b.track.length);
        return true;
      })
      .reply(200, '');

    const c = client({
      logger: testLogger(),
      batch: { size: 50, flushMs: 10_000, maxQueue: 100, flushOnExit: true },
    });
    await c.track('a', { userId: 'u1' });
    expect(c.buffered).toBe(1);

    process.emit('beforeExit', 0);
    await waitFor(() => c.buffered === 0);

    expect(widths).toEqual([1]);
    await c.close();
  });
});

describe('ecommerce: an explicit timestamp reaches every product line', () => {
  it('uses the supplied time rather than now', async () => {
    // trackLines has its own timestamp branch, separate from track().
    const bodies: Array<{ track: Array<{ payload: Array<Record<string, unknown>> }> }> =
      [];
    nock(ORIGIN)
      .post(TRACK_PATH, (b: (typeof bodies)[number]) => {
        bodies.push(b);
        return true;
      })
      .reply(200, '');

    const when = new Date('2026-03-04T05:06:07.000Z');
    await client().ecommerce.ordered({
      userId: 'u1',
      products: [{ productId: 'p1' }, { productId: 'p2' }],
      timestamp: when,
    } as never);

    const stamps = bodies[0]!.track[0]!.payload.map((i) => i.timestamp);
    expect(stamps).toEqual([when.getTime(), when.getTime()]);
  });
});

describe('batcher: an error that is not an IntemptApiError', () => {
  it('drops and reports the batch, rather than crashing the drain (INT-7436)', async () => {
    // A circular payload makes JSON.stringify throw a raw TypeError inside post(),
    // so the batcher receives something that is not a delivery outcome. Resending
    // cannot fix an unserialisable payload, so it is dropped and reported.
    const logger = testLogger();
    const c = client({
      logger,
      batch: { size: 1, flushMs: 1, maxQueue: 10, flushOnExit: false },
    });

    const circular: Record<string, unknown> = { a: 1 };
    circular.self = circular;
    await c.track('circular', { userId: 'u1', properties: circular });
    await c.flush();

    expect(
      logger.calls.error.some((a) => String(a[0]).includes('could not be sent; dropped')),
    ).toBe(true);
    expect(nock.pendingMocks()).toEqual([]);
  });
});
