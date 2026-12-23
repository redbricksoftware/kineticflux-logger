import pino from 'pino';
import type { Logger as PinoLogger, LoggerOptions } from 'pino';
import type { LoggerService, LogLevel } from '@nestjs/common';
import type { KFLoggerOptions, LogContext, KFLogLevel } from './types.js';

/**
 * Maps NestJS LogLevel strings to pino level strings.
 *
 * NOTE: NestJS's `'log'` level maps to pino's `'info'` threshold.
 * Calling `setLogLevels(['log'])` alone suppresses `verbose` and `debug` calls —
 * this differs from NestJS's native behavior where `'log'` is an inclusive basic
 * level. Pass `['verbose', 'debug', 'log', 'warn', 'error']` to match NestJS
 * defaults.
 */
const NESTJS_TO_PINO: Record<string, KFLogLevel> = {
  log: 'info',
  verbose: 'trace',
  debug: 'debug',
  warn: 'warn',
  error: 'error',
  fatal: 'fatal',
};

const LEVEL_ORDER: KFLogLevel[] = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'];

const REDACTED = '[REDACTED]';

/**
 * Max chars retained for a stack trace outside local dev. Applied to BOTH the
 * `err` serializer's `err.stack` AND the NestJS string-stack second-arg path
 * (error(msg, stackString)), which stores the stack at the top-level `stack`
 * key without passing through the err serializer (logger-01-F5). Documented in
 * the README ("Stack-trace length").
 */
const STACK_CAP = 5000;

/**
 * True only on a local-dev box (NODE_ENV unset or 'development'). Stack-trace
 * caps are deliberately conservative: 'staging'/'ci'/'production'/'test' all
 * cap. This is the SAME dev classification shouldUsePretty uses (which adds a
 * jest-worker guard on top). The looser axis is the log LEVEL default, which
 * keys on production-vs-not — so 'staging'/'ci' get 'debug' but still cap stacks.
 */
function isDevEnv(): boolean {
  const env = process.env.NODE_ENV;
  return env === 'development' || env === undefined;
}

/** Cap a stack string to STACK_CAP outside local dev; pass through in dev. */
function capStack(stack: string): string {
  return isDevEnv() ? stack : stack.slice(0, STACK_CAP);
}

/**
 * Max serialized size (chars of JSON) retained for the scrubbed AxiosError
 * response.data projection outside local dev. Noisy vendor APIs return large
 * error bodies (validation arrays, HTML-in-JSON) on hot poll paths; emitting
 * them whole is a log-volume / ingestion-backpressure hazard (logger-01-F6).
 */
const RESPONSE_DATA_CAP = 8000;

/**
 * Bound the size of an already-redacted, plain JSON-ish value outside local dev.
 * If the JSON serialization exceeds RESPONSE_DATA_CAP, replace it with a
 * truncation marker carrying the original byte length so the diagnostic that it
 * was large survives without the volume. In dev, pass through untouched.
 */
function boundResponseData(redacted: unknown): unknown {
  if (isDevEnv()) return redacted;
  let json: string;
  try {
    json = JSON.stringify(redacted) ?? '';
  } catch {
    // Non-serializable (shouldn't happen post-redactDeep, but be defensive).
    return '[unserializable response.data]';
  }
  if (json.length <= RESPONSE_DATA_CAP) return redacted;
  return `[response.data truncated: ${json.length} chars]`;
}

/**
 * Credential-bearing HTTP header names. These carry live credentials on
 * outbound axios requests and MUST be deleted even when config.headers is a
 * class instance (e.g. axios 1.x AxiosHeaders) whose prototype !==
 * Object.prototype — which causes redactDeep to short-circuit and return the
 * object untouched (logger-01-F1).
 *
 * This set is a documented, always-credential HTTP-header list. It is unioned
 * into SENSITIVE_KEYS_NORMALIZED (below), so it is a STRICT SUBSET of the
 * deep-redaction key set — a header name here is redacted from ordinary
 * plain-object meta as well as from the AxiosError header projection
 * (LOGGER-SEC-005, LOGGER-XUX-002). Exported so tests can parameterize over the
 * production set and lock it against drift, mirroring SENSITIVE_KEYS
 * (LOGGER-TEST-002). @internal
 */
export const CREDENTIAL_HEADER_NAMES: ReadonlySet<string> = new Set([
  'authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-auth-token',    // BigCommerce store API token (X-Auth-Token), and similar
  'x-goog-api-key',  // Google API key header
  'api-key',         // defense-in-depth: generic API key header pattern
  'authentication',  // defense-in-depth: non-standard auth header variant
  'proxy-authorization',
]);

/**
 * Credential-shaped keys redacted at ANY depth (top-level, arbitrarily nested,
 * and inside arrays). Compared case-insensitively. This is the do-it-right list
 * from the 2026-05-29 security audit (logger.md HIGH-1 / MED-L2) — it is the
 * superset of the legacy pino `redact.paths` keys plus the OAuth/connector
 * fields that real AxiosError bodies carry.
 *
 * Exported so that tests can import the production set directly instead of
 * maintaining a parallel copy that could drift. @internal
 */
export const SENSITIVE_KEYS: ReadonlySet<string> = new Set(
  [
    // Standard auth headers
    'authorization',
    'cookie',
    'set-cookie',
    // logger-01-F2: x-api-key is used by svc webhook polling and runner connectors
    // (Anthropic, Ortto, JumpCloud). Also add proxy-authorization and common AWS/Azure
    // credential headers so plain-object meta carrying any of these is always redacted.
    'x-api-key',
    'api-key',
    'proxy-authorization',
    'x-amz-security-token',
    'x-functions-key',
    // Generic credential-shaped keys
    'password',
    'token',
    'secret',
    'apiKey',
    'api_key',
    'client_secret',
    'clientSecret',
    'refresh_token',
    'refreshToken',
    'access_token',
    'accessToken',
    'signingSecret',
    'privateKey',
    'sessionToken',
    'registrationToken',
    // Additional credential-shaped names (logger-01-F2)
    'credentials',
    'passwd',
    'pwd',
    // LOGGER-SEC-006/007: names previously missed entirely (no camel/snake twin
    // in the set). snake_case twins of the entries above (private_key,
    // session_token, signing_secret, registration_token) are covered by the
    // separator-insensitive normalization below, so they are NOT listed again.
    'idToken',        // OIDC id_token (Google/Azure AD token-endpoint responses)
    'authToken',      // generic auth token field name
    'apiSecret',      // paired API secret (distinct from bare `secret`)
    'webhookSecret',  // HMAC webhook signing secret
    'bearerToken',    // explicit bearer token field
    // DTO-XUX-002/005: compound names whose tail is an AMBIGUOUS bare noun
    // ('value'/'secret'), so the suffix rule below cannot safely match them —
    // listed here as exact entries. Real shared-dto wire fields: assist
    // secret-from-form (secretValue), trigger config (pollingSecret).
    'secretValue',
    'pollingSecret',
  ].map((k) => k.toLowerCase()),
);

