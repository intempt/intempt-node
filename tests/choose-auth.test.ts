import { describe, expect, it, vi } from 'vitest';
import nock from 'nock';
import { ORIGIN, client, setupNock } from './helpers';
import type { FlagError } from '../src/flag-evaluator';

setupNock();

const reply = (status: number) =>
  nock(ORIGIN).persist().post('/v1/choose').reply(status, { error: 'x' });

describe('choose fires onFlagError on a refused key (C-SDK-CHOOSE-AUTH)', () => {
  it.each([401, 403])(
    '%i reports kind auth with the status and still returns []',
    async (status) => {
      reply(status);
      const seen: FlagError[] = [];
      const c = client({ onFlagError: (e) => seen.push(e) });
      expect(await c.choose({ userId: 'u1' }, { names: ['hero'] })).toEqual([]);
      await c.close();
      expect(seen).toEqual([{ key: null, kind: 'auth', status }]);
    },
  );

  it('does not fire on a 500', async () => {
    reply(500);
    const onFlagError = vi.fn();
    const c = client({ onFlagError });
    expect(await c.choose({ userId: 'u1' }, { names: ['hero'] })).toEqual([]);
    await c.close();
    expect(onFlagError).not.toHaveBeenCalled();
  });

  it('a throwing listener is logged and choose still resolves []', async () => {
    reply(401);
    const error = vi.fn();
    const c = client({
      logger: { trace() {}, debug() {}, info() {}, warn() {}, error },
      onFlagError: () => {
        throw new Error('boom');
      },
    });
    expect(await c.choose({ userId: 'u1' }, { names: ['hero'] })).toEqual([]);
    await c.close();
    expect(error).toHaveBeenCalledWith(
      '[intempt] onFlagError listener threw',
      expect.any(Error),
    );
  });
});
