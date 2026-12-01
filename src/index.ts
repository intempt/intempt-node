export { Intempt, IntemptClient } from './client';
export { IntemptApiError } from './transport';
export { ApiKeyCredentials } from './credentials';
export { SourceTokenCredentials } from './source-token';
export { COMMERCE_EVENTS } from './ecommerce';
export { IDENTIFY_EVENT } from './ingest';
export { LIB_NAME, LIB_VERSION } from './stamp';
export type {
  FlagContext,
  FlagDetail,
  FlagError,
  FlagErrorCode,
  FlagErrorKind,
  FlagReason,
  VariationOptions,
} from './flag-evaluator';
export type { Choice, ChooseContext, ChooseOptions } from './choose';
export type { DeliveryFailure } from './delivery';
export type { FlushResult } from './batcher';

/** @deprecated Use `Intempt.init()`. Removed in 3.0.0. */
export { SDK } from './legacy';

export type {
  BatchOptions,
  ConsentOptions,
  GroupOptions,
  Identifiers,
  IdentifyOptions,
  IntemptConfig,
  Logger,
  ProductLine,
  Properties,
  RecommendOptions,
  TrackEvent,
  TrackOptions,
} from './types';
