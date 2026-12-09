import { afterEach, describe, expect, it } from 'vitest';
import { ORIGIN, SHORT_TOKEN, client, nock, setupNock, testLogger } from './helpers';
import type { FlagError } from '../src';

setupNock();

/**
 * INT-7454 (CONTRACT-R2 §S3): a flag read that fails still returns the caller's default, and the
 * failure is reported through `onFlagError` and `variationDetail` instead of one warn line.
 *
 * 6.1.0: reads are `POST /v1/choose` with `Authorization: Source <token>`. Every case asserts its
 * interceptor was consumed, so a request that never reached the route cannot pass by default.
 * Timeouts, 400/404 and 500/503 `GENERAL` codes, and caller mistakes are in flag-failsafe.test.ts.
 */
const CHOOSE_PATH = '/v1/choose';
const ctx = { userId: 'u-1', sessionId: 's-1' };

function served(flags: Record<string, unknown>) {
  return { choices: [], flags };
}

function hooked() {
  const errors: FlagError[] = [];
  const logger = testLogger();
  const c = client({ logger, onFlagError: (e) => errors.push(e) });
  return { c, errors, logger };
}

describe('onFlagError classifies the failure and the default is still returned', () => {
  afterEach(() => nock.cleanAll());

  it.each([
    [400, 'bad_request'],
    [401, 'auth'],
    [403, 'auth'],
    [408, 'timeout'],
    [429, 'server'],
    [499, 'bad_request'],
    [500, 'server'],
    [503, 'server'],
  ] as const)('status %i is kind %s', async (status, kind) => {
    const route = nock(ORIGIN).post(CHOOSE_PATH).reply(status, {});
    const { c, errors } = hooked();

    await expect(c.variation('k', ctx, 'safe')).resolves.toBe('safe');
    expect(route.isDone()).toBe(true);
    expect(errors).toEqual([{ key: 'k', kind, status }]);
    await c.close();
  });

  it('a request that never reached the service is kind network', async () => {
    const route = nock(ORIGIN)
      .post(CHOOSE_PATH)
      .replyWithError(
        Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
      );
    const { c, errors } = hooked();

    await expect(c.variation('k', ctx, 'safe')).resolves.toBe('safe');
    expect(route.isDone()).toBe(true);
    expect(errors).toEqual([{ key: 'k', kind: 'network' }]);
    await c.close();
  });

  it.each([
    ['a non-JSON body', '<html>gateway</html>'],
    ['an empty body', ''],
    ['a JSON array', '[]'],
    ['a JSON null', 'null'],
  ])('a 200 with %s is kind parse', async (_label, raw) => {
    const route = nock(ORIGIN).post(CHOOSE_PATH).reply(200, raw);
    const { c, errors } = hooked();

    await expect(c.variation('k', ctx, 'safe')).resolves.toBe('safe');
    expect(route.isDone()).toBe(true);
    expect(errors).toEqual([{ key: 'k', kind: 'parse' }]);
    await c.close();
  });

  it('a 200 whose flag has no value, or a null value, is not an error', async () => {
    const first = nock(ORIGIN)
      .post(CHOOSE_PATH)
      .reply(200, served({ k: { valueType: 'string' } }));
    const second = nock(ORIGIN)
      .post(CHOOSE_PATH)
      .reply(200, served({ k: { value: null, valueType: 'string' } }));
    const { c, errors } = hooked();

    await expect(c.variation('k', ctx, 'safe')).resolves.toBe('safe');
    await expect(c.variation('k', ctx, 'safe')).resolves.toBe('safe');
    expect(first.isDone()).toBe(true);
    expect(second.isDone()).toBe(true);
    expect(errors).toEqual([]);
    await c.close();
  });

  it('allFlags reports with a null key and returns an empty map', async () => {
    const route = nock(ORIGIN).post(CHOOSE_PATH).reply(500, {});
    const { c, errors } = hooked();

    await expect(c.allFlags(ctx)).resolves.toEqual({});
    expect(route.isDone()).toBe(true);
    expect(errors).toEqual([{ key: null, kind: 'server', status: 500 }]);
    await c.close();
  });

  it('allFlags with a flags field that is not an object is kind parse', async () => {
    const route = nock(ORIGIN).post(CHOOSE_PATH).reply(200, '{"flags":"x"}');
    const { c, errors } = hooked();

    await expect(c.allFlags(ctx)).resolves.toEqual({});
    expect(route.isDone()).toBe(true);
    expect(errors).toEqual([{ key: null, kind: 'parse' }]);
    await c.close();
  });

  it('a hook that throws is logged and the default is still returned', async () => {
    const route = nock(ORIGIN).post(CHOOSE_PATH).reply(500, {});
    const logger = testLogger();
    const c = client({
      logger,
      onFlagError: () => {
        throw new Error('boom');
      },
    });

    await expect(c.variation('k', ctx, 'safe')).resolves.toBe('safe');
    expect(route.isDone()).toBe(true);
    expect(logger.calls.error.map((a) => String(a[0]))).toEqual([
      '[intempt] onFlagError listener threw',
    ]);
    await c.close();
  });

  it('a caller mistake returns the default and never reaches the hook', async () => {
    const { c, errors } = hooked();

    await expect(c.variation('has.dot', ctx, 'd')).resolves.toBe('d');
    await expect(c.variation('k', {}, 'd')).resolves.toBe('d');
    expect(errors).toEqual([]);
    await c.close();
  });

  it('a non-function hook is refused at init and at setConfig', () => {
    expect(() => client({ onFlagError: 'x' as never })).toThrow(
      'onFlagError must be a function',
    );
    const c = client();
    expect(() => c.setConfig({ onFlagError: 1 as never })).toThrow(
      'onFlagError must be a function',
    );
  });

  it('a setConfig that does not name the hook keeps it', async () => {
    const route = nock(ORIGIN).post(CHOOSE_PATH).reply(500, {});
    const errors: FlagError[] = [];
    const c = client({ onFlagError: (e) => errors.push(e) });
    c.setConfig({ debug: false });

    await c.variation('k', ctx, 'safe');
    expect(route.isDone()).toBe(true);
    expect(errors).toHaveLength(1);
    await c.close();
  });

  it('setConfig replaces the hook, because flags read the config at call time', async () => {
    const route = nock(ORIGIN).post(CHOOSE_PATH).reply(500, {});
    const first: FlagError[] = [];
    const second: FlagError[] = [];
    const c = client({ onFlagError: (e) => first.push(e) });
    c.setConfig({ onFlagError: (e) => second.push(e) });

    await c.variation('k', ctx, 'safe');
    expect(route.isDone()).toBe(true);
    expect(first).toEqual([]);
    expect(second).toEqual([{ key: 'k', kind: 'server', status: 500 }]);
    await c.close();
  });
});

