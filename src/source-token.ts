import { ApiKeyCredentials } from './credentials';

export interface TokenClaims {
  org: string;
  project: string;
  source: string;
}

/**
 * The per-source client token (contracts.md C-7.2): a signed JWT-like `<header>.<payload>.<signature>`.
 * Only the payload is read here, to learn org/project/source for URL building. The signature is not
 * checked: the server verifies it on every request, and an SDK holding no key could not anyway.
 */
export function parseTokenClaims(token: string): TokenClaims {
  if (typeof token !== 'string') {
    throw new TypeError('Source token must be a string');
  }
  const trimmed = token.trim();
  if (!trimmed) {
    throw new TypeError('Source token cannot be empty');
  }
  const segments = trimmed.split('.');
  if (segments.length !== 3 || segments.some((s) => s === '')) {
    throw new TypeError(
      'Malformed source token: expected <header>.<payload>.<signature>',
    );
  }

  let payload: unknown;
  try {
    payload = JSON.parse(
      Buffer.from(segments[1] as string, 'base64url').toString('utf8'),
    );
  } catch {
    throw new TypeError('Malformed source token: payload is not base64url JSON');
  }
  if (payload === null || typeof payload !== 'object') {
    throw new TypeError('Malformed source token: payload is not an object');
  }

  const claims = payload as Record<string, unknown>;
  // Compared as strings, never through Number(): a source id is a 64-bit long (see CLAUDE.md).
  const read = (name: keyof TokenClaims): string => {
    const raw = claims[name];
    const value = typeof raw === 'number' ? String(raw) : raw;
    if (typeof value !== 'string' || value.trim() === '') {
      throw new TypeError(`Malformed source token: claim "${name}" is missing`);
    }
    return value;
  };
  return { org: read('org'), project: read('project'), source: read('source') };
}

/** A per-source token sent as `Authorization: Source <token>`; masked in logs like an API key. */
export class SourceTokenCredentials {
  readonly prefix: string;
  readonly claims: TokenClaims;
  readonly #token: string;

  constructor(token: string) {
    this.claims = parseTokenClaims(token);
    this.#token = token.trim();
    this.prefix = `source:${this.claims.source}`;
  }

  toAuthorizationHeader(): string {
    return `Source ${this.#token}`;
  }

  toString(): string {
    return `SourceTokenCredentials(source=${this.claims.source}, token=***)`;
  }

  toJSON(): { source: string; token: string } {
    return { source: this.claims.source, token: '***' };
  }

  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return this.toString();
  }
}

export type Credentials = ApiKeyCredentials | SourceTokenCredentials;

/** Both given is rejected: two credentials for one client is a config mistake, not a precedence question. */
export function credentialsFor(config: { token?: string; apiKey?: string }): Credentials {
  if (config.token !== undefined && config.apiKey !== undefined) {
    throw new TypeError('Intempt.init: pass either "token" or "apiKey", not both');
  }
  if (config.token !== undefined) {
    return new SourceTokenCredentials(config.token);
  }
  return new ApiKeyCredentials(config.apiKey as string);
}
