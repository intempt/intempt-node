import { describe, expect, it } from 'vitest';
import {
  CONSENT_PATH,
  ORIGIN,
  TRACK_PATH,
  client,
  feedPath,
  nock,
  setupNock,
} from './helpers';

setupNock();

describe('hasOptedOut', () => {
  // Cross-SDK parity: Android, Swift and React Native expose hasOptedOut().
  it('is the negation of isOptedIn through optOut, optIn and close', async () => {
    const c = client();
    expect(c.hasOptedOut()).toBe(false);
    c.optOut();
    expect(c.hasOptedOut()).toBe(true);
    c.optIn();
    expect(c.hasOptedOut()).toBe(false);
    await c.close();
    expect(c.hasOptedOut()).toBe(true);
  });
});

describe('optOut gates every write path', () => {
  it('suppresses track, trackBatch, identify and group', async () => {
    const c = client();
    c.optOut();

    await c.track('purchase', { userId: 'u1' });
    await c.trackBatch([{ event: 'a', userId: 'u1' }]);
    await c.identify({ userId: 'u1' });
    await c.group({ userId: 'u1', accountId: 'a1' });

    // nock.disableNetConnect means any real request would have thrown.
    expect(nock.pendingMocks()).toEqual([]);
    expect(c.isOptedIn()).toBe(false);
  });

  it('suppresses commerce events', async () => {
    const c = client();
    c.optOut();

    await c.ecommerce.productViewed({ userId: 'u1', productId: 'p1' });
    await c.ecommerce.addedToCart({ userId: 'u1', productId: 'p1', quantity: 2 });
    await c.ecommerce.ordered({ userId: 'u1', products: [{ productId: 'p1' }] });

    expect(nock.pendingMocks()).toEqual([]);
  });

  it('still sends consent grant and revoke (ruling D-5, INT-7437)', async () => {
    // Consent is the person's own instruction, not tracking: a withdrawal must reach the server
    // precisely when they have opted out. intempt-js consent() is not gated on opt-out either.
    const actions: unknown[] = [];
    const scope = nock(ORIGIN)
      .post(CONSENT_PATH, (body: Record<string, unknown>) => {
        actions.push(body.action);
        return true;
      })
      .times(2)
      .reply(200, '');
    const c = client();
    c.optOut();

    await c.consent.grant({ userId: 'u1' });
    await c.consent.revoke({ userId: 'u1' });

    scope.done();
    expect(actions).toEqual(['accept', 'reject']);
  });

  it('still validates arguments while opted out', async () => {
    const c = client();
    c.optOut();
    await expect(c.track('purchase', {})).rejects.toThrow(/one of userId/);
  });

  it('resumes sending after optIn', async () => {
    const scope = nock(ORIGIN).post(TRACK_PATH).reply(200, '');
    const c = client();

    c.optOut();
    await c.track('a', { userId: 'u1' });
    expect(scope.isDone()).toBe(false);

    c.optIn();
    await c.track('b', { userId: 'u1' });
    expect(scope.isDone()).toBe(true);
  });
});

describe('optOut does not gate reads', () => {
  it('leaves recommend working', async () => {
    // It takes an identifier the caller already holds and returns a decision
    // rather than storing anything, so suppressing it would break
    // recommendations for a user who only opted out of collection.
    const feed = nock(ORIGIN).post(feedPath('42')).reply(200, { items: [] });

    const c = client();
    c.optOut();

    await c.recommend({ userId: 'u1', feedId: '42', limit: 3, fields: ['id'] });

    feed.done();
  });
});

describe('close', () => {
  it('throws on a write once closed', async () => {
    const c = client();
    await c.close();

    await expect(c.track('purchase', { userId: 'u1' })).rejects.toThrow(
      /client is closed/,
    );
    expect(nock.pendingMocks()).toEqual([]);
    expect(c.isOptedIn()).toBe(false);
  });

  it('is idempotent', async () => {
    const c = client();
    await c.close();
    await expect(c.close()).resolves.toEqual({ sent: 0, failed: 0 });
  });

  it('reports nothing buffered when batching is off', async () => {
    expect(client().buffered).toBe(0);
    await client().flush();
  });
});

describe('consent path is separate from track', () => {
  it('posts to /consents/data', async () => {
    const scope = nock(ORIGIN).post(CONSENT_PATH).reply(200, '');
    await client().consent.grant({ userId: 'u1' });
    scope.done();
  });
});

describe('optOut discards the buffer at once (SDK-API-CONTRACT optOut, Beso 2026-12-01)', () => {
  // An optIn before the next flush used to send the events captured before optOut: the send-time
  // gate only ran at flush, and by then the caller had opted back in.
  it('does not send pre-optOut events after an optIn before the flush', async () => {
    const c = client({
      batch: { size: 100, flushMs: 10_000, maxQueue: 100, flushOnExit: false },
    });
    await c.track('captured-before-optout', { userId: 'u1' });

    c.optOut();
    expect(c.buffered).toBe(0);

    c.optIn();
    await expect(c.flush()).resolves.toEqual({ sent: 0, failed: 0 });
    expect(nock.pendingMocks()).toEqual([]);
    await c.close();
  });

  it('keeps events captured after optIn', async () => {
    const c = client({
      batch: { size: 100, flushMs: 10_000, maxQueue: 100, flushOnExit: false },
    });
    await c.track('before', { userId: 'u1' });
    c.optOut();
    c.optIn();
    const scope = nock(ORIGIN)
      .post(
        TRACK_PATH,
        (body: { track: { payload: { eventTitle?: string }[] }[] }) =>
          JSON.stringify(body).includes('"after"') &&
          !JSON.stringify(body).includes('"before"'),
      )
      .reply(200, '');
    await c.track('after', { userId: 'u1' });

    await expect(c.flush()).resolves.toEqual({ sent: 1, failed: 0 });
    expect(scope.isDone()).toBe(true);
    await c.close();
  });
});
