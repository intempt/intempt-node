import { afterEach, describe, expect, it } from 'vitest';
import { ORIGIN, client, nock, setupNock, testLogger } from './helpers';

setupNock();

const CHOOSE_PATH = '/v1/choose';
const CONSENT_PATH = '/v1/consents/data';

function capture(reply: unknown, status = 200) {
  const sent: Record<string, unknown>[] = [];
  nock(ORIGIN)
    .post(CHOOSE_PATH, (b) => {
      sent.push(b as Record<string, unknown>);
      return true;
    })
    .reply(status, reply as Record<string, unknown>);
  return sent;
}

describe('choose() request', () => {
  afterEach(() => {
    // A failure resolves [] for any cause, so an unmatched mock would pass silently.
    expect(nock.pendingMocks()).toEqual([]);
    nock.cleanAll();
  });

  it('sends names, groups, sessionId, device and exposure:false, with no sourceId', async () => {
    const sent = capture({ choices: [] });
    const c = client();
    await c.choose(
      { userId: 'u-1', sessionId: 's-9' },
      { names: ['hero', 'promo_2'], groups: ['home'] },
    );
    await c.close();

    expect(sent).toEqual([
      {
        identification: { userId: 'u-1' },
        names: ['hero', 'promo_2'],
        groups: ['home'],
        device: 'all',
        sessionId: 's-9',
        exposure: false,
      },
    ]);
  });

  it('sends both ids and lets the server decide when profileId and userId are given', async () => {
    const sent = capture({ choices: [] });
    const c = client();
    await c.choose({ userId: 'u-1', profileId: 'p-1' }, { names: ['hero'] });
    await c.close();
    expect(sent[0]?.identification).toEqual({ userId: 'u-1', profileId: 'p-1' });
  });

  it('accepts a profileId alone as the identity', async () => {
    const sent = capture({ choices: [] });
    const c = client();
    await c.choose({ profileId: 'p-1' }, { names: ['hero'] });
    await c.close();
    expect(sent[0]?.identification).toEqual({ profileId: 'p-1' });
  });

  it('omits names and groups when neither is given, and still sends the request', async () => {
    const sent = capture({ choices: [] });
    const c = client();
    await c.choose({ userId: 'u-1' });
    await c.close();
    expect(sent[0]).not.toHaveProperty('names');
    expect(sent[0]).not.toHaveProperty('groups');
    expect(sent[0]).toHaveProperty('device', 'all');
  });

  it('omits sessionId when absent', async () => {
    const sent = capture({ choices: [] });
    const c = client();
    await c.choose({ userId: 'u-1' }, { names: ['hero'] });
    await c.close();
    expect(sent[0]).not.toHaveProperty('sessionId');
  });
});

