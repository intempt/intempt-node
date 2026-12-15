import { describe, expect, it } from 'vitest';
import { Intempt } from '../src';
import {
  HOST,
  SHORT_TOKEN,
  ORIGIN,
  TRACK_PATH,
  client,
  nock,
  setupNock,
  testLogger,
} from './helpers';

setupNock();

const base = { token: SHORT_TOKEN };

describe('config: required fields', () => {
  it('rejects a missing token', () => {
    expect(() => Intempt.init({} as never)).toThrow(/"token" .*is required/);
  });

  it.each(['', '   '])('rejects a blank token (%j)', (token) => {
    expect(() => Intempt.init({ token })).toThrow(/24-character source token/);
  });

  it('rejects a non-object config', () => {
    expect(() => Intempt.init(undefined as never)).toThrow(/requires the source token/);
  });
});

describe('config: defaults', () => {
  it('targets production over https with batching off', () => {
    const c = Intempt.init(base);
    expect(c.config).toMatchObject({
      host: 'api.intempt.com',
      protocol: 'https',
      path: '',
      timeout: 10_000,
      keepAlive: true,
      debug: false,
      batch: false,
      maxRequestEvents: 50,
    });
  });

  it('never selects a staging host from NODE_ENV', () => {
    // 1.x switched to api.staging.intempt.com whenever NODE_ENV === 'test',
    // so any consumer running their own test suite shipped data to staging.
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = 'test';
    try {
      expect(Intempt.init(base).config.host).toBe('api.intempt.com');
    } finally {
      process.env.NODE_ENV = previous;
    }
  });

  it('validates a custom logger and forwards to it', () => {
    // config.logger is a guard around the caller's logger, not the same object:
    // a logger that throws must not be able to fail a request. So assert
    // forwarding rather than identity.
    const seen: unknown[][] = [];
    const custom = {
      trace: () => {},
      debug: () => {},
      info: () => {},
      warn: (...a: unknown[]) => seen.push(a),
      error: () => {},
    };
    Intempt.init({ ...base, logger: custom }).config.logger.warn('hello');
    expect(seen).toEqual([['hello']]);

    expect(() => Intempt.init({ ...base, logger: {} as never })).toThrow(
      /missing "trace"/,
    );
    expect(() => Intempt.init({ ...base, logger: 'nope' as never })).toThrow(
      /must be a valid Logger/,
    );
  });

  it('swallows a logger that throws instead of failing the call', () => {
    const exploding = {
      trace: () => {},
      debug: () => {},
      info: () => {},
      warn: () => {
        throw new Error('logger exploded');
      },
      error: () => {},
    };
    const c = Intempt.init({ ...base, logger: exploding });
    expect(() => c.config.logger.warn('boom')).not.toThrow();
  });
});

describe('config: validation', () => {
  it('rejects an unsupported protocol', () => {
    expect(() => Intempt.init({ ...base, protocol: 'ftp' as never })).toThrow(
      /unsupported protocol/,
    );
  });

  it.each([0, -1, Number.NaN])('rejects a timeout of %j', (timeout) => {
    expect(() => Intempt.init({ ...base, timeout })).toThrow(
      /timeout must be a positive/,
    );
  });

  it('rejects a non-integer maxRequestEvents', () => {
    expect(() => Intempt.init({ ...base, maxRequestEvents: 0 })).toThrow(
      /maxRequestEvents/,
    );
    expect(() => Intempt.init({ ...base, maxRequestEvents: 1.5 })).toThrow(
      /maxRequestEvents/,
    );
  });

  it('splits host:port and rejects a bad port', () => {
    expect(Intempt.init({ ...base, host: 'localhost:9000' }).config).toMatchObject({
      host: 'localhost',
      port: 9000,
    });
    expect(() => Intempt.init({ ...base, host: 'localhost:abc' })).toThrow(
      /invalid port/,
    );
    expect(() => Intempt.init({ ...base, host: '' })).toThrow(/host must not be empty/);
  });

  it('validates batch options', () => {
    expect(() => Intempt.init({ ...base, batch: { size: 0 } })).toThrow(/batch.size/);
    expect(() => Intempt.init({ ...base, batch: { flushMs: 0 } })).toThrow(
      /batch.flushMs/,
    );
    expect(() => Intempt.init({ ...base, batch: { size: 10, maxQueue: 5 } })).toThrow(
      /maxQueue must be at least/,
    );
  });

  it('fills batch defaults when given an empty object', () => {
    expect(Intempt.init({ ...base, batch: {} }).config.batch).toEqual({
      size: 50,
      flushMs: 5_000,
      maxQueue: 10_000,
      flushOnExit: true,
    });
  });
});

describe('config: setConfig', () => {
  it('applies a patch to a live client', async () => {
    const c = client();
    const logger = testLogger();

    // Generous timeout on purpose: this test proves the patch is applied and
    // that debug logging routes to the new logger, not that 250ms is enough
    // wall-clock for a mocked request under a loaded suite.
    c.setConfig({ timeout: 30_000, debug: true, logger });

    expect(c.config.timeout).toBe(30_000);
    expect(c.config.debug).toBe(true);

    nock(ORIGIN).post(TRACK_PATH).reply(200, '');
    await c.track('purchase', { userId: 'u1' });
    expect(logger.calls.debug.length).toBeGreaterThan(0);
  });

  it('routes to a new host after a patch', async () => {
    const c = client();
    const scope = nock('https://other.test.local').post(TRACK_PATH).reply(200, '');

    c.setConfig({ host: 'other.test.local' });
    await c.track('purchase', { userId: 'u1' });

    scope.done();
  });

  it('clears a port when the new host has none', () => {
    const c = client({ host: `${HOST}:8443` });
    expect(c.config.port).toBe(8443);
    c.setConfig({ host: HOST });
    expect(c.config.port).toBeUndefined();
  });

  it('still validates on patch', () => {
    const c = client();
    expect(() => c.setConfig({ timeout: -1 })).toThrow(/timeout/);
    expect(() => c.setConfig({ protocol: 'ftp' as never })).toThrow(
      /unsupported protocol/,
    );
    expect(() => c.setConfig({ logger: {} as never })).toThrow(/missing/);
  });

  it('rejects removed options on patch instead of silently dropping them', () => {
    const c = client();
    for (const option of ['org', 'project', 'apiKey', 'sourceId'] as const) {
      const patch = { [option]: 'x' } as never;
      expect(() => c.setConfig(patch)).toThrow(TypeError);
      expect(() => c.setConfig(patch)).toThrow(
        new TypeError(
          `setConfig: "${option}" is no longer supported; pass only the source token`,
        ),
      );
    }
  });

  it('keeps the init removed-option message', () => {
    for (const option of ['org', 'project', 'apiKey', 'sourceId'] as const) {
      const config = { token: SHORT_TOKEN, [option]: 'x' } as never;
      expect(() => Intempt.init(config)).toThrow(
        new TypeError(
          `Intempt.init: "${option}" is no longer supported; pass only the source token`,
        ),
      );
    }
  });

  it('still applies a valid patch after the removed-option guard', () => {
    const c = client();
    c.setConfig({ timeout: 5_000, debug: true });
    expect(c.config.timeout).toBe(5_000);
    expect(c.config.debug).toBe(true);
  });
});

describe('config: path prefix', () => {
  it('prepends a configured path before /v1', async () => {
    const scope = nock(ORIGIN).post(`/gw${TRACK_PATH}`).reply(200, '');
    await client({ path: '/gw' }).track('purchase', { userId: 'u1' });
    scope.done();
  });
});