/**
 * Credential-noun tails for the COMPOUND-name rule (DTO-XUX-002/003/004/005). A
 * key whose normalized form ENDS WITH one of these is redacted — closing the
 * class of vendor/purpose-prefixed secrets (anthropicApiKey, openaiApiKey,
 * geminiApiKey, alertWebhookSecret, billingWebhookSecret, dbPassword…) that the
 * exact-match set misses. These tails are UNAMBIGUOUS: nothing benign ends in
 * `apikey`/`privatekey`/`webhooksecret`/`accesstoken`/… . Bare nouns (`token`,
 * `secret`, `key`) are deliberately NOT tails — they'd over-redact `maxTokens`,
 * `publicKey`, `monkey`, etc.; such bare/ambiguous names stay exact-match only.
 */
const SENSITIVE_KEY_SUFFIXES: readonly string[] = [
  'apikey',
  'apisecret',
  'clientsecret',
  'webhooksecret',
  'signingsecret',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'bearertoken',
  'sessiontoken',
  'privatekey',
  'password',
  'passwd',
];

/**
 * Normalize a key for credential matching: lowercase and strip `-`/`_`/`.`/
 * whitespace separators. This collapses snake_case, camelCase, kebab-case,
 * dot.case, and space-separated twins to one canonical form so `private_key`,
 * `privateKey`, `private-key`, `private.key`, and `private key` all match the
 * same entry — closing the exact-match drift the audit flagged (LOGGER-SEC-006,
 * LOGGER-SEC-007; dot/space added for roulette L5). Matching stays
 * key-name-based (never value-based).
 */
function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[-_.\s]/g, '');
}

/**
 * The redaction membership set, normalized. Built from BOTH SENSITIVE_KEYS and
 * CREDENTIAL_HEADER_NAMES, so CREDENTIAL_HEADER_NAMES is a strict subset — a
 * credential HTTP-header name is redacted from ordinary plain-object meta too,
 * not only inside the AxiosError header projection (LOGGER-SEC-005,
 * LOGGER-XUX-002). Twins collapse via normalizeKey, so this set can never drift
 * on casing/separator style again.
 */
const SENSITIVE_KEYS_NORMALIZED: ReadonlySet<string> = new Set(
  [...SENSITIVE_KEYS, ...CREDENTIAL_HEADER_NAMES].map(normalizeKey),
);

/**
 * True when a key name is credential-shaped. Two layers, both on the normalized
 * (separator/case-insensitive) key:
 *  1. exact membership in SENSITIVE_KEYS_NORMALIZED (bare + ambiguous-tail names);
 *  2. ends with an unambiguous credential-noun tail (DTO-XUX-002/003/004/005) —
 *     catches vendor/purpose-prefixed compounds like anthropicApiKey /
 *     alertWebhookSecret / dbPassword. Bare tails (token/secret/key) are excluded
 *     from the suffix layer to avoid over-redacting maxTokens/publicKey/monkey.
 * Matching stays key-name-based only (never value-based) — the documented contract.
 */
