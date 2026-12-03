import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { Intempt, SourceTokenCredentials } from '../src';
import { resolveConfig } from '../src/config';
import { credentialsFor, parseTokenClaims } from '../src/source-token';

const b64 = (value: unknown): string =>
  Buffer.from(JSON.stringify(value)).toString('base64url');
const tokenWith = (claims: unknown): string =>
  `${b64({ alg: 'ES256' })}.${b64(claims)}.sig`;
const SOURCE = '1841503112918048768';
const TOKEN = tokenWith({ org: 'acme', project: 'shop', source: SOURCE });

describe('parseTokenClaims', () => {
  it('reads org, project and source from the payload', () => {
    expect(parseTokenClaims(TOKEN)).toEqual({
      org: 'acme',
      project: 'shop',
      source: SOURCE,
    });
  });

  it('keeps a 19-digit source id intact as a string', () => {
    expect(parseTokenClaims(TOKEN).source).toBe(SOURCE);
  });

  it('trims surrounding whitespace', () => {
    expect(parseTokenClaims(`  ${TOKEN}\n`).org).toBe('acme');
  });

  it.each([
    ['empty', ''],
    ['one segment', 'abc'],
    ['two segments', 'a.b'],
    ['four segments', 'a.b.c.d'],
    ['empty signature', `${b64({})}.${b64({})}.`],
    ['payload not base64 JSON', 'a.!!!.c'],
    ['payload not an object', `a.${b64('text')}.c`],
    ['payload null', `a.${b64(null)}.c`],
  ])('rejects a malformed token: %s', (_label, token) => {
    expect(() => parseTokenClaims(token)).toThrow(TypeError);
  });

  it.each(['org', 'project', 'source'])(
    'rejects a token without the %s claim',
    (claim) => {
      const claims: Record<string, string> = {
        org: 'acme',
        project: 'shop',
        source: SOURCE,
      };
      delete claims[claim];
      expect(() => parseTokenClaims(tokenWith(claims))).toThrow(new RegExp(`"${claim}"`));
    },
  );

  it('rejects an empty claim', () => {
    expect(() =>
      parseTokenClaims(tokenWith({ org: ' ', project: 'p', source: '1' })),
    ).toThrow(/"org"/);
  });

  it('rejects a non-string token', () => {
    expect(() => parseTokenClaims(undefined as never)).toThrow(/must be a string/);
  });
});

describe('SourceTokenCredentials', () => {
  it('sends the token as `Authorization: Source <token>`', () => {
    expect(new SourceTokenCredentials(TOKEN).toAuthorizationHeader()).toBe(
      `Source ${TOKEN}`,
    );
  });

  it('keeps the token out of toString, JSON and inspect', () => {
    const creds = new SourceTokenCredentials(TOKEN);
    for (const text of [String(creds), JSON.stringify(creds), inspect(creds)]) {
      expect(text).not.toContain(TOKEN);
      expect(text).not.toContain('sig');
    }
  });
});

describe('credentialsFor', () => {
  it('uses the token when given', () => {
    expect(credentialsFor({ token: TOKEN })).toBeInstanceOf(SourceTokenCredentials);
  });

  it('keeps the Basic path for an API key', () => {
    expect(credentialsFor({ apiKey: 'pfx.sec' }).toAuthorizationHeader()).toMatch(
      /^Basic /,
    );
  });

  it('rejects a token together with an API key', () => {
    expect(() => credentialsFor({ token: TOKEN, apiKey: 'pfx.sec' })).toThrow(/not both/);
  });
});

describe('resolveConfig with a token', () => {
  it('derives org, project and sourceId from the claims', () => {
    const resolved = resolveConfig({ token: TOKEN });
    expect(resolved).toMatchObject({ org: 'acme', project: 'shop', sourceId: SOURCE });
  });

  it('still requires org, project and apiKey without a token', () => {
    expect(() => resolveConfig({ org: 'acme', project: 'shop' })).toThrow(
      /"apiKey" is required/,
    );
  });

  it('rejects a malformed token', () => {
    expect(() => resolveConfig({ token: 'nope' })).toThrow(TypeError);
  });
});

describe('Intempt.init with a token', () => {
  it('accepts the token as the only argument', () => {
    expect(() => Intempt.init(TOKEN)).not.toThrow();
  });

  it('accepts a config object with a token alone', () => {
    expect(() => Intempt.init({ token: TOKEN })).not.toThrow();
  });

  it('throws on a malformed token', () => {
    expect(() => Intempt.init('not-a-token')).toThrow(TypeError);
  });
});
