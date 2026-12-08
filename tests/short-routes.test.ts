import { describe, expect, it } from 'vitest';
import nock from 'nock';
import { HOST, ORIGIN, SHORT_TOKEN, client, setupNock } from './helpers';

setupNock();

interface Seen {
  path: string;
  auth: string | undefined;
  body: Record<string, unknown>;
}

function mock(path: string, status: number, reply: unknown): { seen: Seen[] } {
  const seen: Seen[] = [];
  nock(ORIGIN)
    .post(path)
    .reply(status, function (_uri, requestBody) {
      seen.push({
        path: this.req.path,
        auth: this.req.headers.authorization as string,
        body: requestBody as Record<string, unknown>,
      });
      return reply as nock.Body;
    });
  return { seen };
}

describe('recommend goes to POST /v1/feeds/{feedId}/data', () => {
  it('uses the short path, the Source header and no identification.sourceId', async () => {
    const { seen } = mock('/v1/feeds/feed-1/data', 200, { items: [] });
    const c = client();
    await c.recommend({ feedId: 'feed-1', userId: 'u1', fields: ['title'], limit: 3 });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.auth).toBe(`Source ${SHORT_TOKEN}`);
    expect(seen[0]?.body).toEqual({
      id: 'u1',
      type: 'user',
      fields: ['title'],
      limit: 3,
    });
    expect(JSON.stringify(seen[0]?.body)).not.toContain('sourceId');
    c.close();
  });

  it('encodes a feedId that tries to leave the path', async () => {
    const { seen } = mock('/v1/feeds/..%2Fcatalog%2Fx/data', 200, {});
    const c = client();
    await c.recommend({ feedId: '../catalog/x', userId: 'u1', fields: ['a'] });
    expect(seen[0]?.path).toBe('/v1/feeds/..%2Fcatalog%2Fx/data');
    c.close();
  });

  it('honours the path prefix', async () => {
    const { seen } = mock('/gw/v1/feeds/f/data', 200, {});
    const c = client({ path: '/gw' });
    await c.recommend({ feedId: 'f', userId: 'u1', fields: ['a'] });
    expect(seen).toHaveLength(1);
    c.close();
  });
});

describe('consent goes to POST /v1/consents/data', () => {
  it('sends epoch seconds and the Source header', async () => {
    const { seen } = mock('/v1/consents/data', 200, '');
    const c = client();
    const at = Date.UTC(2026, 11, 1);
    const ok = await c.consent.grant({ userId: 'u1', timestamp: at });
    expect(ok).toBe(true);
    expect(seen[0]?.auth).toBe(`Source ${SHORT_TOKEN}`);
    expect(seen[0]?.body).toMatchObject({
      action: 'accept',
      userId: 'u1',
      timestamp: at / 1000,
    });
    expect(JSON.stringify(seen[0]?.body)).not.toContain('sourceId');
    c.close();
  });

  it('revoke sends action reject', async () => {
    const { seen } = mock('/v1/consents/data', 200, '');
    const c = client();
    expect(await c.consent.revoke({ userId: 'u1' })).toBe(true);
    expect(seen[0]?.body).toMatchObject({ action: 'reject' });
    c.close();
  });
});

describe('choose goes to POST /v1/choose', () => {
  const reply = {
    choices: [
      { selectorName: 'hero', experienceId: 7, variantId: 3, body: { title: 'hi' } },
      { selectorName: 'empty', experienceId: 8, variantId: 4, body: '' },
      { selectorName: 'obj', experienceId: 9, variantId: 5, body: {} },
      { selectorName: 'nul', experienceId: 10, variantId: 6, body: null },
    ],
  };

  it('always sends exposure:false, with or without disableExposure', async () => {
    const a = mock('/v1/choose', 200, reply);
    const c = client();
    await c.choose({ userId: 'u1' }, { names: ['hero'] });
    expect(a.seen[0]?.auth).toBe(`Source ${SHORT_TOKEN}`);
    expect(a.seen[0]?.body.exposure).toBe(false);
    expect(JSON.stringify(a.seen[0]?.body)).not.toContain('sourceId');
    const b = mock('/v1/choose', 200, reply);
    await c.choose({ userId: 'u1' }, { names: ['hero'], disableExposure: true });
    expect(b.seen[0]?.body.exposure).toBe(false);
    c.close();
  });

  it('keeps every body, empty ones included, and the ids', async () => {
    mock('/v1/choose', 200, reply);
    const c = client();
    const choices = await c.choose(
      { userId: 'u1' },
      { names: ['hero'], disableExposure: true },
    );
    expect(choices.map((x) => x.name)).toEqual(['hero', 'empty', 'obj', 'nul']);
    expect(choices.map((x) => x.body)).toEqual([{ title: 'hi' }, '', {}, null]);
    expect(choices[0]).toMatchObject({ experienceId: 7, variantId: 3 });
    c.close();
  });
});

describe('no old route is ever requested', () => {
  it('flags, recommend, choose and consent stay off /flags, /optimization and /v1/{org}/projects', async () => {
    const paths: string[] = [];
    nock(ORIGIN)
      .persist()
      .post(/.*/)
      .reply(200, function () {
        paths.push(this.req.path);
        return { choices: [], flags: {} };
      });
    const c = client();
    await c.recommend({ feedId: 'f', userId: 'u1', fields: ['a'] });
    await c.consent.grant({ userId: 'u1' });
    await c.choose({ userId: 'u1' }, { names: ['x'] });
    await c.variation('flag-a', { userId: 'u1' }, false);
    await c.allFlags({ userId: 'u1' });
    c.close();
    expect(paths.length).toBeGreaterThan(0);
    for (const p of paths) {
      expect(p).not.toMatch(/\/flags\/|\/optimization\/|\/projects\//);
    }
    expect(HOST).toBeTruthy();
  });
});
