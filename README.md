<h1 align="center">@kineticflux/logger</h1>

<p align="center">
  Structured pino-backed logger for Kinetic Flux NestJS services, with deep credential redaction.
</p>

<p align="center">
  <a href="https://github.com/redbricksoftware/kineticflux-logger/blob/main/package.json"><img src="https://img.shields.io/github/package-json/v/redbricksoftware/kineticflux-logger?color=0ea5e9&label=version" alt="Version" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-22c55e" alt="License: MIT" /></a>
  <a href="https://github.com/redbricksoftware/kineticflux-logger/actions/workflows/ci.yml"><img src="https://github.com/redbricksoftware/kineticflux-logger/actions/workflows/ci.yml/badge.svg?branch=main" alt="Build Status" /></a>
  <a href="https://github.com/sponsors/redbricksoftware"><img src="https://img.shields.io/badge/Sponsor-GitHub%20Sponsors-ea4aaa?logo=githubsponsors&logoColor=white" alt="Sponsor RedBrick Software" /></a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/NestJS-LoggerService-E0234E?logo=nestjs&logoColor=white" alt="NestJS LoggerService" />
  <img src="https://img.shields.io/badge/TypeScript-6-3178C6?logo=typescript&logoColor=white" alt="TypeScript 6" />
  <img src="https://img.shields.io/badge/pino-10-687634?logo=pino&logoColor=white" alt="pino 10" />
  <img src="https://img.shields.io/badge/module-Native%20ESM-6366f1" alt="Native ESM" />
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#entry-points">Entry Points</a> ·
  <a href="#defaults">Defaults</a> ·
  <a href="#redaction-contract">Redaction</a> ·
  <a href="#license">License</a>
</p>

Structured pino-backed logger for kineticflux NestJS services. Implements the NestJS `LoggerService` interface, adds deep credential redaction, and ships a silent test double.

---

## Install

```
npm install github:redbricksoftware/kineticflux-logger
```

> **IMPORTANT — pino-pretty peer dep.**
> The logger keeps `pino-pretty` as its own `devDependency` only (not a runtime dep — security). Every consuming service that runs `start:dev` **must add its own `pino-pretty` devDependency**, or the process crashes at boot with:
> ```
> unable to determine transport target for "pino-pretty"
> ```
> Add to your service:
> ```
> npm install --save-dev pino-pretty
> ```
> `svc`, `token-svc`, and `sse-gateway` all carry it. Verify when adding a new consumer.

---

## Entry points

### 1. `createLogger` — standalone factory

Use in bootstrap scripts, startup assertions, or any context where NestJS DI is not available.

```ts
import { createLogger } from '@kineticflux/logger';

const logger = createLogger({ service: 'svc' });
logger.info('Server starting');
```

### 2. `KFLoggerModule.forRoot` — NestJS global provider

Import once in `AppModule`. `KFLogger` is then injectable in every feature module.

```ts
// app.module.ts
import { KFLoggerModule } from '@kineticflux/logger';

@Module({
  imports: [KFLoggerModule.forRoot({ service: 'svc' })],
})
export class AppModule {}
```

```ts
// main.ts — wire as the NestJS framework logger
const app = await NestFactory.create(AppModule, { bufferLogs: true });
app.useLogger(app.get(KFLogger));
```

### 3. `@kineticflux/logger/testing` — silent test double

`KFLoggerMock` is a `LoggerService`-compatible class that emits no console output and records every call in `mock.calls` for assertion.

```ts
import { KFLoggerMock } from '@kineticflux/logger/testing';

// In a test module:
{ provide: KFLogger, useValue: new KFLoggerMock() }

// Assertions:
expect(mock.calls[0]).toEqual({ level: 'error', message: 'oops', meta: ... });
mock.reset(); // clear between test cases
```

A string 2nd arg is recorded as `context`; an object 2nd arg is recorded as `meta` (the two shapes are mutually exclusive) — so assert on `context` for the NestJS string-context pattern, `meta` otherwise.

---

## NestJS-barrel contract (M4)

The root barrel (`@kineticflux/logger`) re-exports `KFLoggerModule`, whose `@Module` decorator imports `@nestjs/common` **at runtime**. Consequently:

- **Importing `@kineticflux/logger` requires `@nestjs/common` installed** in the consuming service.
- The `optional: true` flag in `peerDependenciesMeta` means "pin your own `@nestjs/common` version" — it does NOT mean the barrel works in a Nest-free environment. There is no Nest-free entry point today.
- Non-NestJS consumers (scripts, plain Node processes) must use `createLogger` directly and avoid importing `KFLoggerModule`.

---

## Defaults

| Setting | Dev (`NODE_ENV` unset or `development`) | Production (`NODE_ENV=production`) |
|---|---|---|
| Log level | `debug` | `info` |
| Pretty output | **ON** (pino-pretty worker thread) | **OFF** |
| Pretty in tests | **OFF** (`NODE_ENV=test` or `JEST_WORKER_ID` set) | — |
| Stack-trace length † | Full (uncapped) | Capped at 5000 chars |

