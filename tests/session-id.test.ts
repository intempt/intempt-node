import { describe, expect, it } from 'vitest';
import { ORIGIN, TRACK_PATH, client, nock, setupNock } from './helpers';

setupNock();

/**
 * INT-7446, CONTRACT-R2 §S5: a server SDK has no session, so it sends NO sessionId on any
 * ingestion write and never invents one. A guard, not a fix: no write path emitted one when this was
 * checked. A flag read sends a caller-supplied `FlagContext.sessionId` so its exposure carries the
 * session (F32, Beso 2026-11-26), and never invents one.
 */
describe('sessionId on the wire (INT-7446)', () => {
  function captureTrack(times: number): unknown[] {
    const bodies: unknown[] = [];
    nock(ORIGIN)
      .post(TRACK_PATH, (body: unknown) => {
        bodies.push(body);
        return true;
      })
      .times(times)
      .reply(200, {});
    return bodies;
  }

  it('is absent from track, trackBatch, identify, group and ecommerce, even when passed', async () => {
    const bodies = captureTrack(5);
    const c = client();
    const sneaky = { userId: 'u1', sessionId: 'caller-session' } as never;

    await c.track('purchase', sneaky);
    await c.trackBatch([{ event: 'a', ...(sneaky as object) } as never]);
    await c.identify(sneaky);
    await c.group({ accountId: 'acc', sessionId: 'caller-session' } as never);
    await c.ecommerce.productViewed({ ...(sneaky as object), productId: 'sku' } as never);
    await c.close();

    expect(bodies).toHaveLength(5);
    expect(JSON.stringify(bodies)).not.toContain('sessionId');
  });
});