function isSensitiveKey(key: string): boolean {
  const normalized = normalizeKey(key);
  if (SENSITIVE_KEYS_NORMALIZED.has(normalized)) return true;
  return SENSITIVE_KEY_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

/**
 * Max recursion depth for redactDeep. Beyond this the remainder is replaced with
 * a marker instead of recursing further. pino runs redactDeep synchronously
 * inside `formatters.log` with no try/catch, so an uncapped walk of deeply
 * nested caller meta — or a JSON.parse'd vendor error body (response.data) —
 * would throw `RangeError: Maximum call stack size exceeded` OUT of the log call
 * (i.e. out of the caller's error-handling path). Capping fails safe.
 * (LOGGER-PERF-001)
 */
const MAX_REDACT_DEPTH = 100;

/**
 * Total node budget per top-level redactDeep walk. A hard backstop against
 * pathologically large meta objects; every FIELD visited (primitive values and
 * array elements included, not just container entries — roulette L1) consumes
 * one node, and once the budget is exceeded further values are replaced with a
 * marker. Well above any legitimate log payload.
 */
const MAX_REDACT_NODES = 100_000;

const TRUNCATED_DEPTH = '[Truncated: max depth]';
const TRUNCATED_NODES = '[Truncated: max nodes]';
const CIRCULAR = '[Circular]';
const THREW_ON_ACCESS = '[Threw on access]';

/**
 * Per-walk redaction state. `seen` tracks the objects currently ON the recursion
 * stack (cycle detection). `memo` holds the fully-redacted output for every
 * source object already walked, so a subtree shared through many reference paths
 * (DAG-shaped meta) is walked ONCE instead of once per path — the fix for the
 * exponential re-walk (LOGGER-PERF-002). A fresh ctx is created per top-level
 * log line, so nothing leaks across calls.
 */
interface RedactCtx {
  seen: WeakSet<object>;
  memo: WeakMap<object, unknown>;
  nodes: { n: number };
  /**
   * Count of path-dependent markers ([Circular], [Truncated: …], [Threw on
   * access]) emitted so far in this walk. A subtree whose walk emitted one is
   * NOT memoized: its output depends on WHERE the walk happened (what was on the
   * stack / how deep it was), so serving it to a different reference path would
   * bake a wrong marker into an otherwise-reachable subtree.
   */
  markers: { n: number };
  depth: number;
}

function newRedactCtx(): RedactCtx {
  return { seen: new WeakSet(), memo: new WeakMap(), nodes: { n: 0 }, markers: { n: 0 }, depth: 0 };
}

/** Record a path-dependent marker emission (taints memoization for ancestors). */
function marker<T>(ctx: RedactCtx, text: string): T {
  ctx.markers.n++;
  return text as unknown as T;
}

/**
 * Recursively walk a log object and censor any value whose key matches
 * SENSITIVE_KEYS (case-insensitive), at any depth and through arrays.
 *
 * pino's `redact.paths` only matches fixed path shapes (e.g. `*.token` is
 * exactly one level deep), missing bare top-level keys, deep nesting, and keys
 * inside arrays. Running this in `formatters.log` (which pino invokes on every
 * log object) closes all three gaps regardless of caller nesting depth.
 *
 * Any `Error` encountered at ANY position is routed through
 * `serializeErrorSafely` (scrubs AxiosError credentials, redacts
 * credential-shaped own properties, and recurses into wrapped/aggregate errors).
 * This is required because pino applies the dedicated `err` serializer to the
 * TOP-LEVEL `err` key ONLY — an AxiosError under any other key, nested, or
 * wrapped inside another Error would otherwise be JSON-stringified with
 * `config.headers` (Authorization/Cookie) intact (LOGGER-SEC-001..004). The
 * single top-level `err` Error is left live for that serializer by
 * `formatters.log`; every other Error is scrubbed here. A WeakSet guards against
 * circular references.
 */
function redactDeep<T>(value: T, ctx: RedactCtx = newRedactCtx()): T {
  if (Array.isArray(value)) {
    const arr = value as unknown as object;
    if (ctx.memo.has(arr)) return ctx.memo.get(arr) as T;          // shared subtree
    if (ctx.depth >= MAX_REDACT_DEPTH) return marker(ctx, TRUNCATED_DEPTH);
    if (ctx.seen.has(arr)) return marker(ctx, CIRCULAR);           // cycle
    if (ctx.nodes.n++ >= MAX_REDACT_NODES) return marker(ctx, TRUNCATED_NODES);
    ctx.seen.add(arr);
    const childCtx: RedactCtx = { ...ctx, depth: ctx.depth + 1 };
    const markersBefore = ctx.markers.n;
    // Per-element budget: each element consumes a node so a single very wide
    // array is bounded, not just deeply nested ones (roulette L1).
    const out = value.map((item) =>
      ctx.nodes.n++ >= MAX_REDACT_NODES
        ? marker<unknown>(ctx, TRUNCATED_NODES)
        : redactDeep(item, childCtx),
    );
    ctx.seen.delete(arr);
    // Memoize only marker-free output — see RedactCtx.markers (roulette M1).
    if (ctx.markers.n === markersBefore) ctx.memo.set(arr, out);
    return out as unknown as T;
  }
  if (value !== null && typeof value === 'object') {
    // Errors are class instances, but they are the one class we DO transform:
    // route every Error (at any position) through the safe error serializer so
    // AxiosError credentials, wrapped/aggregate errors, and credential-shaped own
    // properties are scrubbed even though pino's `err` serializer only fires for
    // the top-level `err` key. (LOGGER-SEC-001..004)
    if (value instanceof Error) {
      return serializeErrorSafely(value, ctx) as unknown as T;
    }
    // Only deep-walk PLAIN objects (and arrays, handled above). Other class
    // instances — Date, Buffer, Map, Set, RegExp, a raw IncomingMessage, TypeORM
    // entities — are handed to pino's serializer untouched. Rebuilding them from
    // Object.keys() corrupts them (Date -> {}, Buffer -> a byte-index blob) and,
    // for a raw request object, deep-clones Node internals on every log line.
    //
    // Tradeoff: a non-Error class instance carrying a sensitive OWN field (e.g. a
    // raw TypeORM entity row with a `token`/`apiKey` column) still passes through
    // UNREDACTED. Contract: callers must log secrets only inside plain-object meta
    // fields (or an Error's own props), never embedded in an arbitrary class
    // instance. NOTE the check below is realm-sensitive: a plain object created in
    // ANOTHER realm (node:vm, some deserializers) has a different
    // `Object.prototype` identity and rides this class-instance passthrough
    // unredacted — same LIMIT 2 contract, so don't log cross-realm objects
    // carrying secrets (roulette L3).
    const proto = Object.getPrototypeOf(value as object);
    if (proto !== Object.prototype && proto !== null) {
      return value;
    }
    const obj = value as object;
    // A shared (non-cyclic) subtree already walked on another reference path:
    // reuse the memoized output. Walking each distinct object once turns the
    // former O(2^paths) DAG blow-up into O(nodes) (LOGGER-PERF-002). Checked
    // before the cycle test so a diamond isn't misread as a cycle.
    if (ctx.memo.has(obj)) return ctx.memo.get(obj) as T;
    // Depth/node caps: fail safe instead of throwing RangeError out of the log
    // call on pathologically deep/large meta (LOGGER-PERF-001).
    if (ctx.depth >= MAX_REDACT_DEPTH) return marker(ctx, TRUNCATED_DEPTH);
    // Cycle hit (the object is an ancestor of itself, still on the stack): return
    // a marker, NOT the raw object — emitting the original would bypass redaction
    // of its sensitive keys.
    if (ctx.seen.has(obj)) return marker(ctx, CIRCULAR);
    if (ctx.nodes.n++ >= MAX_REDACT_NODES) return marker(ctx, TRUNCATED_NODES);
    ctx.seen.add(obj);
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    const childCtx: RedactCtx = { ...ctx, depth: ctx.depth + 1 };
    const markersBefore = ctx.markers.n;
    // NOTE (logger-01-F7): we rebuild plain objects from Object.keys(), so
    // symbol-keyed and non-enumerable own properties are dropped from the log
    // output. Harmless for JSON-ish meta (string, enumerable keys); documented as
    // LIMIT 3 in the README. Use Reflect.ownKeys here only if symbol fidelity is
    // ever required — not recommended for a log formatter.
    for (const key of Object.keys(source)) {
      // A live Error (including one at a nested `err` key) is scrubbed by the
      // Error branch above when redactDeep recurses into it — there is NO
      // key-based exemption here. Exempting a nested `err` would leak an
      // AxiosError's config.headers, since pino's `err` serializer only reaches
      // the TOP-LEVEL `err` key. A plain object at `err` is redacted like any
      // other key (LOGGER-1).
      if (isSensitiveKey(key)) {
        out[key] = REDACTED;
      } else if (ctx.nodes.n++ >= MAX_REDACT_NODES) {
        // Per-key budget: every field consumes a node so a single very wide
        // object is bounded too, not only container counts (roulette L1).
        out[key] = marker(ctx, TRUNCATED_NODES);
      } else {
        // A throwing accessor (getter / Proxy get trap) on caller meta must not
        // throw out of the caller's log call (roulette L2).
        try {
          out[key] = redactDeep(source[key], childCtx);
        } catch {
          out[key] = marker(ctx, THREW_ON_ACCESS);
        }
      }
    }
    // Pop from the stack, then memoize — MARKER-FREE output only — so future
    // reference paths to this exact object reuse it instead of re-walking. A
    // walk that emitted [Circular]/[Truncated…]/[Threw…] is path-dependent and
    // must not be served to other paths (roulette M1).
    ctx.seen.delete(obj);
    if (ctx.markers.n === markersBefore) ctx.memo.set(obj, out);
    return out as unknown as T;
  }
  return value;
}

/**
 * True for AxiosError-shaped errors — the trigger for the structural credential
 * scrub (url sanitize, config.data/request drop, non-plain response.data drop).
 *
 * Fail closed (LOGGER-SEC-008): an error that carries BOTH `config` and
 * `response` is axios-shaped and gets scrubbed REGARDLESS of the `isAxiosError`
 * flag. A retry/wrapper library can clone an axios error and reset the flag to
 * false; trusting it to opt OUT of scrubbing is a credential-leak fail-open. The
 * scrub only drops/redacts credential-shaped fields, so scrubbing a structurally
 * axios-shaped non-axios error costs at most a little diagnostic detail — never a
 * leak. Requiring BOTH config and response avoids false-positiving a plain error
 * that merely happens to carry a `config` property.
 */
function isAxiosLikeError(err: unknown): err is Error & {
  isAxiosError?: boolean;
  config?: Record<string, unknown>;
  response?: Record<string, unknown>;
} {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as Record<string, unknown>;
  if (e.isAxiosError === true) return true;
  return 'config' in e && 'response' in e; // structural — flag-independent
}

/**
 * Query-parameter names that carry credentials in a request URL. `key`, `sig`,
 * `signature`, `hapikey`, `auth` are query-only (deliberately NOT in
 * SENSITIVE_KEYS, which would over-redact a `key` object field); the rest reuse
 * the credential-key vocabulary. Compared via normalizeKey. (LOGGER-SEC-009/010)
 */
const CREDENTIAL_QUERY_PARAMS: ReadonlySet<string> = new Set(
  [
    'key', 'sig', 'signature', 'auth', 'hapikey',
    'apikey', 'api_key', 'apisecret',
    'access_token', 'accesstoken', 'refresh_token', 'id_token', 'token',
    'session_token', 'sessiontoken',
    'password', 'secret', 'client_secret',
    'x-amz-signature', 'x-goog-api-key',
  ].map(normalizeKey),
);

function isCredentialQueryParam(name: string): boolean {
  return isSensitiveKey(name) || CREDENTIAL_QUERY_PARAMS.has(normalizeKey(name));
}

/**
 * Redact credentials embedded in a request URL before it is logged
 * (LOGGER-SEC-009/010). Many vendor APIs authenticate via the query string
 * (`?api_key=`, `?key=`, `?sig=`, presigned `X-Amz-Signature`) or via URL
 * userinfo (`https://user:pass@host`); config.url was previously kept verbatim.
 *
 * - userinfo (`user:pass@`) is always stripped.
 * - query params whose name is credential-shaped are redacted; benign params
 *   (page, limit, grant_type…) are kept for diagnostics.
 * - relative URLs are parsed against a synthetic origin and re-emitted without
 *   it; a fully unparseable URL has everything from the first `?` dropped.
 *
 * Path-embedded secrets (e.g. a Slack incoming-webhook URL where the path IS the
 * credential) are NOT generically detectable and are out of scope here — origin
 * and path are kept for diagnostics.
 */
function sanitizeUrl(url: string): string {
  let parsed: URL | undefined;
  let relative = false;
  try {
    parsed = new URL(url);
  } catch {
    try {
      parsed = new URL(url, 'http://url.invalid');
      relative = true;
    } catch {
      parsed = undefined;
    }
  }
  if (!parsed) {
    const q = url.indexOf('?');
    return q === -1 ? url : `${url.slice(0, q)}?${REDACTED}`;
  }
  parsed.username = '';
  parsed.password = '';
  for (const name of [...parsed.searchParams.keys()]) {
    if (isCredentialQueryParam(name)) parsed.searchParams.set(name, REDACTED);
  }
  return relative ? `${parsed.pathname}${parsed.search}${parsed.hash}` : parsed.toString();
}

/** What ioredis puts into the error of a refused command. */
function isRedisCommand(value: unknown): value is { name: string } {
  return typeof value === 'object' && value !== null && 'args' in value && 'name' in value && typeof value.name === 'string';
}

/** Whether an error is one of TypeORM's: it carries the query with its bind parameters. */
function isQueryError(err: Record<string, unknown>): boolean {
  return typeof err.query === 'string' && typeof err.parameters === 'object' && err.parameters !== null;
}

/** Whether an error comes from a Postgres server, or is TypeORM's copy of such a one. */
function isPostgresError(err: Record<string, unknown>): boolean {
  return typeof err.severity === 'string' && typeof err.detail === 'string';
}

/**
 * Postgres quotes the values of the row in `detail`: `Key (email)=(a@b.c) already
 * exists.` and `Failing row contains (1, a@b.c, …).` The columns stay, the values go.
 */
function redactRowValues(detail: string): string {
  return detail.replace(/=\(.*\)/s, `=(${REDACTED})`).replace(/^(Failing row contains) \(.*\)/s, `$1 (${REDACTED})`);
}

/** An error of another realm or of a library's own class: no `Error`, but no plain data either. */
function isForeignError(value: unknown): value is Error {
  return typeof value === 'object' && value !== null && !isPlainObjectOrArray(value) && 'message' in value && typeof value.message === 'string';
}

/** True only for a plain object (Object.prototype / null proto) or an array. */
function isPlainObjectOrArray(value: unknown): boolean {
  if (Array.isArray(value)) return true;
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Scrub the credential-bearing internals of an AxiosError before serialization.
 *
 * `pino.stdSerializers.err` enumerates every own-property, which on an
 * AxiosError copies `config.headers.Authorization`/`Cookie`, the request
 * `config.data` body, and `response.data` (OAuth token-exchange responses carry
 * `access_token`/`refresh_token`/`client_secret`). It also copies the
 * `request` (a ClientRequest whose `_header` carries the outgoing Authorization
 * line), which is dropped entirely. The request URL/method and the response
 * status are safe and kept for diagnostics.
 */
function scrubAxiosError(err: Error & {
  config?: Record<string, unknown>;
  response?: Record<string, unknown>;
}, ctx: RedactCtx = newRedactCtx()): Record<string, unknown> {
  const base = pino.stdSerializers.err(err as NodeJS.ErrnoException) as Record<string, unknown>;

  // Drop the raw config/response that stdSerializers eagerly copied...
  delete base.config;
  delete base.response;
  // stdSerializers.err also eagerly copies `request` (a ClientRequest whose
  // `_header` can include Authorization) — drop it; the safe diagnostics live
  // on the config/response projections below. (M2)
  delete base.request;

  // ...and replace them with a safe, diagnostic-only projection.
  const config = err.config;
  if (config && typeof config === 'object') {
    const safeConfig: Record<string, unknown> = {};
    // config.url can carry credentials in the query string or userinfo — sanitize
    // rather than keep verbatim (LOGGER-SEC-009/010).
    if (typeof config.url === 'string') safeConfig.url = sanitizeUrl(config.url);
    if (typeof config.method === 'string') safeConfig.method = config.method;
    // Headers: normalize to a plain dict FIRST so redactDeep actually walks it.
    // On a real axios 1.x error, config.headers is an AxiosHeaders class instance
    // (prototype !== Object.prototype), which causes redactDeep to return the
    // object untouched — leaking Authorization / Cookie / x-api-key verbatim
    // (logger-01-F1). Spreading extracts all own-enumerable properties into a
    // new plain object that redactDeep will walk. Then explicitly redact every
    // credential-bearing header value by case-insensitive name as the primary
    // defense; redactDeep on the plain dict is the deep-redaction backstop for
    // any remaining sensitive fields.
    if (config.headers && typeof config.headers === 'object') {
      // Spread to plain dict (handles AxiosHeaders and any other class instance).
      const plainHeaders: Record<string, unknown> = { ...(config.headers as Record<string, unknown>) };
      // Explicit credential-header redaction — primary defense. Uses the unified
      // sensitive-key test (separator/case-insensitive), so every credential
      // header name (Authorization, x-api-key, x-auth-token, x-goog-api-key, …)
      // is replaced with [REDACTED] here even before redactDeep's backstop walk.
      for (const key of Object.keys(plainHeaders)) {
        if (isSensitiveKey(key)) {
          plainHeaders[key] = REDACTED;
        }
      }
      // Deep-walk the plain dict as a backstop for any other sensitive fields.
      safeConfig.headers = redactDeep(plainHeaders, ctx);
    }
    // config.data is the request body — may carry client_secret/credentials. Drop it.
    base.config = safeConfig;
  }

  const response = err.response;
  if (response && typeof response === 'object') {
    // response.headers, response.config, and response.request are intentionally
    // excluded: they may carry Set-Cookie / Authorization from the vendor response
    // and add no diagnostic value beyond what the request config already provides.
    const safeResponse: Record<string, unknown> = {};
    if ('status' in response) safeResponse.status = response.status;
    if ('statusText' in response) safeResponse.statusText = response.statusText;
    // response.data carries access_token/refresh_token on OAuth failures — scrub it.
    if ('data' in response) {
      const data = response.data;
      // Only a PLAIN object/array body can be key-walked and redacted. A raw
      // string body (non-JSON responseType), a Buffer/TypedArray (responseType
      // 'arraybuffer'), a stream, or any class instance can embed tokens but
      // can't be key-walked — and redactDeep would short-circuit a class instance
      // and emit its bytes verbatim (e.g. {type:Buffer,data:[…]}). Drop all of
      // those to [REDACTED] (LOGGER-SEC-011, LOGGER-BUG-002). A redacted plain
      // body is then size-bounded outside dev (logger-01-F6).
      if (typeof data === 'string') {
        safeResponse.data = REDACTED;
      } else if (data !== null && typeof data === 'object' && !isPlainObjectOrArray(data)) {
        safeResponse.data = REDACTED;
      } else {
        safeResponse.data = boundResponseData(redactDeep(data, ctx));
      }
    }
    base.response = safeResponse;
  }

  return base;
}

/**
 * Turn ANY Error into a fully-redacted plain-object projection.
 *
 * This is the single safe-error entry point, called from BOTH the top-level
 * `err` serializer AND redactDeep (for Errors at any other position). It closes
 * the gap that pino's `err` serializer applies only to the TOP-LEVEL `err` key,
 * so an AxiosError logged anywhere else — under a different key, nested, or
 * wrapped inside another Error / AggregateError — would otherwise be
 * JSON-stringified with `config.headers` (Authorization/Cookie) and
 * `response.data` (OAuth tokens) intact (LOGGER-SEC-001..004).
 *
 * It does three things beyond the previous top-level-only behavior:
 *  1. AxiosError-shaped errors are scrubbed via `scrubAxiosError` (safe
 *     config/response projections) regardless of where they appear.
 *  2. Nested Errors — a wrapper's error-valued own property (e.g.
 *     `originalError`) and `AggregateError.errors` — are re-serialized through
 *     THIS function, so a nested AxiosError is scrubbed instead of dumped raw by
 *     pino-std-serializers (which copies its config/headers verbatim).
 *  3. Credential-shaped own properties on any Error (e.g.
 *     `Object.assign(new Error(), { token })`) are redacted — the serializer
 *     output is no longer emitted un-redacted.
 *
 * The caller-owned Error is never mutated: scrubbing happens on the serializer's
 * plain-object output (and, for nested errors, on fresh projections). A shared
 * WeakSet guards against cycles (AxiosError's config/request graph is circular).
 */
function serializeErrorSafely(value: unknown, ctx: RedactCtx = newRedactCtx()): unknown {
  if (!(value instanceof Error)) {
    // Not an Error (e.g. the top-level `err` serializer running on an
    // already-redacted non-Error value). Nothing error-specific to do.
    return value;
  }
  return projectError(value, ctx);
}

function projectError(err: Error, ctx: RedactCtx): unknown {
  // Depth guard: a pathologically deep wrapped-error chain must not overflow the
  // stack out of the log call (LOGGER-PERF-001).
  if (ctx.depth >= MAX_REDACT_DEPTH) return { type: err.name, message: marker(ctx, TRUNCATED_DEPTH) };
  if (ctx.seen.has(err)) return { type: err.name, message: marker(ctx, CIRCULAR) };
  ctx.seen.add(err);
  // Nested errors and own-property walks recurse one level deeper so the depth
  // cap actually bounds an error chain / wrapped graph.
  const childCtx: RedactCtx = { ...ctx, depth: ctx.depth + 1 };

  const isAxios = isAxiosLikeError(err);
  // scrubAxiosError already emits SAFE, redacted config/response projections. The
  // non-Axios path is spread into a PLAIN object so the loop below can rewrite it
  // (pino-std-serializers returns a non-plain `pinoErrProto` object; its
  // non-enumerable `raw` back-reference to the live error is dropped by the
  // spread and never emitted).
  const serialized: Record<string, unknown> = isAxios
    ? scrubAxiosError(err, childCtx)
    : { ...(pino.stdSerializers.err(err as NodeJS.ErrnoException) as Record<string, unknown>) };

  const live = err as unknown as Record<string, unknown>;

  for (const key of Object.keys(serialized)) {
    // Identity fields kept verbatim; `stack` is length-capped at the end.
    if (key === 'type' || key === 'message' || key === 'stack') continue;
    // The Axios scrub already produced redacted, diagnostic-only projections.
    if (isAxios && (key === 'config' || key === 'response')) continue;

    // pino-std-serializers maps `AggregateError.errors` → `aggregateErrors` via
    // its RAW serializer (leaking any nested AxiosError). Re-derive from the LIVE
    // array so each entry is scrubbed.
    if (key === 'aggregateErrors' && Array.isArray(live.errors)) {
      serialized[key] = (live.errors as unknown[]).map((e) =>
        e instanceof Error ? serializeErrorSafely(e, childCtx) : redactDeep(e, childCtx),
      );
      continue;
    }

    const liveVal = live[key];
    if (key === 'command' && isRedisCommand(liveVal)) {
      // ioredis adds the refused command with all it was given: of AUTH that is the
      // password, of a write the data (logger-920-01).
      serialized[key] = { name: liveVal.name };
    } else if (key === 'parameters' && isQueryError(live)) {
      // Bind parameters have no names to go by, and hold password hashes and personal data (logger-002-02).
      serialized[key] = `[${Object.keys(liveVal as object).length} parameters]`;
    } else if (key === 'detail' && isPostgresError(live)) {
      serialized[key] = redactRowValues(liveVal as string);
    } else if (liveVal instanceof Error || isForeignError(liveVal)) {
      // A wrapper/own Error property (e.g. `originalError`) whose raw config the
      // std serializer copied verbatim — scrub it instead.
      serialized[key] = projectError(liveVal, childCtx);
    } else if (isSensitiveKey(key)) {
      // Credential-shaped own property attached to the Error.
      serialized[key] = REDACTED;
    } else {
      // The live value, not the serializer's: that one turns anything with a `message`,
      // such as the body of an answer, into a class instance, which redactDeep leaves
      // as it is, with its credentials (logger-002-01).
      serialized[key] = redactDeep(liveVal, childCtx);
    }
  }

  if (typeof serialized.stack === 'string') {
    serialized.stack = capStack(serialized.stack);
  }
  ctx.seen.delete(err);
  return serialized;
}

/**
 * Coerce a log message to a string without collapsing objects to "[object
 * Object]". A STRING message is passed through verbatim (LIMIT 1 — message
 * strings are never scrubbed). But an OBJECT message (the pino-vs-NestJS
 * arg-order trap: `logger.info({ accessToken }, 'msg')`) is credential-redacted
 * before JSON.stringify, so a mis-ordered call can't leak secrets into `msg`
 * (LOGGER-SEC-012/013). Class instances (incl. Error) keep their prior behavior.
 */
/**
 * Shallow-copy caller meta without letting a throwing accessor (getter / Proxy
 * trap) throw out of the log call (roulette L2). An object spread (`{...meta}`)
 * invokes every getter eagerly, so entry points must copy through this instead.
 * Nested throwing accessors are handled by redactDeep's per-key guard.
 */
function safeShallowCopy(source: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let keys: string[];
  try {
    keys = Object.keys(source);
  } catch {
    // A Proxy whose ownKeys trap throws: drop the meta rather than the log line.
    return { meta: THREW_ON_ACCESS };
  }
  for (const key of keys) {
    try {
      out[key] = source[key];
    } catch {
      out[key] = THREW_ON_ACCESS;
    }
  }
  return out;
}

/**
 * pino structural / base-binding keys that caller meta must never override
 * (roulette types.ts M1). `service` is the per-line routing identity from
 * `base`; `level`/`time`/`msg`/`pid`/`hostname` are structural fields pino
 * emits itself. pino writes base bindings first and per-call bindings after,
 * so a duplicate key survives serialization and JSON.parse downstream resolves
 * it to the CALLER's value — silently spoofing the line's identity. Colliding
 * keys are renamed to `meta_<key>` so the data still lands, without the
 * collision. `context` (documented per-call binding) and `err` (Error
 * promotion contract) are deliberately NOT reserved.
 */
const RESERVED_BINDING_KEYS: readonly string[] = ['service', 'level', 'time', 'msg', 'pid', 'hostname'];

/** Rename reserved structural keys in place (callers pass a fresh copy). */
function renameReservedKeys(meta: Record<string, unknown>): Record<string, unknown> {
  for (const key of RESERVED_BINDING_KEYS) {
    if (key in meta) {
      meta[`meta_${key}`] = meta[key];
      delete meta[key];
    }
  }
  return meta;
}

function messageToString(message: unknown): string {
  if (typeof message === 'string') return message;
  if (message instanceof Error) return message.message;
  if (message !== null && typeof message === 'object') {
    // Deep-redact PLAIN objects/arrays before stringifying; a class instance is
    // left as-is (consistent with LIMIT 2 — redactDeep short-circuits it anyway).
    const safe = redactDeep(message);
    try { return JSON.stringify(safe); } catch { return String(safe); }
  }
  return String(message);
}

/**
 * Decide whether to attach the pino-pretty transport.
 *
 * Pretty output is a local-dev convenience only. It uses a pino worker-thread
 * transport, which (a) is pure overhead in production and (b) cannot be resolved
 * under a jest ESM VM sandbox — constructing a logger with pretty enabled there
 * throws `unable to determine transport target for "pino-pretty"`, failing every
 * spec that boots a real provider graph. So the default is OFF in both
 * production AND any test run (NODE_ENV==='test', or a jest worker is active).
 * An explicit `pretty` option always wins, and a custom `destination` stream
 * disables pretty regardless (pino cannot pipe a transport to an arbitrary
 * stream).
 *
 * Returns `true` only when `NODE_ENV` is `'development'` or unset (i.e. a
 * local dev box), and no jest worker is active. `staging`, `ci`, or any other
 * non-development value all return `false` — matching the stack-trace-cap
 * `isDev` logic at the err serializer (LOGGER-3).
 *
 * Exported for direct unit testing of the decision — the worker transport itself
 * cannot be exercised under a consumer's ESM sandbox, so the decision is the
 * thing tests must lock in. @internal
 */
export function shouldUsePretty(options: Pick<KFLoggerOptions, 'destination' | 'pretty'>): boolean {
  if (options.destination) return false;
  if (options.pretty !== undefined) return options.pretty;
  const env = process.env.NODE_ENV;
  const inTest = env === 'test' || process.env.JEST_WORKER_ID !== undefined;
  const isDev = env === 'development' || env === undefined;
  return isDev && !inTest;
}

function buildPino(options: KFLoggerOptions): PinoLogger {
  const isProd = process.env.NODE_ENV === 'production';
  const usePretty = shouldUsePretty(options);
  const level: KFLogLevel = options.level ?? (isProd ? 'info' : 'debug');

  const pinoOptions: LoggerOptions = {
    level,
    base: { service: options.service },
    formatters: {
      level: (label: string) => ({ level: label }),
      // Recursive credential redaction on every log object — censors
      // credential-shaped keys at the top level, at arbitrary nesting depth, and
      // inside arrays (logger.md HIGH-1, MED-L2). This is the single redaction
      // source of truth.
      //
      // A live top-level `err` Error is the ONLY value left un-redacted here: it
      // is handed to the dedicated `err` serializer, which pino runs AFTER this
      // hook and ONLY for the top-level `err` key. Every OTHER value — including
      // Errors under any other key, and a NESTED `err` — is redacted here (via
      // redactDeep's Error branch), since pino's serializers never reach them
      // (LOGGER-SEC-001..004). The rest of the object goes through the full
      // redactDeep walk so top-level credential-shaped KEYS are censored too.
      log: (obj: Record<string, unknown>) => {
        // Belt-and-braces: redaction must NEVER throw out of the caller's log
        // call (roulette L2). On an unexpected throw the meta is DROPPED (never
        // emitted raw — that would bypass redaction) and replaced with a stub.
        try {
          if (obj.err instanceof Error) {
            const { err, ...rest } = obj;
            const redacted = redactDeep(rest);
            redacted.err = err; // leave the live Error for the `err` serializer
            return redacted;
          }
          return redactDeep(obj);
        } catch {
          return { redactionFailure: '[Threw during redaction — meta dropped]' };
        }
      },
    },
    serializers: {
      // The top-level `err` key. serializeErrorSafely scrubs AxiosError
      // credentials, redacts credential-shaped own properties, recurses into
      // wrapped/aggregate nested errors, and caps the stack (logger.md HIGH-2,
      // LOGGER-SEC-001..004). The SAME function handles Errors at every other
      // position via redactDeep, so scrubbing is consistent regardless of where
      // an AxiosError is logged.
      err: (err: NodeJS.ErrnoException) => serializeErrorSafely(err),
    },
  };

  if (usePretty) {
    pinoOptions.transport = {
      target: 'pino-pretty',
      options: {
        colorize: true,
        messageFormat: '{service}/{context} {msg}',
        ignore: 'pid,hostname,service,context',
      },
    };
    return pino(pinoOptions);
  }

  return options.destination ? pino(pinoOptions, options.destination) : pino(pinoOptions);
}

export class KFLogger implements LoggerService {
  /** The service name bound to every log line. */
  readonly service: string;

  // Private pino instance — exposed via static factory for child loggers.
  private readonly _pino: PinoLogger;

  constructor(options: KFLoggerOptions, _pinoOverride?: PinoLogger) {
    // Fail fast at boot: `service` is the sole required field and the routing
    // identity every log line is filtered on — an empty value would silently
    // defeat service-level filtering fleet-wide (roulette types.ts L4).
    if (typeof options.service !== 'string' || options.service.trim() === '') {
      throw new Error('KFLogger requires a non-empty `service` name');
    }
    this.service = options.service;
    this._pino = _pinoOverride ?? buildPino(options);
  }

  /** Internal factory used by child() to bind a pre-built pino instance. */
  private static _fromPino(service: string, pinoInstance: PinoLogger): KFLogger {
    return new KFLogger({ service }, pinoInstance);
  }

  // ─── helpers ────────────────────────────────────────────────────────────────

  private _resolve(contextOrMeta?: string | LogContext): { context?: string; meta: Record<string, unknown> } {
    if (typeof contextOrMeta === 'string') return { context: contextOrMeta, meta: {} };
    return { context: undefined, meta: (contextOrMeta ?? {}) as Record<string, unknown> };
  }

  private _bindings(context?: string, meta?: Record<string, unknown>): Record<string, unknown> {
    const out = renameReservedKeys(safeShallowCopy(meta ?? {}));
    if (context) out.context = context;
    return out;
  }

  /**
   * Shared body for the non-error levels (log/warn/debug/verbose/fatal).
   *
   * - LOGGER-PERF-003/004: short-circuit on a suppressed level BEFORE doing any
   *   binding allocation or message serialization, so a disabled `debug`/`verbose`
   *   on a hot path costs ~nothing (preserving pino's native disabled-level cost).
   * - LOGGER-XUX-003 / LOGGER-BUG-004: an Error in the meta slot is promoted to
   *   the `err` field (routed through the scrubbing serializer), NOT spread as
   *   bindings — spreading a class instance drops the non-enumerable message/stack
   *   (silent data loss) and leaks an AxiosError's enumerable config.headers.
   */
  private _emit(
    level: 'info' | 'warn' | 'debug' | 'trace' | 'fatal',
    message: unknown,
    contextOrMeta?: string | LogContext | Error,
    nestContext?: string,
  ): void {
    if (!this._pino.isLevelEnabled(level)) return;
    if (contextOrMeta instanceof Error) {
      // Keep the NestJS bound-logger context on the Error branch too — the
      // non-error branch below applies it, and dropping it here silently lost
      // the logger name on every `warn(msg, err, 'Ctx')` call (roulette L4).
      this._pino[level](this._bindings(nestContext, { err: contextOrMeta }), messageToString(message));
      return;
    }
    const { context, meta } = this._resolve(contextOrMeta);
    this._pino[level](this._bindings(context ?? nestContext, meta), messageToString(message));
  }

  /** NOTE: redaction is key-based on structured fields only — never put secrets in the message string. */
  // ─── LoggerService interface ─────────────────────────────────────────────────
  //
  // The optional 3rd `nestContext` arg captures the bound logger name that
  // NestJS's `Logger` instance appends when the caller passes a LogContext
  // object instead of a context string. Example: `new Logger('Foo').log(msg, { x })`
  // forwards as `loggerService.log(msg, { x }, 'Foo')`. Without this arg, the
  // bound 'Foo' would be silently dropped.

  log(message: unknown, contextOrMeta?: string | LogContext, nestContext?: string): void {
    this._emit('info', message, contextOrMeta, nestContext);
  }

  info(message: unknown, contextOrMeta?: string | LogContext, nestContext?: string): void {
    this.log(message, contextOrMeta, nestContext);
  }

  warn(message: unknown, contextOrMeta?: string | LogContext, nestContext?: string): void {
    this._emit('warn', message, contextOrMeta, nestContext);
  }

  /**
   * Log at error level.
   *
   * Signatures:
   *   error(msg)
   *   error(msg, 'stackString')            — NestJS compat: a string 2nd arg is
   *                                          the stack trace, stored as `stack`
   *                                          (NestJS's error(msg, stack, context))
   *   error(msg, 'stackString', 'Context') — full NestJS app.useLogger forward
   *   error(msg, err: Error)               — Error auto-serialized to err field
   *   error(msg, err: Error, { orgId })    — Error + extra context
   *   error(msg, { err, orgId })           — Error embedded in LogContext
   *   error(err: Error)                    — bare Error → promoted to err field
   *
   * logger-01-F4: when the FIRST arg is an Error and no explicit error/meta arg
   * follows, promote it to the `err` field so the stack and (scrubbed) Axios
   * diagnostics survive. svc calls `logger.error(err)` directly on real error
   * paths (eval-svc-proxy, token-svc-client); without this the err serializer
   * never runs and only the bare `.message` string is logged.
   */
  error(
    message: unknown,
    errorOrMeta?: Error | string | LogContext,
    contextOrMeta?: string | LogContext,
  ): void {
    // LOGGER-PERF-003/004: nothing to do if error level is suppressed.
    if (!this._pino.isLevelEnabled('error')) return;

    const { context, meta } = this._resolve(contextOrMeta);
    let extra: Record<string, unknown> = this._bindings(context, meta);

    if (errorOrMeta instanceof Error) {
      extra = { ...extra, err: errorOrMeta };
    } else if (typeof errorOrMeta === 'string') {
      // NestJS passes stack trace string as second arg — keep it as 'stack'.
      // This top-level key bypasses the err serializer, so apply the same
      // env-gated 5000-char cap here (logger-01-F5).
      if (errorOrMeta) extra = { ...extra, stack: capStack(errorOrMeta) };
    } else if (errorOrMeta && typeof errorOrMeta === 'object') {
      extra = { ...extra, ...renameReservedKeys(safeShallowCopy(errorOrMeta as Record<string, unknown>)) };
    }

    // LOGGER-BUG-005 (extends logger-01-F4): promote a first-arg Error to `err`
    // whenever `err` isn't already set — bare `error(err)`, `error(err, {meta})`,
    // and `error(err, 'Ctx')` all keep the stack + scrubbed Axios diagnostics.
    // messageToString(message) below still emits the Error's `.message` as `msg`.
    if (message instanceof Error && !('err' in extra)) {
      extra = { ...extra, err: message };
    }

    this._pino.error(extra, messageToString(message));
  }

  debug(message: unknown, contextOrMeta?: string | LogContext, nestContext?: string): void {
    this._emit('debug', message, contextOrMeta, nestContext);
  }

  /** Maps to pino's 'trace' level. */
  verbose(message: unknown, contextOrMeta?: string | LogContext, nestContext?: string): void {
    this._emit('trace', message, contextOrMeta, nestContext);
  }

  fatal(message: unknown, contextOrMeta?: string | LogContext, nestContext?: string): void {
    this._emit('fatal', message, contextOrMeta, nestContext);
  }

  /**
   * Returns a new KFLogger with the given context fields pre-bound to every call.
   * Useful for per-request loggers: `const reqLog = logger.child({ correlationId, orgId })`.
   */
  child(boundContext: LogContext): KFLogger {
    // Redact the bound context BEFORE pino freezes it: pino serializes child
    // bindings at creation time, ahead of the formatters.log hook, so an
    // un-redacted secret here would leak in cleartext on every line. (HIGH-2)
    // Fresh copy before renameReservedKeys: redactDeep returns the SAME ref for
    // a non-plain input (LIMIT 2), and the caller's object must not be mutated.
    const safe = renameReservedKeys({ ...redactDeep(boundContext as Record<string, unknown>) });
    return KFLogger._fromPino(this.service, this._pino.child(safe));
  }

  /**
   * Called by NestJS to set which log levels are active.
   * Maps the NestJS LogLevel array to pino's single-level threshold.
   * The minimum (most verbose) enabled level wins.
   *
   * NOTE: `'log'` maps to pino's `'info'` threshold (see NESTJS_TO_PINO).
   * `setLogLevels(['log'])` alone suppresses `verbose` and `debug` output.
   *
   * An EMPTY array honours the NestJS contract "no levels enabled" by setting
   * pino to `'silent'` (suppresses every call) — NOT the `'info'` fallback used
   * below, which would keep info/warn/error/fatal flowing. The empty-array
   * silence is distinct from a non-empty array whose entries all fail to map
   * (e.g. a typo or a future NestJS level with no NESTJS_TO_PINO entry): that
   * defensively falls back to `'info'` rather than silencing on a mistake.
   */
  setLogLevels(levels: LogLevel[]): void {
    if (levels.length === 0) {
      this._pino.level = 'silent';
      return;
    }
    const pinoLevels = levels.map(l => NESTJS_TO_PINO[l]).filter(Boolean) as KFLogLevel[];
    const minLevel = LEVEL_ORDER.find(l => pinoLevels.includes(l)) ?? 'info';
    this._pino.level = minLevel;
  }
}