† The stack-trace cap AND pretty output key on the SAME dev classification — active only when `NODE_ENV` is unset or `development`; every other env (`production`, `staging`, `test`, `ci`) caps stacks at 5000 chars and disables pretty. The log LEVEL is the looser axis: it keys on production-vs-not, so `staging`/`ci` get `debug` but still cap stacks and disable pretty.

**Overrides:**
- Pass `level` in options to override the level default.
- Pass `pretty: true/false` to override the pretty default in either direction.
- Pass a custom `destination` stream (e.g. for test output capture) — this always disables pretty, regardless of the `pretty` flag.

Pretty output is determined by `shouldUsePretty(options)`:
1. `destination` set → `false`.
2. `options.pretty` explicitly set → uses that value.
3. Otherwise → `true` only when `NODE_ENV` is `development` or unset, AND `JEST_WORKER_ID` is unset. Every other value (`production`, `staging`, `ci`, `test`) → `false`.

---

## Redaction contract

`KFLogger` performs deep, key-based redaction on every structured log object via a `redactDeep` formatter that runs inside pino's `formatters.log` hook. This is the single redaction source of truth.

### Redacted keys

The following keys are replaced with `[REDACTED]` at **any depth**, inside objects
and arrays — in call meta AND in `child()` bindings. Matching is
**separator- and case-insensitive**: `-`, `_`, `.`, and whitespace are stripped
and the key is lowercased before comparison, so `private_key`, `privateKey`,
`private-key`, `private.key`, and `private key` all match the same entry (no
camel/snake/kebab/dot/space twin can drift):

```
authorization   password        token           secret
apiKey          api_key         cookie          set-cookie
clientSecret    client_secret   refreshToken    refresh_token
accessToken     access_token    signingSecret   privateKey
sessionToken    registrationToken               proxy-authorization
x-api-key       x-amz-security-token            x-functions-key
credentials     passwd          pwd
idToken         authToken       apiSecret       webhookSecret
bearerToken     secretValue     pollingSecret
```

**Compound names — normalized-suffix rule.** In addition to the exact set above, a
key whose normalized form **ends with** an unambiguous credential-noun tail is
redacted, so vendor/purpose-prefixed compounds are covered without listing every
variant:

```
…apiKey   …apiSecret   …clientSecret   …webhookSecret   …signingSecret
…accessToken   …refreshToken   …idToken   …bearerToken   …sessionToken
…privateKey   …password   …passwd
```

So `anthropicApiKey`, `openaiApiKey`, `geminiApiKey`, `alertWebhookSecret`,
`billingWebhookSecret`, `dbPassword`, etc. are all redacted. The **bare** nouns
`token`, `secret`, and `key` are deliberately **not** suffix tails — they would
over-redact benign keys like `maxTokens`, `publicKey`, or `monkey`; such
bare/ambiguous names match only via the exact set (which is why `secretValue` and
`pollingSecret`, whose tails are the ambiguous nouns, are listed there explicitly).

The always-credential HTTP **header** names (`authorization`, `cookie`,
`set-cookie`, `x-api-key`, `x-auth-token`, `x-goog-api-key`, `api-key`,
`authentication`, `proxy-authorization`) are a strict **subset** of this set, so
a headers dict carrying any of them is redacted from ordinary plain-object meta,
not only inside the `AxiosError` header projection.

### AxiosError scrubbing

`AxiosError`-shaped errors are scrubbed before serialization. Detection **fails closed**: any error carrying `isAxiosError: true`, OR structurally carrying **both** a `config` and a `response` (even if `isAxiosError` is explicitly `false` — a wrapper/retry library may have reset the flag), is scrubbed.
- `config.headers` — credential header names deleted, then deep-redacted.
- `config.url` — **sanitized**: userinfo (`user:pass@host`) stripped and credential-shaped query parameters (`?api_key=`, `?key=`, `?sig=`, presigned `X-Amz-Signature`, …) redacted; origin, path, and benign params kept for diagnostics. (Path-embedded secrets, e.g. Slack webhook URLs, are not generically detectable and are kept.)
- `config.data` (request body) — dropped entirely.
- `response.data` — **only a plain object/array body** is deep-redacted (and, outside local dev, truncated to a `[response.data truncated: N chars]` marker above 8000 chars). A raw string body, a `Buffer`/`TypedArray` (`responseType: 'arraybuffer'`), a stream, or any class instance is replaced with `[REDACTED]` — it can embed tokens but can't be key-walked.
- `request` (`ClientRequest` whose `_header` carries `Authorization`) — dropped entirely.
- `config.method`, `response.status`, `response.statusText` — kept for diagnostics.

This scrub applies wherever the error appears in the log object — not only at the top-level `err` key. An `AxiosError` logged under any other key (`{ error: err }`, `{ cause: err }`), nested (`{ ctx: { err } }`, `{ results: [{ err }] }`), or wrapped inside another `Error` (an error-valued own property such as `originalError`, or an `AggregateError`'s `errors`) is scrubbed the same way. Credential-shaped own properties attached to any `Error` (e.g. `Object.assign(new Error(), { token })`) are redacted too. (An error passed via `new Error(msg, { cause })` is safe because its message/stack are folded in as strings; the `cause`'s own `config` is never emitted.)

