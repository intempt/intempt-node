/** 24 chars of lowercase Crockford base32 (no i, l, o, u), no prefix, no dots (contracts.md C-7.2b). */
const SHORT_TOKEN = /^[0-9a-hjkmnp-tv-z]{24}$/;

/** The per-source token, sent as `Authorization: Source <token>`; masked everywhere it could be printed. */
export class SourceTokenCredentials {
  readonly #token: string;

  constructor(token: unknown) {
    if (typeof token !== 'string') {
      throw new TypeError('Intempt.init: "token" (the source token) is required');
    }
    const trimmed = token.trim();
    if (!SHORT_TOKEN.test(trimmed)) {
      throw new TypeError(
        'Intempt.init: "token" must be the 24-character source token created with the source',
      );
    }
    this.#token = trimmed;
  }

  toAuthorizationHeader(): string {
    return `Source ${this.#token}`;
  }

  toString(): string {
    return 'SourceTokenCredentials(token=***)';
  }

  toJSON(): { token: string } {
    return { token: '***' };
  }

  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return this.toString();
  }
}
