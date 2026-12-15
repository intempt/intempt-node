import type { ResolvedConfig } from './types';
import { compact, visitorHeaders } from './utils';
import { IntemptApiError } from './transport';
import type { Transport } from './transport';
import type { ExposureQueue } from './exposure';

/** Who is being served. Not `FlagContext`: choose-api also needs `sessionId` for `once_per_visit`. */
export interface ChooseContext {
  userId?: string;
  /** Paired with the client's `sourceId`. When both ids are sent the server decides which one buckets. */
  profileId?: string;
  sessionId?: string;
}

/**
 * Omitting both `names` and `groups` is allowed and evaluates, and so EXPOSES, every API-channel
 * experience the person is eligible for. See `Choose.#request`.
 */
export interface ChooseOptions {
  names?: string[];
  groups?: string[];
  /** Never record an exposure for this read, not even when `body` is read. */
  disableExposure?: boolean;
}

/**
 * One served experience or personalization. Production choose-api returns only `name` (the selector
 * name), `group` and `body`; `experienceId` and `variantId` come with every choice per plan.md
 * Decisions 6 Dec item 30 (UNVERIFIED until the audience-service change lands) and `reason` only on
 * builds that send it. `variantKey` is the served variant's key, sent back on expose.
 */
export interface Choice {
  name: string;
  group?: string;
  body: unknown;
  experienceId?: number;
  variantId?: number;
  variantKey?: string;
  reason?: string;
}

export interface ChooseDeps {
  transport: Transport;
  exposures: ExposureQueue;
  config: () => ResolvedConfig;
}

const NAME_PATTERN = /^[a-zA-Z0-9_-]+$/;

const present = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

/**
 * Experiments and personalizations over `POST /optimization/choose-api`. Internal; reached only
 * through `IntemptClient.choose`. Imports nothing from the flag evaluator, so the `./flags` entry
 * stays free of it.
 *
 * Every runtime failure resolves `[]` after one log line: a caller renders its fallback, which is
 * what an unserved experiment looks like anyway. Only a malformed call rejects.
 */
export class Choose {
  readonly #deps: ChooseDeps;

  constructor(deps: ChooseDeps) {
    this.#deps = deps;
  }

  async choose(context: ChooseContext, options: ChooseOptions = {}): Promise<Choice[]> {
    this.#validate(context, options);
    const { logger, onFlagError } = this.#deps.config();

    let reply: unknown;
    try {
      reply = (await this.#request(context, options)).body;
    } catch (error) {
      const status = error instanceof IntemptApiError ? error.status : undefined;
      const message = `[intempt] choose: request failed, returning no choices (${
        error instanceof Error ? error.message : String(error)
      })`;
      if (status === 401 || status === 403) {
        logger.error(message);
        if (onFlagError) {
          try {
            onFlagError({ key: null, kind: 'auth', status });
          } catch (thrown) {
            logger.error('[intempt] onFlagError listener threw', thrown);
          }
        }
      } else logger.warn(message);
      return [];
    }

    const choices = (reply as { choices?: unknown } | null)?.choices;
    if (!Array.isArray(choices)) {
      logger.warn('[intempt] choose: reply has no choices array, returning no choices');
      return [];
    }
    return choices.flatMap((item): Choice[] => {
      const row = item as Record<string, unknown> | null;
      const name = typeof row?.selectorName === 'string' ? row.selectorName : row?.name;
      if (typeof name !== 'string' || row === null) return [];
      const experienceId =
        typeof row.experienceId === 'number' ? row.experienceId : undefined;
      const variantId = typeof row.variantId === 'number' ? row.variantId : undefined;
      const variantKey = typeof row.variantKey === 'string' ? row.variantKey : undefined;
      const choice: Choice = compact({
        name,
        group: typeof row.group === 'string' ? row.group : undefined,
        body: undefined as unknown,
        experienceId,
        variantId,
        variantKey,
        reason: typeof row.reason === 'string' ? row.reason : undefined,
      });
      this.#exposeOnRead(
        choice,
        row.body,
        context,
        options,
        experienceId,
        variantId,
        variantKey,
      );
      return [choice];
    });
  }

  /**
   * The server is always asked with `exposure: false`; the exposure is recorded here, once, when
   * the caller reads `body` (spread and JSON.stringify read it too). A reply without ids has
   * nothing the server could record, so it exposes nothing.
   */
  #exposeOnRead(
    choice: Choice,
    body: unknown,
    context: ChooseContext,
    options: ChooseOptions,
    experienceId: number | undefined,
    variantId: number | undefined,
    variantKey: string | undefined,
  ): void {
    let pending =
      options.disableExposure !== true &&
      experienceId !== undefined &&
      variantId !== undefined;
    Object.defineProperty(choice, 'body', {
      enumerable: true,
      configurable: true,
      get: () => {
        if (pending) {
          pending = false;
          this.#deps.exposures.add(
            {
              identification: compact({
                userId: context.userId,
                profileId: context.profileId,
              }),
              sessionId: context.sessionId,
            },
            {
              experienceId: experienceId as number,
              variantId: variantId as number,
              ...(variantKey !== undefined ? { variantKey } : {}),
            },
          );
        }
        return body;
      },
    });
  }

  #validate(context: ChooseContext, options: ChooseOptions): void {
    if (!present(context?.userId) && !present(context?.profileId)) {
      throw new TypeError('choose: context needs a userId or a profileId');
    }
    for (const [field, values] of [
      ['names', options.names],
      ['groups', options.groups],
    ] as const) {
      if (values === undefined) continue;
      if (!Array.isArray(values)) {
        throw new TypeError(`choose: ${field} must be an array of strings`);
      }
      for (const value of values) {
        // Only experience names are constrained by the API; nothing in this repo shows a group
        // pattern, and inventing one removes capability (CLAUDE.md: do not be stricter than the API).
        if (field === 'names') {
          if (typeof value !== 'string' || !NAME_PATTERN.test(value)) {
            throw new TypeError(
              `choose: ${field} entries must match ${NAME_PATTERN.source}, got ${JSON.stringify(value)}`,
            );
          }
        } else if (typeof value !== 'string') {
          throw new TypeError(
            `choose: ${field} entries must be strings, got ${JSON.stringify(value)}`,
          );
        }
      }
    }
  }

  /**
   * Leaving out `names` AND `groups` evaluates every API-channel experience the person is eligible
   * for; with the server asked for `exposure: false` that records nothing, and only the bodies the
   * caller reads are exposed. Bounded by `flagTimeout`, not `timeout`: a render-path read must fall
   * back to `[]` as fast as a flag read does (D19).
   */
  async #request(
    context: ChooseContext,
    options: ChooseOptions,
  ): Promise<{ body: unknown }> {
    const body = compact({
      identification: compact({
        userId: context.userId,
        profileId: context.profileId,
      }),
      names: options.names,
      groups: options.groups,
      device: 'all',
      sessionId: context.sessionId,
      exposure: false,
    });
    return this.#deps.transport.post(this.#deps.transport.gatewayPath('choose'), body, {
      timeout: this.#deps.config().flagTimeout,
      headers: visitorHeaders(context),
    });
  }
}