describe('choose() reply', () => {
  afterEach(() => {
    // A failure resolves [] for any cause, so an unmatched mock would pass silently.
    expect(nock.pendingMocks()).toEqual([]);
    nock.cleanAll();
  });

  it('parses the production reply of name, group and body only', async () => {
    capture({
      choices: [
        { name: 'hero', group: 'home', body: { title: 'Hi' } },
        { name: 'promo', body: '<b>x</b>' },
      ],
    });
    const c = client();
    const out = await c.choose({ userId: 'u-1' }, { names: ['hero', 'promo'] });
    await c.close();

    expect(out).toEqual([
      { name: 'hero', group: 'home', body: { title: 'Hi' } },
      { name: 'promo', body: '<b>x</b>' },
    ]);
    expect(out[0]).not.toHaveProperty('variantId');
    expect(out[0]).not.toHaveProperty('experienceId');
    expect(out[0]).not.toHaveProperty('reason');
  });

  it('keeps variantId, experienceId, variantKey and reason when the server sends them', async () => {
    capture({
      choices: [
        {
          name: 'hero',
          group: 'home',
          body: 1,
          experienceId: 9220,
          variantId: 4,
          variantKey: 'hero-key-1',
          reason: 'assigned',
        },
      ],
      unserved: [{ name: 'other' }],
    });
    const c = client();
    const out = await c.choose({ userId: 'u-1' }, { names: ['hero'] });
    await c.close();
    expect(out).toEqual([
      {
        name: 'hero',
        group: 'home',
        body: 1,
        experienceId: 9220,
        variantId: 4,
        variantKey: 'hero-key-1',
        reason: 'assigned',
      },
    ]);
  });

  it('forwards the served variantKey into the exposure item', async () => {
    const bodies: Record<string, unknown>[] = [];
    capture({
      choices: [
        {
          name: 'hero',
          body: 1,
          experienceId: 9220,
          variantId: 4,
          variantKey: 'hero-key-1',
        },
      ],
    });
    nock(ORIGIN)
      .persist()
      .post('/v1/expose')
      .reply(200, function (_u, body) {
        bodies.push(body as Record<string, unknown>);
        return { results: [] };
      });
    const c = client();
    const out = await c.choose({ userId: 'u-1' }, { names: ['hero'] });
    void out[0]?.body;
    await c.close();

    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.exposures).toEqual([
      { experienceId: 9220, variantId: 4, variantKey: 'hero-key-1' },
    ]);
    nock.cleanAll();
  });

  it('keeps the exposure shape when the choice has no variantKey', async () => {
    const bodies: Record<string, unknown>[] = [];
    capture({
      choices: [{ name: 'hero', body: 1, experienceId: 9220, variantId: 4 }],
    });
    nock(ORIGIN)
      .persist()
      .post('/v1/expose')
      .reply(200, function (_u, body) {
        bodies.push(body as Record<string, unknown>);
        return { results: [] };
      });
    const c = client();
    const out = await c.choose({ userId: 'u-1' }, { names: ['hero'] });
    void out[0]?.body;
    await c.close();

    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.exposures).toEqual([{ experienceId: 9220, variantId: 4 }]);
    nock.cleanAll();
  });

  it('exposes nothing for a control or id-less choice', async () => {
    const bodies: Record<string, unknown>[] = [];
    capture({ choices: [{ name: 'ctrl', body: 1 }] });
    nock(ORIGIN)
      .persist()
      .post('/v1/expose')
      .reply(200, function (_u, body) {
        bodies.push(body as Record<string, unknown>);
        return { results: [] };
      });
    const c = client();
    const out = await c.choose({ userId: 'u-1' }, { names: ['ctrl'] });
    void out[0]?.body;
    await c.close();

    expect(bodies).toHaveLength(0);
    nock.cleanAll();
  });

  it('ignores unserved', async () => {
    capture({ choices: [], unserved: [{ name: 'x' }] });
    const c = client();
    await expect(c.choose({ userId: 'u-1' }, { names: ['x'] })).resolves.toEqual([]);
    await c.close();
  });
});

describe('choose() failure resolves []', () => {
  afterEach(() => {
    // A failure resolves [] for any cause, so an unmatched mock would pass silently.
    expect(nock.pendingMocks()).toEqual([]);
    nock.cleanAll();
  });

  it.each([500, 503, 429, 408])(
    'status %i resolves [] and warns once',
    async (status) => {
      capture({ error: 'x' }, status);
      const logger = testLogger();
      const c = client({ logger });
      await expect(c.choose({ userId: 'u-1' }, { names: ['hero'] })).resolves.toEqual([]);
      expect(logger.calls.warn).toHaveLength(1);
      expect(logger.calls.error).toHaveLength(0);
      await c.close();
    },
  );

  it('a timeout resolves [] and warns at flagTimeout, even when timeout is longer', async () => {
    nock(ORIGIN).post(CHOOSE_PATH).delay(300).reply(200, { choices: [] });
    const logger = testLogger();
    const c = client({ logger, timeout: 10_000, flagTimeout: 50 });
    await expect(c.choose({ userId: 'u-1' }, { names: ['hero'] })).resolves.toEqual([]);
    expect(logger.calls.warn).toHaveLength(1);
    await c.close();
  });

  it('is not cut short by a shorter timeout when flagTimeout allows the reply', async () => {
    nock(ORIGIN)
      .post(CHOOSE_PATH)
      .delay(300)
      .reply(200, { choices: [{ name: 'hero', variant: 'a', payload: {} }] });
    const logger = testLogger();
    const c = client({ logger, timeout: 50, flagTimeout: 5_000 });
    await expect(c.choose({ userId: 'u-1' }, { names: ['hero'] })).resolves.toHaveLength(
      1,
    );
    expect(logger.calls.warn).toHaveLength(0);
    await c.close();
  });

  it('gives up after the default 2 s flagTimeout, not the 10 s timeout', async () => {
    nock(ORIGIN).post(CHOOSE_PATH).delay(2_600).reply(200, { choices: [] });
    const logger = testLogger();
    const c = client({ logger });
    const started = Date.now();
    await expect(c.choose({ userId: 'u-1' }, { names: ['hero'] })).resolves.toEqual([]);
    expect(Date.now() - started).toBeLessThan(2_500);
    expect(logger.calls.warn).toHaveLength(1);
    await c.close();
  });

  it('a network error resolves [] and warns', async () => {
    nock(ORIGIN).post(CHOOSE_PATH).replyWithError('boom');
    const logger = testLogger();
    const c = client({ logger });
    await expect(c.choose({ userId: 'u-1' }, { names: ['hero'] })).resolves.toEqual([]);
    expect(logger.calls.warn).toHaveLength(1);
    await c.close();
  });

  it('non-JSON resolves [] and warns', async () => {
    nock(ORIGIN).post(CHOOSE_PATH).reply(200, '<html>nope</html>');
    const logger = testLogger();
    const c = client({ logger });
    await expect(c.choose({ userId: 'u-1' }, { names: ['hero'] })).resolves.toEqual([]);
    expect(logger.calls.warn).toHaveLength(1);
    await c.close();
  });

  it.each([{}, { choices: 'x' }, { choices: null }, [], null])(
    'reply %j without a choices array resolves [] and warns',
    async (reply) => {
      nock(ORIGIN).post(CHOOSE_PATH).reply(200, JSON.stringify(reply));
      const logger = testLogger();
      const c = client({ logger });
      await expect(c.choose({ userId: 'u-1' }, { names: ['hero'] })).resolves.toEqual([]);
      expect(logger.calls.warn).toHaveLength(1);
      await c.close();
    },
  );

  // The onFlagError side of 401/403 is in choose-auth.test.ts; this asserts the log level only.
  it.each([401, 403])('status %i resolves [] and logs at error', async (status) => {
    capture({ error: 'denied' }, status);
    const logger = testLogger();
    const c = client({ logger });
    await expect(c.choose({ userId: 'u-1' }, { names: ['hero'] })).resolves.toEqual([]);
    expect(logger.calls.error).toHaveLength(1);
    expect(logger.calls.warn).toHaveLength(0);
    await c.close();
  });

  it('status 400 resolves [] and is logged', async () => {
    capture({ error: 'bad' }, 400);
    const logger = testLogger();
    const c = client({ logger });
    await expect(c.choose({ userId: 'u-1' }, { names: ['hero'] })).resolves.toEqual([]);
    expect(logger.calls.warn.length + logger.calls.error.length).toBe(1);
    await c.close();
  });
});

