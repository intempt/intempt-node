/**
 * Contract test against a real Intempt environment.
 *
 * This is the only check that proves the API *accepts* what the SDK sends. The
 * rest of the suite is offline: unit tests use nock, the integration suite uses
 * a loopback server. Neither can catch a wire-format or auth regression.
 *
 * It writes real events through the gateway with the source token. Point it at a source you are
 * happy to write into. `POST /v1/track` is exercised, plus `POST /v1/feeds/{feedId}/data` when a feed id is set; choose, flags, expose and
 * consent are listed under "NOT verified against the API" in the summary.
 *
 * Every input that must already exist in the project is optional here, and any
 * step needing a missing input is SKIPPED and counted, never quietly passed.
 * That matters: posting `productId: "made-up-sku"` returns 201 and proves
 * nothing about commerce, because ingestion accepts unknown ids. Acceptance is
 * not correctness.
 *
 * See .env.example for the full input list.
 */
import { readFileSync } from 'node:fs';
import { Intempt, IntemptApiError } from '../dist/index.js';

// --- .env.local -------------------------------------------------------------
// .env.example tells you to copy it to .env.local, so something has to read it.
// Deliberately not a dependency: this is a handful of lines and the file format
// is trivial. Real environment variables always win, so CI is unaffected.
function loadEnvFile(path) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return 0;
  }
  let loaded = 0;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!value || process.env[key] !== undefined) continue;
    process.env[key] = value;
    loaded += 1;
  }
  return loaded;
}

const envFile = new URL('../.env.local', import.meta.url).pathname;
const loadedCount = loadEnvFile(envFile);

// --- inputs -----------------------------------------------------------------
const env = (...names) => {
  for (const n of names) if (process.env[n]) return process.env[n];
  return undefined;
};

const HOST = env('INTEMPT_HOST') ?? 'api.intempt.com';
const PROTOCOL = env('INTEMPT_PROTOCOL') ?? 'https';
const PATH_PREFIX = env('INTEMPT_PATH') ?? '';
const TOKEN = env('INTEMPT_SOURCE_TOKEN');

// Source-resident entities. Absent -> the dependent step is skipped.
const USER_ID = env('INTEMPT_TEST_USER_ID');
const ACCOUNT_ID = env('INTEMPT_TEST_ACCOUNT_ID');
const PRODUCT_ID = env('INTEMPT_TEST_PRODUCT_ID');
const FEED_ID = env('INTEMPT_E2E_FEED_ID', 'INTEMPT_FEED_ID');

if (!TOKEN) {
  console.error('Missing required input: INTEMPT_SOURCE_TOKEN');
  console.error('See .env.example.');
  process.exit(1);
}

// A stable profile keeps runs idempotent and lets results be eyeballed in the
// console. Minting one per run leaves a trail of junk profiles.
const userId = USER_ID ?? `sdk-e2e-${Date.now()}`;
const accountId = ACCOUNT_ID ?? 'sdk-e2e-account';

const clientConfig = {
  host: HOST,
  protocol: PROTOCOL,
  path: PATH_PREFIX,
  timeout: 20_000,
};
const failures = [];
const intempt = Intempt.init({
  token: TOKEN,
  ...clientConfig,
  onDeliveryFailure: (failure) => failures.push(failure),
});

// --- readiness --------------------------------------------------------------
const inputs = [
  ['stable userId', USER_ID, 'identify, track, group'],
  ['accountId (optional)', ACCOUNT_ID, 'group, created automatically if absent'],
  ['productId', PRODUCT_ID, 'ecommerce.*'],
  ['feed id', FEED_ID, 'recommend'],
];

console.log(`\nIntempt SDK contract test: ${PROTOCOL}://${HOST}${PATH_PREFIX}/v1/track`);
if (loadedCount > 0) {
  console.log(`  loaded ${loadedCount} value(s) from .env.local`);
}
console.log(`  profile: ${userId}${USER_ID ? ' (stable)' : ' (ephemeral)'}\n`);
console.log('  inputs');
console.log('  ' + '-'.repeat(76));
for (const [name, value, usedBy] of inputs) {
  console.log(`  ${value ? 'have' : 'MISS'}  ${name.padEnd(22)} ${usedBy}`);
}
console.log('  ' + '-'.repeat(76) + '\n');

// --- harness ----------------------------------------------------------------
const results = [];

/** track() resolves false and reports through onDeliveryFailure instead of throwing, so a step fails on `false`. */
async function step(name, fn) {
  const started = Date.now();
  const before = failures.length;
  try {
    const value = await fn();
    const ms = Date.now() - started;
    if (value === false) {
      const status = failures[before]?.status ?? 'transport';
      throw new IntemptApiError(`delivery failed`, {
        status: failures[before]?.status,
        body: String(status),
      });
    }
    results.push({ name, state: 'PASS', ms, note: '2xx' });
    console.log(`  PASS  ${name.padEnd(46)} ${String(ms).padStart(5)}ms  2xx`);
  } catch (error) {
    const ms = Date.now() - started;
    const status =
      error instanceof IntemptApiError ? (error.status ?? 'transport') : 'error';
    const body =
      error instanceof IntemptApiError ? (error.body ?? '').slice(0, 160) : String(error);
    results.push({ name, state: 'FAIL', ms, note: `${status}: ${body}` });
    console.error(
      `  FAIL  ${name.padEnd(46)} ${String(ms).padStart(5)}ms  ${status} ${body}`,
    );
  }
}