describe('logging', () => {
  afterEach(() => nock.cleanAll());

  it('the first 401/403 is an error naming the source, later ones are debug', async () => {
    const route = nock(ORIGIN).post(CHOOSE_PATH).times(3).reply(401, {});
    const { c, logger } = hooked();

    await c.variation('a', ctx, 0);
    await c.variation('b', ctx, 0);
    await c.allFlags(ctx);

    expect(route.isDone()).toBe(true);
    expect(logger.calls.error).toHaveLength(1);
    const first = String(logger.calls.error[0]?.[0]);
    expect(first).toContain('401');
    expect(first).toContain('source');
    expect(first).not.toContain(SHORT_TOKEN);
    expect(
      logger.calls.debug.filter((a) => String(a[0]).includes('refused')),
    ).toHaveLength(2);
    expect(logger.calls.warn).toEqual([]);
    await c.close();
  });

  it('the latch is per client instance', async () => {
    const route = nock(ORIGIN).post(CHOOSE_PATH).times(2).reply(403, {});
    const a = hooked();
    const b = hooked();

    await a.c.variation('k', ctx, 0);
    await b.c.variation('k', ctx, 0);

    expect(route.isDone()).toBe(true);
    expect(a.logger.calls.error).toHaveLength(1);
    expect(b.logger.calls.error).toHaveLength(1);
    await a.c.close();
    await b.c.close();
  });

  it('never logs the source token', async () => {
    const route = nock(ORIGIN).post(CHOOSE_PATH).reply(401, {});
    const { c, logger } = hooked();

    await c.variation('k', ctx, 0);

    expect(route.isDone()).toBe(true);
    const everything = JSON.stringify(Object.values(logger.calls).flat(2).map(String));
    expect(everything).not.toContain(SHORT_TOKEN);
    await c.close();
  });

  it('any other failure warns with its kind', async () => {
    const route = nock(ORIGIN).post(CHOOSE_PATH).reply(500, {});
    const { c, logger } = hooked();

    await c.variation('k', ctx, 0);

    expect(route.isDone()).toBe(true);
    expect(String(logger.calls.warn[0]?.[0])).toBe(
      '[intempt] flag evaluation failed (server), using defaults',
    );
    expect(logger.calls.error).toEqual([]);
    await c.close();
  });
});

