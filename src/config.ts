/*
    The config-object-plus-setConfig shape is adapted from mixpanel-node
    (lib/mixpanel-node.js DEFAULT_CONFIG / set_config),
    Copyright (c) 2012 Carl Sverre, released under the MIT license.
    See NOTICE.
*/

import type {
  BatchOptions,
  IntemptConfig,
  ResolvedBatchOptions,
  ResolvedConfig,
} from './types';
import { parseTokenClaims } from './source-token';
import { assertLogger, guardLogger } from './utils';

const DEFAULT_CONFIG = {
  host: 'api.intempt.com',
  protocol: 'https' as const,
  path: '',
  timeout: 10_000,
  flagTimeout: 2_000,
  keepAlive: true,
  debug: false,
  batch: false as const,
  maxRequestEvents: 50,
  maxConcurrentRequests: 1,
};

const DEFAULT_BATCH: ResolvedBatchOptions = {
  size: 50,
  flushMs: 5_000,
  maxQueue: 10_000,
  flushOnExit: true,
};

function resolveBatch(batch: IntemptConfig['batch']): false | ResolvedBatchOptions {
  if (batch === undefined || batch === false) {
    return false;
  }
  const merged: ResolvedBatchOptions = { ...DEFAULT_BATCH, ...batch };
  if (merged.size < 1) {
    throw new RangeError('batch.size must be at least 1');
  }
  if (merged.flushMs < 1) {
    throw new RangeError('batch.flushMs must be at least 1');
  }
  if (merged.maxQueue < merged.size) {
    throw new RangeError('batch.maxQueue must be at least batch.size');
  }
  return merged;
}

/** Splits `host` into host and port, mirroring mixpanel-node's `set_config`. */
function splitHost(host: string): { host: string; port?: number } {
  const [hostname, port] = host.split(':');
  if (!hostname) {
    throw new TypeError('host must not be empty');
  }
  if (port === undefined) {
    return { host: hostname };
  }
  const parsed = Number(port);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new TypeError(`invalid port in host: ${host}`);
  }
  return { host: hostname, port: parsed };
}

const LONG_MAX = '9223372036854775807';

/**
 * The backend parses sourceId as a Java long and requires it > 0 (INT-7455). Compared as a
 * string, never through Number(): a 19-digit id is past Number.MAX_SAFE_INTEGER and would round.
 * Equal-length digit strings order lexicographically exactly as they order numerically.
 */
function isPositiveLong(value: string): boolean {
  return (
    /^[1-9][0-9]{0,18}$/.test(value) &&
    (value.length < LONG_MAX.length || value <= LONG_MAX)
  );
}

export function resolveConfig(config: IntemptConfig): ResolvedConfig {
  if (!config || typeof config !== 'object') {
    throw new TypeError('Intempt.init requires a config object');
  }
  const claims = config.token !== undefined ? parseTokenClaims(config.token) : undefined;
  if (claims === undefined) {
    for (const field of ['org', 'project', 'apiKey'] as const) {
      const value = config[field];
      if (typeof value !== 'string' || value.trim() === '') {
        throw new TypeError(`Intempt.init: "${field}" is required`);
      }
    }
  }
  const org = claims?.org ?? (config.org as string);
  const project = claims?.project ?? (config.project as string);
  const configuredSourceId = claims?.source ?? config.sourceId;
  if (configuredSourceId !== undefined) {
    const sourceId = String(configuredSourceId);
    if (sourceId.trim() === '') {
      throw new TypeError('Intempt.init: "sourceId" must not be empty when provided');
    }
    if (!isPositiveLong(sourceId)) {
      throw new TypeError(
        'Intempt.init: "sourceId" must be a positive 64-bit integer, as a string of digits',
      );
    }
  }

  const rawLogger = config.logger ?? console;
  assertLogger(rawLogger);
  const logger = guardLogger(rawLogger);

  const protocol = config.protocol ?? DEFAULT_CONFIG.protocol;
  if (protocol !== 'http' && protocol !== 'https') {
    throw new TypeError(`unsupported protocol "${protocol}"; use "http" or "https"`);
  }

  const timeout = config.timeout ?? DEFAULT_CONFIG.timeout;
  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw new RangeError('timeout must be a positive number of milliseconds');
  }

  const flagTimeout = config.flagTimeout ?? DEFAULT_CONFIG.flagTimeout;
  assertFlagTimeout(flagTimeout);

  const maxRequestEvents = config.maxRequestEvents ?? DEFAULT_CONFIG.maxRequestEvents;
  if (!Number.isInteger(maxRequestEvents) || maxRequestEvents < 1) {
    throw new RangeError('maxRequestEvents must be a positive integer');
  }

  const maxConcurrentRequests =
    config.maxConcurrentRequests ?? DEFAULT_CONFIG.maxConcurrentRequests;
  if (!Number.isInteger(maxConcurrentRequests) || maxConcurrentRequests < 1) {
    throw new RangeError('maxConcurrentRequests must be a positive integer');
  }

  if (
    config.onDeliveryFailure !== undefined &&
    typeof config.onDeliveryFailure !== 'function'
  ) {
    throw new TypeError('onDeliveryFailure must be a function');
  }
  assertFlagHook(config.onFlagError);

  const { host, port } = splitHost(config.host ?? DEFAULT_CONFIG.host);

  return {
    org,
    project,
    ...(configuredSourceId !== undefined ? { sourceId: configuredSourceId } : {}),
    host,
    ...(port !== undefined ? { port } : {}),
    protocol,
    path: config.path ?? DEFAULT_CONFIG.path,
    timeout,
    flagTimeout,
    keepAlive: config.keepAlive ?? DEFAULT_CONFIG.keepAlive,
    logger,
    debug: config.debug ?? DEFAULT_CONFIG.debug,
    batch: resolveBatch(config.batch),
    maxRequestEvents,
    maxConcurrentRequests,
    ...(config.agent !== undefined ? { agent: config.agent } : {}),
    ...(config.streamAgent !== undefined ? { streamAgent: config.streamAgent } : {}),
    ...(config.onDeliveryFailure !== undefined
      ? { onDeliveryFailure: config.onDeliveryFailure }
      : {}),
    ...(config.onFlagError !== undefined ? { onFlagError: config.onFlagError } : {}),
  };
}

