# @nakshatra6350/api-diff

[![npm version](https://img.shields.io/npm/v/@nakshatra6350/api-diff)](https://www.npmjs.com/package/@nakshatra6350/api-diff)
[![npm downloads](https://img.shields.io/npm/dw/@nakshatra6350/api-diff)](https://www.npmjs.com/package/@nakshatra6350/api-diff)
[![license](https://img.shields.io/npm/l/@nakshatra6350/api-diff)](https://github.com/nakshatra6350/api-diff/blob/main/LICENSE)
[![CI](https://github.com/nakshatra6350/api-diff/actions/workflows/ci.yml/badge.svg)](https://github.com/nakshatra6350/api-diff/actions)

> Catch API contract drift before your users do.

## The problem

Your backend changes a response shape. Your frontend breaks silently. TypeScript types go stale. Nobody notices until production — when users start seeing blank screens, broken tables, or silent failures.

`api-diff` intercepts every `fetch` call at runtime and compares the actual response against a schema you define once. When the shape drifts, it tells you immediately — in dev, in tests, or silently in production while you collect the data.

---

## Install

```bash
npm install @nakshatra6350/api-diff
```

---

## Quick start

```ts
import { init, defineSchema } from '@nakshatra6350/api-diff';

// Step 1 — define what you expect from each endpoint
defineSchema('/api/users', {
  id:    { type: 'string' },
  name:  { type: 'string' },
  email: { type: 'string' },
  role:  { type: 'string', required: false },
});

// Step 2 — start intercepting all fetch calls
init('warn');

// That's it. Every fetch to /api/users is now contract-checked.
```

When your API returns a shape that doesn't match, you'll see this immediately:

```
[api-diff] Contract drift on /api/users (142ms):
  🔴 BREAKING  email: expected string, got missing
  🔴 BREAKING  id: expected string, got number
```

---

## Modes

| Mode | Behaviour | Best used in |
|------|-----------|--------------|
| `warn` | `console.warn` on every drift | Development |
| `throw` | Throws an `Error` on first drift | Tests / CI |
| `silent` | No output — use with `onDrift` | Production |
| `learn` | Checks nothing — records response shapes for [`exportSchemas()`](#learn-mode) | Writing your first schemas |

```ts
init('warn');    // development
init('throw');   // tests
init('silent');  // production
init('learn');   // generate schemas from real traffic
```

In `warn` and `silent` mode the check runs alongside your app: `fetch` hands the response back as soon as it arrives, and the body is checked while your code reads it. `throw` mode waits for the check, because it has to reject the `fetch`. In tests that use `warn` or `silent`, call `await flush()` before asserting on `onDrift`. See [`flush()`](#flush).

---

## Learn mode

Rather not write schemas by hand? Run your app, or your test suite, in learn mode, use it for a while, then export what api-diff saw:

```ts
import { init, exportSchemas } from '@nakshatra6350/api-diff';

init('learn');

// …click around, or run your tests…

console.log(exportSchemas({ format: 'code' }));
```

```ts
// GET /api/users/:id 2xx — 14 responses
defineSchema('/api/users/:id', {
  id: { type: 'number' },
  name: { type: 'string' },
  bio: { type: ['string', 'null'] },
  avatar: { type: 'string', required: false },
  roles: { type: 'array', items: { name: { type: 'string' } } },
}, { method: 'GET', status: '2xx' });

// GET /api/users/:id 404 — 2 responses
defineSchema('/api/users/:id', { message: { type: 'string' } }, { method: 'GET', status: 404 });
```

How responses are turned into schemas:

- **Endpoints.** Path segments that look like IDs (numbers, UUIDs, Mongo ObjectIds) become `:id`, so `/api/users/7` and `/api/users/42` are learned together. A URL that matches a pattern you already defined is filed under that pattern.
- **Methods and statuses.** Each method is learned separately. All 2xx responses are merged into one schema, and each other status gets its own.
- **Fields.** A field missing from some responses gets `required: false`. A field that was sometimes `null` gets `['string', 'null']`. Objects keyed only by IDs become `additionalProperties` maps. An object only ever seen empty is left unchecked inside.
- **Arrays.** Every item of every array is merged into `items`.

Learned schemas only describe what was seen. Review them before pasting: a field seen only as `null` is typed `'null'`, and `enum`s are never guessed.

`exportSchemas()` without options returns the same thing as data — `{ url, method, status, samples, schema }[]` — for writing to a file or comparing over time. `clearLearned()` starts over. Learn mode doesn't hold up responses, so call `await flush()` before exporting in a test. The Axios adapter learns too, with `createAxiosAdapter(axios, { mode: 'learn' })`.

---

## Wildcard URL matching

Define one schema that covers all dynamic route segments — no need to register every individual ID.

```ts
// matches /api/users/123, /api/users/abc, /api/users/any-id
defineSchema('/api/users/:id', {
  id:    { type: 'string' },
  name:  { type: 'string' },
  email: { type: 'string' },
});

// * also works as a wildcard segment
defineSchema('/api/users/*', {
  id:   { type: 'string' },
  name: { type: 'string' },
});

// deeply nested dynamic routes
defineSchema('/api/orgs/:orgId/members/:memberId', {
  id:   { type: 'string' },
  role: { type: 'string' },
});
```

Query strings are automatically stripped before matching — `/api/users/123?include=posts` matches `/api/users/:id` cleanly.

Full URLs are matched by their path, so a schema registered as `/api/users` also covers `fetch('https://api.example.com/api/users?page=2')`, `URL` objects, and `Request` objects.

---

## Method and status

The same URL often returns different shapes for different methods, and error responses rarely look like success responses. Pass `method` and/or `status` as the third argument:

```ts
// GET returns the user, POST returns only the new id
defineSchema('/api/users', userSchema, { method: 'GET' });
defineSchema('/api/users', { id: { type: 'string' } }, { method: 'POST' });

// 404s have their own body
defineSchema('/api/users/:id', userSchema);
defineSchema('/api/users/:id', {
  message: { type: 'string' },
  code:    { type: 'string' },
}, { status: 404 });

// a status class, or a list
defineSchema('/api/orders/:id', errorSchema, { status: ['4xx', '5xx'] });
```

- `method` takes one method or a list, in any case (`'post'` and `'POST'` are the same).
- `status` takes a code (`404`), a class (`'2xx'`, `'4xx'`, `'5xx'`), or a list of either.
- A schema without `status` covers every status, including error responses. A schema with `status` only covers those statuses: `{ status: '2xx' }` leaves error responses unchecked.
- When several schemas match, the most specific one wins: url + method + status, then url + status, then url + method, then url alone. If two are equally specific, the one defined first wins.
- Defining the same url with the same `method` and `status` again replaces the earlier schema.

---

## Strict mode

By default, `api-diff` only checks fields you defined in the schema. Strict mode also flags fields the backend added that weren't in your schema — catching API changes in both directions.

```ts
init({ mode: 'warn', strict: true });
```

If your backend silently adds a new field:

```
[api-diff] Contract drift on /api/users (98ms):
  🟢 INFO      newInternalField: expected not in schema, got string
```

Turn it on or off for one endpoint. The endpoint's value wins over the global one:

```ts
init({ mode: 'warn' });                                     // strict off everywhere…
defineSchema('/api/payments', paymentSchema, { strict: true }); // …except here
```

---

## Ignore list

Skip fields entirely. An ignored field is not type-checked, not reported when missing, not looked into, and not reported by strict mode. Use it for timestamps, Mongo internals, or anything you don't want to validate.

### Ignore everywhere (bare field name)

```ts
init({
  mode: 'warn',
  strict: true,
  ignore: ['__v', 'updatedAt', 'internalMeta'],
});
```

`__v` is ignored whether it appears at root, inside a nested object, or inside every array item.

### Ignore only at root level

```ts
init({
  mode: 'warn',
  strict: true,
  ignore: ['root.createdOnDate'],
});
```

`createdOnDate` is ignored at the top level of the response but still flagged if it appears inside nested objects or array items.

### Ignore only inside array items

```ts
init({
  mode: 'warn',
  strict: true,
  ignore: ['users[*].createdOnDate'],
});
```

`createdOnDate` is ignored inside every item of the `users` array but still flagged if it appears at root or in other nested objects.

### Ignore at a specific nested path

```ts
init({
  mode: 'warn',
  strict: true,
  ignore: ['meta.debug'],
});
```

Only ignores `debug` when it appears inside the `meta` object.

### Combining patterns

```ts
init({
  mode: 'warn',
  strict: true,
  ignore: [
    '__v',                       // everywhere
    'root.createdOnDate',        // root only
    'users[*].createdOnDate',    // inside users array items only
    'meta.debug',                // inside meta object only
  ],
});
```

### Per endpoint

An endpoint's `ignore` list replaces the global one for that endpoint, so repeat any global entries you still want there:

```ts
init({ mode: 'warn', strict: true, ignore: ['__v'] });
defineSchema('/api/audit', auditSchema, { ignore: ['__v', 'payload'] });
```

---

## onDrift callback

React to drift in your own way — send it to Sentry, analytics, a Slack webhook, or your own backend.

```ts
init({
  mode: 'warn',
  onDrift: (url, drifts) => {
    // url    — the endpoint that drifted
    // drifts — array of DriftItem with field, expected, received, severity, driftSeverity, responseTime

    // send to Sentry
    Sentry.captureMessage('API contract drift', {
      extra: { url, drifts }
    });

    // or your own analytics
    analytics.track('api_drift', { url, drifts });
  }
});
```

A third argument says which request the drift came from:

```ts
init({
  mode: 'warn',
  onDrift: (url, drifts, context) => {
    context.method;        // 'GET'
    context.status;        // 404
    context.pattern;       // '/api/users/:id' — the defineSchema() pattern that matched
    context.responseTime;  // 142
    context.slow;          // true when maxResponseTime was exceeded
    context.suppressed;    // repeats held back by `dedupe` since the last report
  }
});
```

Combine with `silent` mode in production to collect drift data without any console output. See [Production reporting](#production-reporting).

---

## Drift severity

Every `DriftItem` carries a `driftSeverity` that says how bad the drift is, and the console output is labelled with it.

| `driftSeverity` | When | Label |
|-----------------|------|-------|
| `breaking` | A required field is missing, or a field has the wrong type | 🔴 BREAKING |
| `warning` | A field is present but `null` where a type was expected, or has a value its `enum` doesn't list | 🟡 WARNING |
| `info` | An unexpected field caught by strict mode | 🟢 INFO |

```
[api-diff] Contract drift on /api/users (142ms):
  🔴 BREAKING  email: expected string, got missing
  🟡 WARNING   bio: expected string, got null
  🟢 INFO      newField: expected not in schema, got string
```

Use it to decide what is worth alerting on:

```ts
init({
  mode: 'silent',
  strict: true,
  onDrift: (url, drifts) => {
    const breaking = drifts.filter(d => d.driftSeverity === 'breaking');
    if (breaking.length > 0) {
      Sentry.captureMessage('Breaking API drift', { extra: { url, breaking } });
    }
  }
});
```

---

## Response time tracking

Every drift report includes the response time as a **raw number in milliseconds** — no unit appended so you can use it directly in calculations.

```ts
init({
  mode: 'warn',
  onDrift: (url, drifts) => {
    const ms = drifts[0].responseTime;         // e.g. 1842
    const seconds = ms / 1000;                 // e.g. 1.842
    const isSlow = ms > 2000;                  // boolean check

    console.log(`${url} responded in ${ms}ms`);
  }
});
```

The console output also shows response time automatically:

```
[api-diff] Contract drift on /api/users/123 (1842ms):
  🔴 BREAKING  email: expected string, got missing
```

---

## Max response time

Warn when an endpoint is slow — even if the schema is fine. Useful for catching performance regressions alongside contract changes.

```ts
init({
  mode: 'warn',
  maxResponseTime: 2000, // warn if response takes longer than 2000ms
});
```

When breached:

```
[api-diff] Slow response on /api/users — 2843ms exceeded maxResponseTime of 2000ms
```

Slow + drifting produces both messages. Works with `onDrift` too — the callback fires with the drift items and `responseTime` attached.

---

## Enabled flag

Toggle the interceptor without calling `restore()` — useful for disabling in production conditionally.

```ts
init({
  mode: 'warn',
  enabled: process.env.NODE_ENV !== 'production',
});
```

When `enabled: false`, the interceptor is not installed and `globalThis.fetch` is left untouched.

---

## Production reporting

In production, every user hits the same drifted endpoint again and again. Three options keep that affordable and readable:

```ts
import { init, createReporter } from '@nakshatra6350/api-diff';

init({
  mode: 'silent',
  sampleRate: 0.1,      // check 10% of matching responses
  dedupe: 60_000,       // report the same drift at most once a minute
  onDrift: createReporter({ endpoint: '/internal/drift' }),
});
```

### `sampleRate`

The fraction of matching responses to check, from `0` to `1`. Responses that aren't sampled are not cloned or read at all.

### `dedupe`

A window in milliseconds. The same drift on the same endpoint, method and status is reported once per window. When it is reported again, `context.suppressed` says how many times it was held back in between, and the console line says so too:

```
[api-diff] Contract drift on /api/users (88ms, 41 more like it held back):
  🔴 BREAKING  email: expected string, got missing
```

`sampleRate` and `dedupe` are not applied in `throw` mode, so tests always check every response and always throw.

### `createReporter(options)`

Returns an `onDrift` callback that batches reports and sends them to your endpoint as a `POST` with a body of `{ events: DriftEvent[] }`. Each event has the `url`, the `drifts`, every field of the context, and a `timestamp`.

| Option | Default | |
|--------|---------|---|
| `endpoint` | — | Where to send reports |
| `batchSize` | `20` | Send once this many reports are queued |
| `flushInterval` | `10000` | Send queued reports at most this many ms after the first one |
| `maxQueue` | `100` | Reports kept while waiting; the oldest are dropped beyond this |

- Reports go out with `navigator.sendBeacon`, which still delivers while the page is closing. Queued reports are also sent when the page is hidden or closed.
- A same-origin endpoint receives `application/json`. A cross-origin endpoint receives the same JSON as `text/plain`, because browsers refuse other content types in a cross-origin beacon.
- Where there is no `sendBeacon` (Node, SSR), or the beacon is refused, it falls back to `fetch` with `keepalive`.
- The reporter's own requests bypass api-diff, so they are never checked or learned. A failed send is dropped quietly.
- `reporter.flush()` sends right away. `reporter.stop()` sends what's queued and stops listening for the page closing.

To keep your own handling as well, call the reporter from your callback:

```ts
const report = createReporter({ endpoint: '/internal/drift' });

init({
  mode: 'silent',
  onDrift: (url, drifts, context) => {
    if (drifts.some(d => d.driftSeverity === 'breaking')) Sentry.captureMessage(`API drift on ${context.pattern}`);
    report(url, drifts, context);
  },
});
```

---

## Axios adapter

Using Axios instead of `fetch`? Attach api-diff to an Axios instance through the `/axios` subpath. Schemas are shared with the main entry, so `defineSchema()` works the same way.

```ts
import axios from 'axios';
import { defineSchema } from '@nakshatra6350/api-diff';
import { createAxiosAdapter } from '@nakshatra6350/api-diff/axios';

defineSchema('/api/users/:id', {
  id:   { type: 'string' },
  name: { type: 'string' },
});

// attach to an existing instance
createAxiosAdapter(axios, { mode: 'warn', strict: true });

// or use the returned instance
const client = createAxiosAdapter(axios.create({ baseURL: '/api' }), { mode: 'warn' });
```

It accepts the same options as `init()` — `mode`, `strict`, `ignore`, `maxResponseTime`, `enabled`, `onDrift`, `sampleRate`, `dedupe` — and you do not need to call `init()` when you only use Axios. Each instance has its own `dedupe` memory. Axios is an optional peer dependency; nothing is installed unless you already use it.

Calling `createAxiosAdapter` again on the same instance updates its config instead of adding a second set of interceptors — the same way `init()` behaves for `fetch`. Pass `enabled: false` to turn checking off for an instance.

Only parsed JSON is inspected: data from `responseType: 'arraybuffer'`, `'blob'`, `'stream'` or `'text'` is skipped.

Responses Axios rejects (4xx/5xx by default) are checked too, using the same [status rules](#method-and-status) as `fetch`. The original `AxiosError` still rejects afterwards. In `throw` mode, an error body that drifts rejects with the drift `Error` instead, and the `AxiosError` is kept as its `cause`. Network errors that have no response pass straight through.

---

## Schema reference

### Supported types

| Type | Matches |
|------|---------|
| `string` | `typeof value === 'string'` |
| `number` | `typeof value === 'number'` |
| `boolean` | `typeof value === 'boolean'` |
| `object` | Plain objects — supports nested `fields` |
| `array` | `Array.isArray(value)` — supports `items` for item validation |
| `null` | `value === null` |

### Field options

```ts
defineSchema('/api/endpoint', {
  fieldName: {
    type: 'string',                 // one of the types above, or a list of them
    required: true,                 // optional — defaults to true
    enum: ['a', 'b'],               // optional — the only values allowed
    fields: { ... },                // optional — for objects: their fields
    items: { ... },                 // optional — for arrays: what every item looks like
    additionalProperties: { ... },  // optional — for objects used as maps: every other key's value
  }
});
```

### Nullable fields: a list of types

A value may be any of the listed types. This is how you write a field that can be `null`:

```ts
defineSchema('/api/users/:id', {
  nickname:  { type: ['string', 'null'] },
  deletedAt: { type: ['string', 'null'], required: false },
  address: {
    type: ['object', 'null'],
    fields: { city: { type: 'string' } },  // checked only when it is an object
  },
});
```

### `enum`

Lists the values a field may have. A value that has the right type but isn't listed is reported as a 🟡 WARNING:

```ts
defineSchema('/api/orders/:id', {
  status: { type: 'string', enum: ['pending', 'paid', 'shipped'] },
  // with null in the type list, null is accepted as well
  refund: { type: ['string', 'null'], enum: ['partial', 'full'] },
});
```

```
[api-diff] Contract drift on /api/orders/7 (88ms):
  🟡 WARNING   status: expected one of "pending" | "paid" | "shipped", got "cancelled"
```

### `items`

Either a field map (every item is an object with those fields) or a full node (for arrays of strings, numbers, nested arrays, nullable items…):

```ts
defineSchema('/api/posts', {
  authors: { type: 'array', items: { id: { type: 'string' } } },  // objects
  tags:    { type: 'array', items: { type: 'string' } },          // strings
  scores:  { type: 'array', items: { type: ['number', 'null'] } },
  grid:    { type: 'array', items: { type: 'array', items: { type: 'number' } } },
});
```

### `additionalProperties`: objects used as maps

For objects whose keys aren't known in advance, such as IDs, currency codes or dates. Every key not listed in `fields` must match:

```ts
defineSchema('/api/rates', {
  base:  { type: 'string' },
  rates: { type: 'object', additionalProperties: { type: 'number' } },
});
// { base: 'USD', rates: { EUR: 0.92, GBP: '0.79' } }
//   🔴 BREAKING  rates.GBP: expected number, got string
```

Keys covered by `additionalProperties` are never reported as unexpected by strict mode.

### The whole response as a node

The schema passed to `defineSchema` can be a node instead of a field map, for responses that aren't a plain object:

```ts
// a top-level array
defineSchema('/api/users', {
  type: 'array',
  items: { id: { type: 'string' }, name: { type: 'string' } },
});
//   🔴 BREAKING  [1].id: expected string, got number

// a response that may be null
defineSchema('/api/session', {
  type: ['object', 'null'],
  fields: { userId: { type: 'string' } },
});
```

How a schema is read: if its `type` is a string or a list of strings, it is a node. Otherwise it is a field map, where every value is an object. A field that happens to be called `type` therefore still works: `{ type: { type: 'string' } }` is a field map with one field.

### Schemas are checked when you define them

`defineSchema` throws a `TypeError` for a schema it can't use, so a typo fails at startup instead of silently reporting drift on every request:

```
TypeError: [api-diff] Invalid schema for /api/users: unknown type "strng" (at email)
TypeError: [api-diff] Invalid schema for /api/users: unknown key "nullable" — list the types instead, e.g. type: ['string', 'null'] (at bio)
```

In TypeScript, the same mistakes are compile errors.

---

## Examples

### Flat response

```ts
defineSchema('/api/profile', {
  id:        { type: 'string' },
  username:  { type: 'string' },
  followers: { type: 'number' },
  verified:  { type: 'boolean' },
  bio:       { type: 'string', required: false },
});
```

### Nested object

```ts
defineSchema('/api/loans', {
  loanId: { type: 'string' },
  amount: { type: 'number' },
  status: { type: 'string' },
  user: {
    type: 'object',
    fields: {
      id:    { type: 'string' },
      name:  { type: 'string' },
      email: { type: 'string' },
    }
  },
});
```

### Array with item validation

```ts
defineSchema('/api/users', {
  users: {
    type: 'array',
    items: {
      id:     { type: 'string' },
      name:   { type: 'string' },
      active: { type: 'boolean' },
    }
  }
});
```

If the second item in the array has a wrong type:

```
[api-diff] Contract drift on /api/users (67ms):
  🔴 BREAKING  users[1].id: expected string, got number
```

### Full production setup

```ts
import { init, defineSchema, createReporter } from '@nakshatra6350/api-diff';

defineSchema('/api/users/:id', {
  id:    { type: 'string' },
  name:  { type: 'string' },
  email: { type: 'string' },
  roles: {
    type: 'array',
    items: { name: { type: 'string' } }
  }
});

defineSchema('/api/loans/:id', {
  loanId: { type: 'string' },
  amount: { type: 'number' },
  status: { type: 'string' },
  user: {
    type: 'object',
    fields: {
      id:   { type: 'string' },
      name: { type: 'string' },
    }
  }
});

init({
  mode: 'silent',
  strict: true,
  maxResponseTime: 3000,
  sampleRate: 0.2,
  dedupe: 5 * 60_000,
  ignore: [
    '__v',
    'updatedAt',
    'root.requestId',
    'roles[*].internalCode',
  ],
  onDrift: createReporter({ endpoint: '/internal/drift-report' }),
});
```

### Test setup with throw mode

```ts
import { init, defineSchema, restore, clearRegistry } from '@nakshatra6350/api-diff';

beforeAll(() => {
  defineSchema('/api/users/:id', {
    id:   { type: 'string' },
    name: { type: 'string' },
  });
  init({ mode: 'throw', strict: true });
});

afterAll(() => {
  restore();
  clearRegistry();
});
```

In `warn` or `silent` mode, wait for the checks before asserting:

```ts
import { init, flush } from '@nakshatra6350/api-diff';

it('reports drift on /api/users', async () => {
  const onDrift = vi.fn();
  init({ mode: 'silent', onDrift });

  await fetch('/api/users');
  await flush();

  expect(onDrift).toHaveBeenCalled();
});
```

---

## API

### `defineSchema(url, schema, options?)`

Registers a contract for a URL pattern. Supports exact URLs, `:param` segments, and `*` wildcards. Throws a `TypeError` if the schema or options are invalid.

| Parameter | Type | Description |
|-----------|------|-------------|
| `url` | `string` | URL pattern — exact, `:param`, or `*` wildcard |
| `schema` | `ApiSchema` | A field map, or a node for responses that aren't a plain object |
| `options.method` | `string \| string[]` | Only for these methods, in any case |
| `options.status` | `number \| '2xx' \| … \| Array` | Only for these statuses or status classes |
| `options.strict` | `boolean` | Overrides the global `strict` for this endpoint |
| `options.ignore` | `string[]` | Replaces the global `ignore` list for this endpoint |

See [Method and status](#method-and-status) for which schema wins when several match.

### `init(config?)`

Installs the fetch interceptor globally. Call once at your app's entry point. Calling it again replaces the previous interceptor with the new config — `fetch` is never wrapped twice.

```ts
init('warn');  // simple

init({         // full config
  mode: 'warn',
  strict: false,
  ignore: [],
  maxResponseTime: undefined,
  enabled: true,
  onDrift: (url, drifts) => { ... }
});
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `mode` | `'warn' \| 'throw' \| 'silent'` | `'warn'` | What to do when drift is detected |
| `strict` | `boolean` | `false` | Also flag unexpected fields not in schema |
| `ignore` | `string[]` | `[]` | Fields to skip — bare name, `root.field`, `arr[*].field`, or exact path |
| `maxResponseTime` | `number` | `undefined` | Warn when response exceeds this value in ms |
| `enabled` | `boolean` | `true` | Set to `false` to skip interceptor entirely |
| `onDrift` | `(url, drifts, context) => void` | `undefined` | Callback fired on every drift or slow response event |
| `sampleRate` | `number` | `1` | Fraction of matching responses to check, `0`–`1` (not in `throw` mode) |
| `dedupe` | `number` | `undefined` | Report the same drift at most once per this many ms (not in `throw` mode) |

### `restore()`

Removes the fetch interceptor and restores the original `fetch`. Use in test teardown. Safe to call more than once, or without a prior `init()`.

### `isActive()`

Returns `true` while the interceptor is installed.

### `flush()`

Returns a promise that resolves once every request made so far has its response and has been checked. That includes requests still waiting for their response, and requests made while it waits. In `warn` and `silent` mode, `fetch` resolves before its check is done, so tests should `await flush()` before asserting on `onDrift` or the console. It resolves immediately when nothing is pending. A request that never completes, such as a long poll, keeps it waiting.

A background check that fails, for example because `onDrift` threw, is logged with `console.error` and is never an unhandled rejection.

### `clearRegistry()`

Clears all registered schemas. Use in test teardown alongside `restore()`.

### `exportSchemas(options?)`

Returns what [learn mode](#learn-mode) has recorded: `{ url, method, status, samples, schema }[]`, or, with `{ format: 'code' }`, a string of `defineSchema(...)` calls ready to paste.

### `clearLearned()`

Forgets everything learn mode has recorded.

### `createReporter(options)`

Returns an `onDrift` callback that batches reports and sends them to `options.endpoint`, plus `flush()` and `stop()` methods. See [Production reporting](#createreporteroptions).

### `schema(definition)`

Returns the schema unchanged, but keeps its literal types so [`InferSchema`](#types-from-schemas) can read them. TypeScript also checks the schema here, at the point where you write it.

---

## TypeScript support

Full TypeScript support ships with the package — no `@types` install needed.

```ts
import type {
  ApiSchema,      // FieldMap | SchemaNode — what defineSchema accepts
  SchemaNode,     // { type, required?, enum?, fields?, items?, additionalProperties? }
  FieldMap,       // { [field]: SchemaNode }
  SchemaField,    // alias of SchemaNode, kept from 0.x
  FieldType,
  EnumValue,
  SchemaOptions,  // { method?, status?, strict?, ignore? }
  StatusPattern,  // number | '1xx' | '2xx' | '3xx' | '4xx' | '5xx'
  DiffResult,
  DriftItem,
  DriftContext,   // the third onDrift argument
  DriftSeverity,
  DiffMode,
  InitConfig,
  OnDriftCallback,
  DriftEvent,     // what createReporter sends
  Reporter,
  ReporterOptions,
  LearnedSchema,
  InferSchema,
} from '@nakshatra6350/api-diff';

const handleDrift: OnDriftCallback = (url, drifts, context) => {
  drifts.forEach(d => {
    console.log(d.field);        // string
    console.log(d.expected);     // string
    console.log(d.received);     // string
    console.log(d.severity);     // 'missing' | 'type_mismatch' | 'enum_mismatch' | 'unexpected'
    console.log(d.driftSeverity); // 'breaking' | 'warning' | 'info'
    console.log(d.responseTime); // number (ms) | undefined
  });
};
```

### Types from schemas

Write the shape once and get both the runtime check and the TypeScript type:

```ts
import { schema, defineSchema, type InferSchema } from '@nakshatra6350/api-diff';

const user = schema({
  id:     { type: 'string' },
  bio:    { type: ['string', 'null'] },
  role:   { type: 'string', enum: ['admin', 'member'] },
  avatar: { type: 'string', required: false },
  tags:   { type: 'array', items: { type: 'string' } },
});

defineSchema('/api/users/:id', user);

type User = InferSchema<typeof user>;
// {
//   id: string;
//   bio: string | null;
//   role: 'admin' | 'member';
//   avatar?: string;
//   tags: string[];
// }

const res = await fetch('/api/users/7');
const data: User = await res.json();
```

`schema()` only keeps the literal types (`'string'` rather than `string`). A schema written with `as const` works with `InferSchema` too.

The type declarations need TypeScript 5.0 or later.

---

## How it works

1. `defineSchema()` checks the schema, then registers the URL pattern compiled to a regex — zero overhead per request
2. `init()` wraps `globalThis.fetch` with a thin interceptor
3. Every `fetch` call passes through. Once the response arrives, the most specific schema for its URL path, method and status is looked up; with none, the response is returned as is
4. Only JSON responses are inspected — `Content-Type` must be `application/json` or end in `+json`. `204` and `304` responses are skipped, as is anything over 1MB (with a warning) — checked against `Content-Length` first, then while reading, so chunked responses and compressed bodies are capped too. `4xx`/`5xx` responses are checked when a schema covers their status
5. The response is cloned and handed back to your app straight away (in `throw` mode, after the check). The clone is read and parsed alongside your app; `flush()` waits for these checks
6. The parsed data is deep-compared against the schema — types, enums, nested fields, every array item and every map value
7. In strict mode, the response is also checked for fields not present in the schema
8. The ignore list is evaluated using four matching strategies: bare name, `root.` prefix, `[*]` wildcard, and exact path. Ignored fields are skipped entirely
9. Response time is measured from just before the original fetch to when it resolves — attached as a raw number to every `DriftItem`
10. If `maxResponseTime` is set and breached, a separate warning fires even when the schema passes
11. The `onDrift` callback fires first, then the console output based on mode
12. The original response is returned untouched — your app continues to work normally

---

## Why not OpenAPI or Zod?

| Tool | When to use it |
|------|----------------|
| OpenAPI validators | You own the backend and can generate specs — heavy setup, needs backend cooperation |
| Zod | Compile-time + runtime validation wired into your data layer — great but requires active schema maintenance |
| **api-diff** | Runtime drift detection at the fetch layer — zero backend changes, 5-line setup, safety net under your types |

These are not competitors. Use Zod for domain validation and `api-diff` as an early warning system at the network boundary. When your Zod schemas go stale, `api-diff` still catches it.

---

## Changelog

### v1.0.0 (in progress)

Describing real APIs:
- ✨ Schemas for `method` and `status` — `defineSchema(url, schema, { method, status })`, with status classes like `'4xx'`; the most specific match wins
- ✨ Nullable fields with a list of types — `type: ['string', 'null']`
- ✨ `enum` — unknown values are reported as `enum_mismatch` (🟡 WARNING)
- ✨ Top-level arrays and other non-object responses — the schema can be a node
- ✨ `items` accepts a full node — arrays of strings, numbers, nested arrays
- ✨ `additionalProperties` — objects used as maps
- ✨ Per-endpoint `strict` and `ignore`, overriding the global ones
- ✨ `flush()` — waits for checks still running in the background
- ✨ Schemas are validated when defined, with errors that point at the field
- ✨ Axios adapter checks 4xx/5xx responses

Schemas without writing them:
- ✨ Learn mode — `init('learn')` records response shapes; `exportSchemas()` returns them as schemas or as `defineSchema` code
- ✨ `InferSchema<typeof schema>` and the `schema()` helper — the TypeScript type of a response, from the same schema that checks it

Production:
- ✨ `sampleRate` — check only a fraction of responses
- ✨ `dedupe` — report the same drift once per window, with a count of the repeats held back
- ✨ `onDrift(url, drifts, context)` — method, status, matched pattern, response time, slow flag, suppressed count
- ✨ `createReporter()` — batched reports over `sendBeacon`, falling back to `fetch`

Breaking changes, and what to do:
- **The type declarations need TypeScript 5.0 or later.**
- `OnDriftCallback` has a third parameter. Callbacks that take two still work; code that calls an `OnDriftCallback` itself must pass the context.
- **`warn` and `silent` no longer hold `fetch` until the body is checked.** Tests that assert on `onDrift` right after `await fetch()` need `await flush()` first. `throw` mode is unchanged.
- **`ignore` skips a field entirely.** It used to only hide strict-mode extras; now a listed field is also not type-checked or reported missing, and nothing under it is checked.
- **The Axios adapter checks rejected (4xx/5xx) responses.** A schema without `status` now checks error bodies, as it always did for `fetch`. Add `{ status: '2xx' }` to keep a schema to successful responses. In `throw` mode, a drifting error body rejects with the drift `Error`; the `AxiosError` is its `cause`.
- **Defining the same url (+ method + status) again replaces the earlier schema.** Before, the second definition was silently ignored.
- **`defineSchema` throws a `TypeError` for an invalid schema** — an unknown type, a missing `type`, or an unknown key such as `nullable`.
- An array response checked against a field map reports `root: expected object, got array` instead of every field missing.
- A JSON `null` body is checked instead of skipped.
- `DriftItem.severity` can be `'enum_mismatch'`.
- A field named like an `Object.prototype` member (`toString`, `constructor`) is no longer treated as present on every object.

### v0.5.1
- 🔧 TypeScript: CommonJS projects using `moduleResolution: node16` can import the package again (`require` now resolves to the `.d.cts` types)
- 🔧 Responses with no `Content-Length` (chunked) or one that undercounts (compressed) are now capped at 1MB while reading, instead of being buffered in full
- 🔧 Axios adapter skips non-JSON data — `arraybuffer`, `blob` and `stream` responses no longer report every field as missing
- 🔧 Axios adapter: calling `createAxiosAdapter` again on the same instance updates its config instead of reporting every drift twice
- 🔧 Strict mode reports unexpected `null` and array fields as `null` / `array` instead of `object`
- 🔧 Build output is cleaned on every build, so stale files are no longer published

### v0.5.0
- ✨ Drift severity — every `DriftItem` carries `driftSeverity` (`breaking`, `warning`, `info`), and console output is labelled 🔴 / 🟡 / 🟢
- ✨ Axios adapter — `createAxiosAdapter()` from `@nakshatra6350/api-diff/axios`, with Axios as an optional peer dependency
- 🔧 Package entry points fixed — `import` previously resolved to an outdated build

### v0.4.1
- 🔧 `init()` and `restore()` are safe to call repeatedly — calling `init()` twice no longer breaks `fetch`
- 🔧 Only JSON responses are inspected (`application/json` or `+json`); `204` and `304` are skipped; JSON `4xx`/`5xx` are still checked
- 🔧 Full URLs, `URL` objects and `Request` objects match path schemas like `/api/users`
- 🔧 The `*` wildcard now matches a path segment as documented
- 🔧 Responses whose `Content-Length` exceeds 1MB are skipped with a warning
- ✨ `isActive()` — returns whether the interceptor is installed

### v0.4.0
- ✨ Granular ignore patterns — bare field name (everywhere), `root.field` (root only), `arr[*].field` (array items only), exact path
- ✨ `maxResponseTime` — warn when an endpoint is slow, independent of schema drift
- ✨ `enabled` flag — toggle interceptor without calling `restore()`
- ✨ `responseTime` on `DriftItem` — raw number in ms, no unit string appended
- ✨ `clearRegistry()` — clear all registered schemas, useful in test teardown
- 🔧 Non-JSON responses now emit a `console.debug` in warn mode instead of silently skipping

### v0.3.0
- ✨ Wildcard URL matching — `:param` and `*` segment patterns for dynamic REST routes
- ✨ Strict mode — flag unexpected fields the backend added that aren't in your schema
- 🔧 Query strings stripped before URL pattern matching

### v0.2.0
- ✨ Array item validation — validate every item in an array response with exact index in error path
- ✨ `onDrift` callback — pipe drift events to Sentry, analytics, or your own endpoint
- ✨ `init()` now accepts a config object in addition to a mode string

### v0.1.0
- 🚀 Initial release — runtime fetch interception, deep schema diffing, three modes, full TypeScript support

---

## Contributing

Issues and PRs are welcome. Please open an issue first to discuss any large changes.

```bash
git clone https://github.com/nakshatra6350/api-diff.git
cd api-diff
npm install
npm test
```

---

## License

MIT © [Nakshatra](https://github.com/nakshatra6350)