describe('choose() validation rejects with TypeError', () => {
  afterEach(() => {
    // A failure resolves [] for any cause, so an unmatched mock would pass silently.
    expect(nock.pendingMocks()).toEqual([]);
    nock.cleanAll();
  });

  it.each([
    [{}, 'empty context'],
    [{ userId: '   ' }, 'blank userId'],
    [{ profileId: '  ' }, 'blank profileId'],
    [{ sessionId: 's' }, 'sessionId alone'],
    [undefined, 'no context'],
  ])('no usable identity (%j: %s)', async (context, _label) => {
    const c = client();
    await expect(c.choose(context as never, { names: ['hero'] })).rejects.toBeInstanceOf(
      TypeError,
    );
    expect(nock.pendingMocks()).toEqual([]);
    await c.close();
  });

  it.each(['bad name', 'a.b', '', 'x/y', 'é'])('name %j is rejected', async (name) => {
    const c = client();
    await expect(c.choose({ userId: 'u-1' }, { names: [name] })).rejects.toBeInstanceOf(
      TypeError,
    );
    expect(nock.pendingMocks()).toEqual([]);
    await c.close();
  });

  it.each(['bad group', 'a,b', 'é', 'x/y'])(
    'group %j is sent as given: no evidence the API restricts group names',
    async (group) => {
      const sent = capture({ choices: [] });
      const c = client();
      await expect(c.choose({ userId: 'u-1' }, { groups: [group] })).resolves.toEqual([]);
      expect(sent[0]).toMatchObject({ groups: [group] });
      await c.close();
    },
  );

  it('rejects a non-string group entry', async () => {
    const c = client();
    await expect(
      c.choose({ userId: 'u-1' }, { groups: [1 as never] }),
    ).rejects.toBeInstanceOf(TypeError);
    await c.close();
  });

  it('accepts letters, digits, underscore and hyphen', async () => {
    capture({ choices: [] });
    const c = client();
    await expect(
      c.choose({ userId: 'u-1' }, { names: ['Aa09_-'], groups: ['G_1-x'] }),
    ).resolves.toEqual([]);
    await c.close();
  });

  it('allows names and groups together', async () => {
    const sent = capture({ choices: [] });
    const c = client();
    await c.choose({ userId: 'u-1' }, { names: ['a'], groups: ['b'] });
    expect(sent).toHaveLength(1);
    await c.close();
  });

  it('rejects on a closed client', async () => {
    const c = client();
    await c.close();
    await expect(c.choose({ userId: 'u-1' }, { names: ['hero'] })).rejects.toThrow();
  });
});