/**
 * Applies a partial config over an already-resolved one. Batch mode cannot be
 * turned on or off after construction; the buffer and its timers are wired at
 * init time.
 */
export function mergeConfig(
  current: ResolvedConfig,
  patch: Partial<
    Omit<
      IntemptConfig,
      | 'org'
      | 'project'
      | 'apiKey'
      | 'token'
      | 'sourceId'
      | 'batch'
      | 'keepAlive'
      | 'agent'
      | 'streamAgent'
      | 'onDeliveryFailure'
    >
  >,
): ResolvedConfig {
  const next: ResolvedConfig = { ...current };

  // keepAlive and agent are read once, when Transport builds its agents. Silently
  // accepting them left a caller believing they had disabled keep-alive to let a
  // process exit, when nothing had changed.
  if ((patch as Record<string, unknown>).onDeliveryFailure !== undefined) {
    throw new TypeError(
      'setConfig: "onDeliveryFailure" is fixed at construction because the batcher holds it. ' +
        'Pass it to Intempt.init instead.',
    );
  }
  for (const fixed of ['keepAlive', 'agent', 'streamAgent'] as const) {
    if ((patch as Record<string, unknown>)[fixed] !== undefined) {
      throw new TypeError(
        `setConfig: "${fixed}" is fixed at construction because the HTTP agents are ` +
          'built once. Pass it to Intempt.init instead.',
      );
    }
  }

  if (patch.logger !== undefined) {
    assertLogger(patch.logger);
    next.logger = guardLogger(patch.logger);
  }
  if (patch.host !== undefined) {
    const { host, port } = splitHost(patch.host);
    next.host = host;
    if (port === undefined) {
      delete next.port;
    } else {
      next.port = port;
    }
  }
  if (patch.protocol !== undefined) {
    if (patch.protocol !== 'http' && patch.protocol !== 'https') {
      throw new TypeError(`unsupported protocol "${patch.protocol}"`);
    }
    next.protocol = patch.protocol;
  }
  if (patch.path !== undefined) next.path = patch.path;
  if (patch.timeout !== undefined) {
    if (!Number.isFinite(patch.timeout) || patch.timeout <= 0) {
      throw new RangeError('timeout must be a positive number of milliseconds');
    }
    next.timeout = patch.timeout;
  }
  if (patch.flagTimeout !== undefined) {
    assertFlagTimeout(patch.flagTimeout);
    next.flagTimeout = patch.flagTimeout;
  }
  if (patch.debug !== undefined) next.debug = patch.debug;
  if (patch.onFlagError !== undefined) {
    assertFlagHook(patch.onFlagError);
    next.onFlagError = patch.onFlagError;
  }

  return next;
}

function assertFlagTimeout(value: number): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError('flagTimeout must be a positive number of milliseconds');
  }
}

function assertFlagHook(hook: unknown): void {
  if (hook !== undefined && typeof hook !== 'function') {
    throw new TypeError('onFlagError must be a function');
  }
}

export type { BatchOptions };