### Redis errors

ioredis adds the refused command to its error (`err.command`), with all its arguments: of `AUTH` that is the password, of a write the data. Only the name of the command is logged, wherever the error appears.

TypeORM adds the query and its bind parameters to a `QueryFailedError`. The query is logged, of the parameters only their number: they have no names to redact by, and hold password hashes and personal data.

Databases quote the data of a refused row in their errors. Only what is known to hold no value is logged, in any language of the server:

- **Postgres:** of `detail`, `hint` and `where` the words before the first value, and the columns of `Key (a, b)=(…)`. `internalQuery` is redacted. `code`, `constraint`, `table`, `column`, `schema` and `routine` stay.
- **MySQL (mysql2):** of `sql` and `sqlMessage` the words before the first value, and the name of the key of a duplicate.
- **MongoDB:** the field names of `keyValue`, and `index` and `code` of each write error.

The `message` and the first line of the `stack` are cut where these servers are known to quote a value (`invalid input syntax for type uuid: [REDACTED]`). **They can still hold one**: a message that a function of the database raises, or one that you build yourself (``new Error(`failed: ${err.message}`)``), is logged as it is. See LIMIT 1. Log the error itself, not its message.

### Limits — what is NOT redacted

**LIMIT 1 — message strings.** Redaction is key-based on structured fields only. Secrets embedded in a **string** message are **never scrubbed**:

```ts
// BAD — token appears in cleartext in the log output
logger.error(`OAuth failed, token=${accessToken}`);

// GOOD — token is in a structured field and gets redacted
logger.error('OAuth failed', { accessToken });
```

An **object** passed in the message slot (the pino-vs-NestJS arg-order trap,
`logger.info({ accessToken }, 'msg')`) IS deep-redacted before it is
JSON-stringified into `msg` — a mis-ordered call cannot leak credential-shaped
fields. Only literal string messages fall under LIMIT 1.

**Error as the meta arg is promoted, not spread.** An `Error` passed as the
second argument to `warn`/`log`/`debug`/`verbose`/`fatal` (or `error`) is routed
to the scrubbing `err` serializer rather than spread as bindings — so an
`AxiosError`'s headers are never leaked and a plain `Error`'s message/stack are
never silently dropped.

**LIMIT 2 — class instances.** `redactDeep` only walks plain objects (`Object.prototype` or null prototype) and arrays. A class instance — `Date`, `Buffer`, a raw TypeORM entity, a Node `IncomingMessage` — is passed through to pino **untouched**. The plain-object check is **realm-sensitive**: an object built in another realm (`node:vm`, some deserializers) has a different `Object.prototype` identity and rides this same passthrough, so don't log cross-realm objects carrying secrets. A sensitive own-field embedded in a class instance (e.g. a TypeORM entity row with a `token` or `apiKey` column) is **NOT redacted**. **`Error` (and `AxiosError`) is the one exception**: an `Error` at any position is routed through the safe error serializer (AxiosError credential scrub + credential-shaped own-property redaction), so you may log errors directly.

```ts
// BAD — entity is a class instance; its `apiKey` field passes through unredacted
logger.info('Loaded connector', { entity: rawTypeOrmEntity });

// GOOD — extract only the safe fields you need
logger.info('Loaded connector', { connectorId: entity.id, vendor: entity.vendor });
```

**LIMIT 3 — symbol-keyed / non-enumerable fields.** `redactDeep` rebuilds each plain object from `Object.keys()`, so **symbol-keyed and non-enumerable own properties are dropped** from any plain-object meta that passes through the formatter. This is harmless for typical JSON-ish meta (which has only string, enumerable keys), but a caller relying on a symbol-keyed field appearing in logs will not see it. Pass log fields as ordinary string-keyed, enumerable properties.

**The bare key `key` is intentionally not in the redaction set** — it is too generic and would clobber legitimate structured fields.

---

## Child loggers

Bind per-request context fields to every log call made through a child logger:

```ts
const reqLog = logger.child({ correlationId, orgId });
reqLog.info('Processing request'); // → { service, correlationId, orgId, msg }
```

The `LogContext` type accepts `correlationId`, `userId`, `orgId`, and arbitrary extra fields. Child bindings are redacted at creation time, before pino freezes them — so a secret bound to a child logger is scrubbed on every line it produces.

---

## ESM + source-only distribution

- `"type": "module"`, `moduleResolution: nodenext` — native ESM throughout.
- Distributed **source-only**: `prepare` runs `tsc` on install, writing output to `dist/`. The `dist/` directory is gitignored and is NOT committed to the repository (unlike `@kineticflux/shared-dto`, which ships a committed `dist/`).
- Consuming services import the built output via the two package `exports` subpaths: `.` (root) and `./testing`.

## Contributing

Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). Please report security problems privately, as described in [SECURITY.md](SECURITY.md).

## License

[MIT](./LICENSE)