function skip(name, why) {
  results.push({ name, state: 'SKIP', ms: 0, note: why });
  console.log(`  SKIP  ${name.padEnd(46)}         ${why}`);
}

// --- writes -----------------------------------------------------------------
// A 401 here means the gateway rejected the source token, which is the single most
// important thing this test exists to prove.
await step('identify (proves the source token is accepted)', () =>
  intempt.identify({ userId, traits: { source: 'sdk-e2e' } }),
);
await step('track', () =>
  intempt.track('sdk_e2e_event', { userId, properties: { ok: true, n: 1 } }),
);
await step('track with an explicit timestamp', () =>
  intempt.track('sdk_e2e_backdated', {
    userId,
    timestamp: new Date(Date.now() - 3_600_000),
  }),
);
await step('trackBatch (2 events, 1 request)', () =>
  intempt.trackBatch([
    { event: 'sdk_e2e_a', userId },
    { event: 'sdk_e2e_b', userId },
  ]),
);
await step('group (creates the account if absent)', () =>
  intempt.group({ userId, accountId }),
);

if (PRODUCT_ID) {
  await step('ecommerce.productViewed (catalog product)', () =>
    intempt.ecommerce.productViewed({ userId, productId: PRODUCT_ID }),
  );
  await step('ecommerce.addedToCart (catalog product)', () =>
    intempt.ecommerce.addedToCart({ userId, productId: PRODUCT_ID, quantity: 2 }),
  );
  await step('ecommerce.ordered (catalog product, 1 line)', () =>
    intempt.ecommerce.ordered({
      userId,
      products: [{ productId: PRODUCT_ID, quantity: 1 }],
    }),
  );
} else {
  // Ingestion accepts unknown product ids with a 201, so sending a fabricated
  // one would look like a pass and prove nothing about commerce.
  const why = 'INTEMPT_TEST_PRODUCT_ID not set: product must exist in the catalog';
  skip('ecommerce.productViewed', why);
  skip('ecommerce.addedToCart', why);
  skip('ecommerce.ordered', why);
}

// --- reads ---------------------------------------------------------------------
// Experiments and personalizations are absent by design: they resolve a web
// experience against a page and are served by the browser SDK.
if (FEED_ID) {
  const fields = (process.env.INTEMPT_E2E_FEED_FIELDS ?? 'id')
    .split(',')
    .map((f) => f.trim());

  // A 200 is the proof, not a non-empty array. A feed id that does not exist in
  // the project answers 400 "Name is null" — verified with three different bogus
  // ids — so reaching 200 means the feed resolved and the {id, type} body was
  // accepted. An empty products array only means this user has no
  // recommendations right now, which is project state rather than SDK behaviour.
  await step('recommend (real feed resolves)', async () => {
    const feed = await intempt.recommend({ userId, feedId: FEED_ID, limit: 3, fields });
    const rows = Object.values(feed ?? {}).find(Array.isArray) ?? [];
    return rows.length > 0
      ? `${rows.length} product(s): ${JSON.stringify(rows).slice(0, 60)}`
      : '200, feed resolved, no products for this user right now';
  });

  // Negative control. Without it the 200 above could be vacuous.
  await step('recommend (unknown feed is rejected)', async () => {
    const bogus = '90000000';
    try {
      await intempt.recommend({ userId, feedId: bogus, limit: 3, fields });
    } catch (error) {
      if (error instanceof IntemptApiError && error.status === 400) {
        return `feed ${bogus} -> 400 as expected, so the 200 above is meaningful`;
      }
      throw error;
    }
    throw new Error(
      `feed ${bogus} returned 200; the server is not resolving feed ids, which ` +
        'makes the positive case above prove nothing',
    );
  });
} else {
  skip('recommend', 'INTEMPT_E2E_FEED_ID not set — feed must exist');
}

// Negative control: without it the passes above could be vacuous (a gateway that
// accepted any token would pass every step).
await step('wrong token is rejected with 401', async () => {
  const wrong = [];
  const bad = Intempt.init({
    token: '0123456789abcdefghjkmnpq',
    ...clientConfig,
    onDeliveryFailure: (failure) => wrong.push(failure),
  });
  const accepted = await bad.track('sdk_e2e_wrong_token', { userId });
  await bad.close();
  if (accepted || wrong[0]?.status !== 401) {
    throw new Error(
      `expected a 401 delivery failure, got accepted=${accepted} status=${wrong[0]?.status}`,
    );
  }
  return undefined;
});

// --- summary ----------------------------------------------------------------
await intempt.close();
const count = (state) => results.filter((r) => r.state === state).length;
console.log(
  `\nRESULT: ${count('PASS')} passed, ${count('FAIL')} failed, ${count('SKIP')} skipped`,
);

const notVerified = [
  ...results.filter((r) => r.state === 'SKIP').map((r) => [r.name, r.note]),
  ['choose and flag reads', 'POST /v1/choose is not called by this script'],
  ['expose', 'POST /v1/expose is not called by this script'],
  ['consent', 'POST /v1/consents/data is not called by this script'],
];
console.log('\nNOT verified against the API:');
for (const [name, why] of notVerified) console.log(`  - ${name}\n      ${why}`);
process.exit(count('FAIL') > 0 ? 1 : 0);
