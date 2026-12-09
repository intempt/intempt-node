import { describe, expect, it } from 'vitest';
import nock from 'nock';
import { ORIGIN, client, setupNock } from './helpers';

setupNock();

interface Req {
  path: string;
  body: Record<string, any>;
}

function serve(reply: unknown, status = 200) {
  const chooses: Req[] = [];
  const exposes: Req[] = [];
  nock(ORIGIN)
    .persist()
    .post('/v1/choose')
    .reply(status, function (_u, b) {
      chooses.push({ path: this.req.path, body: b as Record<string, any> });
      return reply as nock.Body;
    });
  nock(ORIGIN)
    .persist()
    .post('/v1/expose')
    .reply(200, function (_u, b) {
      exposes.push({ path: this.req.path, body: b as Record<string, any> });
      return { results: [] };
    });
  return { chooses, exposes };
}

const flagsReply = {
  choices: [],
  flags: {
    'f-bool': { value: true, valueType: 'boolean', variationId: 11, variant: 'on' },
    'f-off': { value: null, valueType: 'boolean' },
  },
};
const u = { userId: 'u1', sessionId: 's1' };

describe('variation reads flags from POST /v1/choose', () => {
  it('asks once per read with names:[key] and exposure:false, then exposes the read', async () => {
    const { chooses, exposes } = serve(flagsReply);
    const c = client();
    expect(await c.variation('f-bool', u, false)).toBe(true);
    expect(chooses).toHaveLength(1);
    expect(chooses[0]?.body).toMatchObject({
      names: ['f-bool'],
      exposure: false,
      device: 'all',
      sessionId: 's1',
      identification: { userId: 'u1' },
    });
    await c.close();
    expect(exposes).toHaveLength(1);
    expect(exposes[0]?.body.exposures).toEqual([{ key: 'f-bool', variationId: 11 }]);
  });

  it('disableExposure reads without exposing', async () => {
    const { exposes } = serve(flagsReply);
    const c = client();
    await c.variation('f-bool', u, false, { disableExposure: true });
    await c.close();
    expect(exposes).toHaveLength(0);
  });

  it('a served-nothing flag returns the default and exposes nothing', async () => {
    const { exposes } = serve(flagsReply);
    const c = client();
    expect(await c.variation('f-off', u, false)).toBe(false);
    await c.close();
    expect(exposes).toHaveLength(0);
  });

  it('an absent key is FLAG_NOT_FOUND', async () => {
    serve(flagsReply);
    const c = client();
    const d = await c.variationDetail('nope', u, 'x');
    expect(d).toMatchObject({ value: 'x', reason: 'error', errorCode: 'FLAG_NOT_FOUND' });
    await c.close();
  });

  it('serves the last-known value when a later read fails (F15)', async () => {
    serve(flagsReply);
    const c = client();
    await c.variation('f-bool', u, false);
    nock.cleanAll();
    nock(ORIGIN).persist().post('/v1/choose').reply(503, '');
    nock(ORIGIN).persist().post('/v1/expose').reply(200, {});
    const d = await c.variationDetail('f-bool', u, false);
    expect(d).toMatchObject({ value: true, reason: 'cached' });
    await c.close();
  });

  it('allFlags exposes a key only when it is read', async () => {
    const { chooses, exposes } = serve(flagsReply);
    const c = client();
    const all = await c.allFlags(u);
    expect(chooses[0]?.body.names).toBeUndefined();
    expect(Object.keys(all)).toEqual(['f-bool', 'f-off']);
    await c.close();
    expect(exposes).toHaveLength(0);

    const c2 = client();
    const all2 = await c2.allFlags(u);
    expect(all2['f-bool']).toBe(true);
    await c2.close();
    expect(exposes[0]?.body.exposures).toEqual([{ key: 'f-bool', variationId: 11 }]);
  });
});

describe('choose exposes when the body is read', () => {
  const reply = {
    choices: [
      { selectorName: 'hero', experienceId: 7, variantId: 3, body: { t: 1 } },
      { selectorName: 'blank', experienceId: 8, variantId: 4, body: '' },
    ],
  };

  it('exposes only the choices whose body was read, once each', async () => {
    const { exposes } = serve(reply);
    const c = client();
    const got = await c.choose({ userId: 'u1' }, { names: ['hero', 'blank'] });
    void got[0]?.body;
    void got[0]?.body;
    await c.close();
    expect(exposes).toHaveLength(1);
    expect(exposes[0]?.body.exposures).toEqual([{ experienceId: 7, variantId: 3 }]);
  });

  it('JSON.stringify counts as a read; an empty body still exposes', async () => {
    const { exposes } = serve(reply);
    const c = client();
    const got = await c.choose({ userId: 'u1' }, { names: ['hero', 'blank'] });
    JSON.stringify(got);
    await c.close();
    expect(exposes[0]?.body.exposures).toHaveLength(2);
  });

  it('disableExposure never exposes', async () => {
    const { exposes } = serve(reply);
    const c = client();
    const got = await c.choose(
      { userId: 'u1' },
      { names: ['hero'], disableExposure: true },
    );
    JSON.stringify(got);
    await c.close();
    expect(exposes).toHaveLength(0);
  });

  it('sends nothing after close', async () => {
    const { exposes } = serve(reply);
    const c = client();
    const got = await c.choose({ userId: 'u1' }, { names: ['hero'] });
    await c.close();
    void got[0]?.body;
    await new Promise((r) => setTimeout(r, 30));
    expect(exposes).toHaveLength(0);
  });
});

describe('a profileId-only context is served, not refused (CONVENTIONS: profileId resolves a PROFILE entity)', () => {
  const p = { profileId: 'p1', sessionId: 's1' };

  it('choose() sends the profileId and returns the choices', async () => {
    const { chooses } = serve({
      choices: [{ name: 'hero', body: { a: 1 } }],
    });
    const c = client();
    const choices = await c.choose(p, { names: ['hero'] });
    expect(choices).toHaveLength(1);
    expect(chooses[0]?.body.identification).toEqual({ profileId: 'p1' });
    await c.close();
  });

  it('a flag read asks the server instead of returning TARGETING_KEY_MISSING', async () => {
    const { chooses } = serve(flagsReply);
    const c = client();
    const detail = await c.variationDetail('f-bool', p, false);
    expect(detail.value).toBe(true);
    expect(chooses).toHaveLength(1);
    expect(chooses[0]?.body.identification).toEqual({ profileId: 'p1' });
    await c.close();
  });

  it('the last-known value of one profile is never served to another', async () => {
    nock(ORIGIN).post('/v1/choose').reply(200, flagsReply);
    const c = client();
    expect(await c.variation('f-bool', { profileId: 'p1' }, false)).toBe(true);
    nock(ORIGIN).post('/v1/choose').reply(503, '');
    const other = await c.variationDetail('f-bool', { profileId: 'p2' }, false);
    expect(other.value).toBe(false);
    expect(other.reason).not.toBe('cached');
    await c.close();
  });
});
