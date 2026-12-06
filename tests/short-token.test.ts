import { describe, expect, it } from 'vitest';
import { Intempt, IntemptApiError } from '../src';
import {
  HOST,
  ORIGIN,
  SHORT_TOKEN,
  TRACK_PATH,
  client,
  nock,
  setupNock,
  testLogger,
} from './helpers';

setupNock();

describe('init takes only the short source token', () => {
  it('accepts a 24-char Crockford base32 token, bare or inside { token }', () => {
    expect(() => Intempt.init(SHORT_TOKEN).close()).not.toThrow();
    expect(() => client().close()).not.toThrow();
  });

  it('trims surrounding whitespace', () => {
    expect(() => Intempt.init(`  ${SHORT_TOKEN}\n`).close()).not.toThrow();
  });

  it.each([
    ['empty', ''],
    ['23 chars', SHORT_TOKEN.slice(1)],
    ['25 chars', `${SHORT_TOKEN}a`],
    ['uppercase', SHORT_TOKEN.toUpperCase()],
    ['excluded letter i', `i${SHORT_TOKEN.slice(1)}`],
    ['excluded letter l', `l${SHORT_TOKEN.slice(1)}`],
    ['excluded letter o', `o${SHORT_TOKEN.slice(1)}`],
    ['excluded letter u', `u${SHORT_TOKEN.slice(1)}`],
    ['a dot', `${SHORT_TOKEN.slice(0, 23)}.`],
    ['a long a.b.c token', 'eyJhbGciOiJFUzI1NiJ9.eyJvcmciOiJhIn0.c2ln'],
    ['an API key', 'pfx0123456789abcdef.sec0123456789abcdef'],
  ])('rejects %s', (_label, token) => {
    expect(() => Intempt.init(token)).toThrow(TypeError);
  });

  it('rejects a missing or non-string token', () => {
    expect(() => Intempt.init({} as never)).toThrow(/token/);
    expect(() => Intempt.init({ token: 42 } as never)).toThrow(TypeError);
    expect(() => Intempt.init(undefined as never)).toThrow(TypeError);
  });

  it.each(['org', 'project', 'apiKey', 'sourceId'])(
    'rejects the removed "%s" option',
    (field) => {
      expect(() => Intempt.init({ token: SHORT_TOKEN, [field]: 'x' } as never)).toThrow(
        new RegExp(field),
      );
    },
  );

  it('does not print the token', () => {
    const c = client();
    expect(JSON.stringify(c.config)).not.toContain(SHORT_TOKEN);
    c.close();
  });
});

describe('track goes to POST /v1/track with Authorization: Source', () => {
  it('posts to <baseUrl>/v1/track with the Source header', async () => {
    let auth: string | undefined;
    const scope = nock(ORIGIN)
      .post('/v1/track')
      .reply(201, function () {
        auth = this.req.headers.authorization as string;
        return '';
      });

    await client().track('purchase', { userId: 'u1' });

    expect(TRACK_PATH).toBe('/v1/track');
    expect(auth).toBe(`Source ${SHORT_TOKEN}`);
    scope.done();
  });

  it('honours the path prefix before /v1', async () => {
    const scope = nock(ORIGIN).post('/gw/v1/track').reply(201, '');
    await client({ path: '/gw' }).track('purchase', { userId: 'u1' });
    scope.done();
  });

  it('never sends the token in the URL', async () => {
    let requestPath = '';
    nock(ORIGIN)
      .post('/v1/track')
      .reply(201, function () {
        requestPath = this.req.path;
        return '';
      });
    await client().track('purchase', { userId: 'u1' });
    expect(requestPath).toBe('/v1/track');
  });

  it('sends the event body as { track: [...] }', async () => {
    let body: unknown;
    nock(ORIGIN)
      .post('/v1/track', (b) => {
        body = b;
        return true;
      })
      .reply(201, '');
    await client().track('purchase', { userId: 'u1' });
    expect(body).toMatchObject({ track: [{ name: 'purchase' }] });
  });

  it('never requests /track or /sources/*/track', async () => {
    const seen: string[] = [];
    nock(ORIGIN)
      .persist()
      .post(/.*/)
      .reply(201, function () {
        seen.push(this.req.path);
        return '';
      });
    const c = client();
    await c.track('a', { userId: 'u1' });
    await c.identify({ userId: 'u1', traits: { plan: 'x' } });
    await c.group({ accountId: 'g1' });
    await c.trackBatch([{ event: 'b', userId: 'u1' }]);
    await c.ecommerce.ordered({ userId: 'u1', products: [{ productId: 'p1' }] });
    expect(seen.length).toBeGreaterThan(0);
    expect(new Set(seen)).toEqual(new Set(['/v1/track']));
  });

  it('reports a 401 for a wrong token as a delivery failure, not a throw', async () => {
    nock(ORIGIN).post('/v1/track').reply(401, { error: 'invalid source token' });
    const failures: { status?: number }[] = [];
    const c = client({ onDeliveryFailure: (f) => failures.push(f) });
    expect(await c.track('a', { userId: 'u1' })).toBe(false);
    expect(failures[0]?.status).toBe(401);
  });

  it('keeps IntemptApiError exported', () => {
    expect(IntemptApiError).toBeTypeOf('function');
    expect(HOST).toBeTruthy();
  });
});

describe('calls with no route yet make no request', () => {
  it('consent resolves false and reports the failure', async () => {
    const failures: unknown[] = [];
    const c = client({ onDeliveryFailure: (f) => failures.push(f) });
    expect(await c.consent.grant({ userId: 'u1' })).toBe(false);
    expect(failures).toHaveLength(1);
  });

  it('choose serves no choices and warns that there is no route', async () => {
    const logger = testLogger();
    const c = client({ logger });
    expect(await c.choose({ userId: 'u1' })).toEqual([]);
    expect(String(logger.calls.warn[0]?.[0])).toMatch(/no route/i);
  });

  it('recommend rejects with a route-unavailable error', async () => {
    const c = client();
    await expect(
      c.recommend({ feedId: 'f', fields: ['a'], userId: 'u1' }),
    ).rejects.toThrow(/no route/i);
  });

  it('flag reads serve the default and send nothing', async () => {
    const c = client();
    expect(await c.variation('f', { userId: 'u1' }, false)).toBe(false);
    c.close();
  });
});
