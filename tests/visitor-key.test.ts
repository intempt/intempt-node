import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import nock from 'nock';
import { ORIGIN, client, setupNock } from './helpers';

setupNock();

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const H = 'x-intempt-session';

function serve() {
  const seen: { path: string; session: unknown }[] = [];
  const rec = (reply: unknown) =>
    function (this: nock.ReplyFnContext) {
      seen.push({ path: this.req.path, session: this.req.headers[H] });
      return reply as nock.Body;
    };
  nock(ORIGIN)
    .persist()
    .post('/v1/choose')
    .reply(
      200,
      rec({
        choices: [{ selectorName: 'hero', experienceId: 7, variantId: 3, body: 'b' }],
        flags: {},
      }),
    );
  nock(ORIGIN)
    .persist()
    .post('/v1/expose')
    .reply(200, rec({ results: [] }));
  nock(ORIGIN)
    .persist()
    .post(/\/v1\/feeds\/.*/)
    .reply(200, rec({ items: [] }));
  return seen;
}
const on = (seen: { path: string; session: unknown }[], p: string) =>
  seen.filter((s) => s.path === p);

describe('C-SDK-VISITOR-KEY: X-Intempt-Session is the sha256 of the visitor id', () => {
  it('expose: one request per visitor, each with its own digest, never the raw id', async () => {
    const seen = serve();
    const c = client();
    for (const userId of ['alice', 'bob']) {
      const got = await c.choose({ userId }, { names: ['hero'] });
      void got[0]?.body;
    }
    await c.close();
    const sent = on(seen, '/v1/expose').map((s) => s.session);
    expect(sent.sort()).toEqual([sha('alice'), sha('bob')].sort());
    expect(JSON.stringify(seen)).not.toContain('"alice"');
  });

  it('expose: userId wins over profileId', async () => {
    const seen = serve();
    const c = client();
    const got = await c.choose({ userId: 'u', profileId: 'p1' }, { names: ['hero'] });
    void got[0]?.body;
    await c.close();
    expect(on(seen, '/v1/expose')[0]?.session).toBe(sha('u'));
  });

  it('choose sends the digest', async () => {
    const seen = serve();
    const c = client();
    await c.choose({ userId: 'alice' }, { names: ['hero'] });
    await c.close();
    expect(on(seen, '/v1/choose')[0]?.session).toBe(sha('alice'));
  });

  it('flag reads send the digest', async () => {
    const seen = serve();
    const c = client();
    await c.allFlags({ userId: 'alice' });
    await c.close();
    expect(on(seen, '/v1/choose')[0]?.session).toBe(sha('alice'));
  });

  it('recommend sends the digest for a user and none for an account', async () => {
    const seen = serve();
    const c = client();
    await c.recommend({ userId: 'alice', feedId: '4', fields: ['id'] });
    await c.recommend({ accountId: 'acme', feedId: '4', fields: ['id'] });
    await c.close();
    const feeds = seen.filter((s) => s.path.startsWith('/v1/feeds/'));
    expect(feeds.map((s) => s.session)).toEqual([sha('alice'), undefined]);
  });
});