describe('variationDetail', () => {
  afterEach(() => nock.cleanAll());

  it("returns the default with reason 'error' and the error on a failure", async () => {
    const route = nock(ORIGIN).post(CHOOSE_PATH).reply(503, {});
    const c = client();

    await expect(c.variationDetail('k', ctx, 'safe')).resolves.toEqual({
      value: 'safe',
      reason: 'error',
      errorCode: 'GENERAL',
      error: { key: 'k', kind: 'server', status: 503 },
    });
    expect(route.isDone()).toBe(true);
    await c.close();
  });

  it("a served value without a reason (an older server) reads 'off' with no error (F6 #4)", async () => {
    const route = nock(ORIGIN)
      .post(CHOOSE_PATH)
      .reply(200, served({ k: { value: 'on' } }));
    const c = client();

    const detail = await c.variationDetail('k', ctx, 'safe');
    expect(route.isDone()).toBe(true);
    expect(detail).toEqual({ value: 'on', reason: 'off' });
    expect('error' in detail).toBe(false);
    await c.close();
  });

  it("a 200 with a null value reads 'off', not 'error'", async () => {
    const route = nock(ORIGIN)
      .post(CHOOSE_PATH)
      .reply(200, served({ k: { value: null, valueType: 'string' } }));
    const c = client();

    await expect(c.variationDetail('k', ctx, 'safe')).resolves.toEqual({
      value: 'safe',
      reason: 'off',
      valueType: 'string',
    });
    expect(route.isDone()).toBe(true);
    await c.close();
  });
});

describe('a failed read does not fall back to the cached value for 400/401/403', () => {
  afterEach(() => nock.cleanAll());

  const live = { value: 'live', valueType: 'string', reason: 'on' };
  const readOpts = { disableExposure: true } as const;

  it('control: a 503 after the same good read serves the cached value', async () => {
    const good = nock(ORIGIN)
      .post(CHOOSE_PATH)
      .reply(200, served({ k: live }));
    const bad = nock(ORIGIN).post(CHOOSE_PATH).reply(503, {});
    const c = client();

    await c.variationDetail('k', ctx, 'safe', readOpts);
    await expect(c.variationDetail('k', ctx, 'safe', readOpts)).resolves.toMatchObject({
      value: 'live',
      reason: 'cached',
    });
    expect(good.isDone()).toBe(true);
    expect(bad.isDone()).toBe(true);
    await c.close();
  });

  it.each([
    [400, 'bad_request'],
    [401, 'auth'],
    [403, 'auth'],
  ] as const)(
    '%i after a good read returns the default, kind %s',
    async (status, kind) => {
      const good = nock(ORIGIN)
        .post(CHOOSE_PATH)
        .reply(200, served({ k: live }));
      const bad = nock(ORIGIN).post(CHOOSE_PATH).reply(status, {});
      const { c, errors } = hooked();

      await c.variationDetail('k', ctx, 'safe', readOpts);
      await expect(c.variationDetail('k', ctx, 'safe', readOpts)).resolves.toEqual({
        value: 'safe',
        reason: 'error',
        errorCode: 'GENERAL',
        error: { key: 'k', kind, status },
      });
      expect(good.isDone()).toBe(true);
      expect(bad.isDone()).toBe(true);
      expect(errors).toEqual([{ key: 'k', kind, status }]);
      await c.close();
    },
  );
});