describe('choose() messages', () => {
  afterEach(() => {
    // A failure resolves [] for any cause, so an unmatched mock would pass silently.
    expect(nock.pendingMocks()).toEqual([]);
    nock.cleanAll();
  });

  it('names the identity requirement, for an empty and for an absent context', async () => {
    const c = client();
    const want = /^choose: context needs a userId or a profileId$/;
    await expect(c.choose({}, { names: ['a'] })).rejects.toThrow(want);
    await expect(c.choose(undefined as never, { names: ['a'] })).rejects.toThrow(want);
    await c.close();
  });

  it('names the field and the offending value for a bad entry', async () => {
    const c = client();
    await expect(c.choose({ userId: 'u' }, { names: ['bad name'] })).rejects.toThrow(
      /^choose: names entries must match .*"bad name"/,
    );
    await expect(c.choose({ userId: 'u' }, { groups: [7 as never] })).rejects.toThrow(
      /^choose: groups entries must be strings, got 7/,
    );
    await c.close();
  });

  it('rejects a non-string entry and a non-array list', async () => {
    const c = client();
    await expect(c.choose({ userId: 'u' }, { names: [5] as never })).rejects.toThrow(
      /^choose: names entries must match/,
    );
    await expect(c.choose({ userId: 'u' }, { names: 'hero' as never })).rejects.toThrow(
      /^choose: names must be an array of strings$/,
    );
    await expect(c.choose({ userId: 'u' }, { groups: {} as never })).rejects.toThrow(
      /^choose: groups must be an array of strings$/,
    );
    await c.close();
  });

  it('logs the cause of a failed request', async () => {
    nock(ORIGIN).post(CHOOSE_PATH).reply(500, { error: 'x' });
    const logger = testLogger();
    const c = client({ logger });
    await c.choose({ userId: 'u' }, { names: ['a'] });
    expect(String(logger.calls.warn[0]?.[0])).toMatch(
      /^\[intempt\] choose: request failed, returning no choices \(Intempt API responded 500\)$/,
    );
    await c.close();
  });

  it('logs a reply without choices', async () => {
    nock(ORIGIN).post(CHOOSE_PATH).reply(200, {});
    const logger = testLogger();
    const c = client({ logger });
    await c.choose({ userId: 'u' }, { names: ['a'] });
    expect(logger.calls.warn[0]).toEqual([
      '[intempt] choose: reply has no choices array, returning no choices',
    ]);
    await c.close();
  });

  it('skips a choice without a string name', async () => {
    capture({ choices: [{ body: 1 }, null, { name: 7 }, { name: 'ok', body: 2 }] });
    const c = client();
    await expect(c.choose({ userId: 'u' }, { names: ['ok'] })).resolves.toEqual([
      { name: 'ok', body: 2 },
    ]);
    await c.close();
  });
});

describe('optOut does not gate reads (choose and flags)', () => {
  afterEach(() => {
    // A failure resolves [] for any cause, so an unmatched mock would pass silently.
    expect(nock.pendingMocks()).toEqual([]);
    nock.cleanAll();
  });

  it('still sends a choose read while opted out', async () => {
    const scope = nock(ORIGIN)
      .post(CHOOSE_PATH)
      .reply(200, { choices: [{ name: 'hero', group: 'home', body: 1 }] });
    const c = client();
    c.optOut();

    await expect(c.choose({ userId: 'u1' }, { names: ['hero'] })).resolves.toEqual([
      { name: 'hero', group: 'home', body: 1 },
    ]);
    expect(scope.isDone()).toBe(true);
    await c.close();
  });

  it('still sends a flag read while opted out', async () => {
    const scope = nock(ORIGIN)
      .post(CHOOSE_PATH)
      .reply(200, {
        choices: [],
        flags: {
          'f-bool': { value: true, valueType: 'boolean', variationId: 11, variant: 'on' },
        },
      });
    const c = client();
    c.optOut();

    await expect(
      c.variation('f-bool', { userId: 'u1' }, false, { disableExposure: true }),
    ).resolves.toBe(true);
    expect(scope.isDone()).toBe(true);
    await c.close();
  });
});

describe('consent is not gated by optOut (ruling D-5, INT-7437)', () => {
  afterEach(() => {
    // A failure resolves [] for any cause, so an unmatched mock would pass silently.
    expect(nock.pendingMocks()).toEqual([]);
    nock.cleanAll();
  });

  it('still sends consent grant and revoke while opted out', async () => {
    // Consent is the person's own instruction, not tracking: a withdrawal must reach the server
    // precisely when they have opted out.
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
    await c.close();
  });
});
