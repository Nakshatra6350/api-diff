import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { init, restore, flush, defineSchema, clearRegistry } from '../src/index.js';
import type { ApiSchema } from '../src/index.js';
import { findSchema, getSchema } from '../src/schema.js';

const userSchema: ApiSchema = { id: { type: 'string' }, name: { type: 'string' } };
const errorSchema: ApiSchema = { error: { type: 'string' } };
const createdSchema: ApiSchema = { id: { type: 'string' } };

const realFetch = globalThis.fetch;

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
    ...init,
  });
}

// installs a mock as globalThis.fetch — always call BEFORE init()
function mockFetch(makeResponse: () => Response) {
  const mock = vi.fn(async (..._args: Parameters<typeof fetch>) => makeResponse());
  globalThis.fetch = mock as unknown as typeof fetch;
  return mock;
}

beforeEach(() => {
  restore();
  clearRegistry();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'debug').mockImplementation(() => {});
});

afterEach(() => {
  restore();
  clearRegistry();
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

// ── status ────────────────────────────────────────────────────

describe('status-specific schemas', () => {

  it('a status schema only applies to that status', () => {
    defineSchema('/api/users', errorSchema, { status: 404 });
    expect(getSchema('/api/users', 'GET', 404)).toBe(errorSchema);
    expect(getSchema('/api/users', 'GET', 200)).toBeUndefined();
  });

  it('matches status classes', () => {
    defineSchema('/api/users', errorSchema, { status: '4xx' });
    expect(getSchema('/api/users', 'GET', 400)).toBe(errorSchema);
    expect(getSchema('/api/users', 'GET', 422)).toBe(errorSchema);
    expect(getSchema('/api/users', 'GET', 500)).toBeUndefined();
  });

  it('matches a list of statuses', () => {
    defineSchema('/api/users', errorSchema, { status: [401, 403, '5xx'] });
    expect(getSchema('/api/users', 'GET', 401)).toBe(errorSchema);
    expect(getSchema('/api/users', 'GET', 403)).toBe(errorSchema);
    expect(getSchema('/api/users', 'GET', 503)).toBe(errorSchema);
    expect(getSchema('/api/users', 'GET', 404)).toBeUndefined();
  });

  it('a schema without status still covers error responses', () => {
    defineSchema('/api/users', userSchema);
    expect(getSchema('/api/users', 'GET', 500)).toBe(userSchema);
  });

  it('a status schema wins over a generic one, whichever was defined first', () => {
    defineSchema('/api/users', userSchema);
    defineSchema('/api/users', errorSchema, { status: '4xx' });
    expect(getSchema('/api/users', 'GET', 404)).toBe(errorSchema);
    expect(getSchema('/api/users', 'GET', 200)).toBe(userSchema);
  });

  it('checks a 404 body against its own schema through fetch', async () => {
    mockFetch(() => jsonResponse({ error: 404 }, { status: 404 }));
    const onDrift = vi.fn();
    defineSchema('/api/users/:id', userSchema);
    defineSchema('/api/users/:id', errorSchema, { status: 404 });
    init({ mode: 'silent', onDrift });

    await fetch('/api/users/7');
    await flush();

    expect(onDrift).toHaveBeenCalledTimes(1);
    expect(onDrift.mock.calls[0][1]).toEqual([
      expect.objectContaining({ field: 'error', expected: 'string', received: 'number' }),
    ]);
  });

  it('skips an error response when only a success schema with a status exists', async () => {
    mockFetch(() => jsonResponse({ error: 'nope' }, { status: 500 }));
    const onDrift = vi.fn();
    defineSchema('/api/users', userSchema, { status: 200 });
    init({ mode: 'silent', onDrift });

    await fetch('/api/users');
    await flush();

    expect(onDrift).not.toHaveBeenCalled();
  });

});

// ── method ────────────────────────────────────────────────────

describe('method-specific schemas', () => {

  it('matches the method case-insensitively', () => {
    defineSchema('/api/users', createdSchema, { method: 'post' });
    expect(getSchema('/api/users', 'POST')).toBe(createdSchema);
    expect(getSchema('/api/users', 'post')).toBe(createdSchema);
    expect(getSchema('/api/users', 'GET')).toBeUndefined();
  });

  it('matches a list of methods', () => {
    defineSchema('/api/users/:id', userSchema, { method: ['PUT', 'PATCH'] });
    expect(getSchema('/api/users/1', 'PATCH')).toBe(userSchema);
    expect(getSchema('/api/users/1', 'DELETE')).toBeUndefined();
  });

  it.each([
    ['init.method', () => fetch('/api/users', { method: 'post' })],
    ['a Request', () => fetch(new Request('https://x.test/api/users', { method: 'POST' }))],
  ])('reads the method from %s', async (_label, call) => {
    mockFetch(() => jsonResponse({}));
    const onDrift = vi.fn();
    defineSchema('/api/users', userSchema, { method: 'GET' });
    defineSchema('/api/users', createdSchema, { method: 'POST' });
    init({ mode: 'silent', onDrift });

    await call();
    await flush();

    expect(onDrift.mock.calls[0][1].map((d: { field: string }) => d.field)).toEqual(['id']);
  });

  it('init.method wins over the Request method', async () => {
    mockFetch(() => jsonResponse({}));
    const onDrift = vi.fn();
    defineSchema('/api/users', createdSchema, { method: 'POST' });
    init({ mode: 'silent', onDrift });

    await fetch(new Request('https://x.test/api/users', { method: 'POST' }), { method: 'GET' });
    await flush();

    expect(onDrift).not.toHaveBeenCalled();
  });

  it('defaults to GET', async () => {
    mockFetch(() => jsonResponse({}));
    const onDrift = vi.fn();
    defineSchema('/api/users', userSchema, { method: 'GET' });
    init({ mode: 'silent', onDrift });

    await fetch('/api/users');
    await flush();

    expect(onDrift).toHaveBeenCalledTimes(1);
  });

});

// ── precedence and re-defining ────────────────────────────────

describe('precedence', () => {

  const a: ApiSchema = { a: { type: 'string' } };
  const b: ApiSchema = { b: { type: 'string' } };
  const c: ApiSchema = { c: { type: 'string' } };
  const d: ApiSchema = { d: { type: 'string' } };

  it('url + method + status > url + status > url + method > url', () => {
    defineSchema('/api/users', a);
    defineSchema('/api/users', b, { method: 'GET' });
    defineSchema('/api/users', c, { status: 404 });
    defineSchema('/api/users', d, { method: 'GET', status: 404 });

    expect(getSchema('/api/users', 'GET', 404)).toBe(d);
    expect(getSchema('/api/users', 'POST', 404)).toBe(c);
    expect(getSchema('/api/users', 'GET', 200)).toBe(b);
    expect(getSchema('/api/users', 'POST', 200)).toBe(a);
  });

  it('ties go to the first defined', () => {
    defineSchema('/api/users/:id', a);
    defineSchema('/api/users/me', b);
    expect(getSchema('/api/users/me')).toBe(a);
  });

  it('defining the same url, method and status again replaces it', () => {
    defineSchema('/api/users', a);
    defineSchema('/api/users', b);
    expect(getSchema('/api/users')).toBe(b);
  });

  it('a replaced schema keeps its place in the order', () => {
    defineSchema('/api/users/:id', a);
    defineSchema('/api/users/me', b);
    defineSchema('/api/users/:id', c);
    expect(getSchema('/api/users/me')).toBe(c);
  });

  it('method and status lists count as the same key in any order or case', () => {
    defineSchema('/api/users', a, { method: ['get', 'POST'], status: [404, '5xx'] });
    defineSchema('/api/users', b, { method: ['post', 'GET'], status: ['5xx', 404] });
    expect(getSchema('/api/users', 'GET', 404)).toBe(b);
    expect(getSchema('/api/users', 'POST', 500)).toBe(b);
  });

  it('different methods or statuses do not replace each other', () => {
    defineSchema('/api/users', a, { method: 'GET' });
    defineSchema('/api/users', b, { method: 'POST' });
    expect(getSchema('/api/users', 'GET')).toBe(a);
    expect(getSchema('/api/users', 'POST')).toBe(b);
  });

  it('findSchema returns the per-endpoint options with the schema', () => {
    defineSchema('/api/users', a, { strict: true, ignore: ['__v'] });
    expect(findSchema('/api/users', 'GET', 200)).toMatchObject({
      schema: a,
      strict: true,
      ignore: ['__v'],
    });
  });

});

// ── per-endpoint strict and ignore ────────────────────────────

describe('per-endpoint strict and ignore', () => {

  async function driftsFor(body: unknown, options: Parameters<typeof init>[0]) {
    mockFetch(() => jsonResponse(body));
    const onDrift = vi.fn();
    init({ mode: 'silent', onDrift, ...(options as object) });
    await fetch('/api/users');
    await flush();
    return (onDrift.mock.calls[0]?.[1] ?? []).map((d: { field: string }) => d.field);
  }

  it('strict on one endpoint while the global is off', async () => {
    defineSchema('/api/users', userSchema, { strict: true });
    expect(await driftsFor({ id: '1', name: 'a', extra: 1 }, {})).toEqual(['extra']);
  });

  it('strict: false on one endpoint while the global is on', async () => {
    defineSchema('/api/users', userSchema, { strict: false });
    expect(await driftsFor({ id: '1', name: 'a', extra: 1 }, { strict: true })).toEqual([]);
  });

  it('an endpoint ignore list replaces the global one', async () => {
    defineSchema('/api/users', userSchema, { ignore: ['extra'] });
    const drifts = await driftsFor(
      { id: '1', name: 'a', extra: 1, __v: 0 },
      { strict: true, ignore: ['__v'] }
    );
    expect(drifts).toEqual(['__v']);
  });

  it('falls back to the global values when the endpoint sets none', async () => {
    defineSchema('/api/users', userSchema);
    const drifts = await driftsFor(
      { id: '1', name: 'a', extra: 1, __v: 0 },
      { strict: true, ignore: ['__v'] }
    );
    expect(drifts).toEqual(['extra']);
  });

});

// ── schemas are checked when defined ──────────────────────────

describe('defineSchema validation', () => {

  it.each<[string, unknown, RegExp]>([
    ['an unknown type', { id: { type: 'strng' } }, /unknown type "strng" \(at id\)/],
    ['a missing type', { id: { required: true } }, /missing "type" \(at id\)/],
    ['a field that is not an object', { id: 'string' }, /expected an object like .* \(at id\)/],
    ['nullable', { id: { type: 'string', nullable: true } }, /unknown key "nullable" — list the types instead/],
    ['properties', { user: { type: 'object', properties: {} } }, /unknown key "properties" — use "fields"/],
    ['optional', { id: { type: 'string', optional: true } }, /use required: false/],
    ['an empty type list', { id: { type: [] } }, /at least one type/],
    ['an enum that is not an array', { id: { type: 'string', enum: 'a' } }, /"enum" must be an array/],
    ['an enum with an object value', { id: { type: 'string', enum: [{}] } }, /"enum" values must be/],
    ['a bad nested field', { user: { type: 'object', fields: { id: { type: 'nope' } } } }, /\(at user\.id\)/],
    ['a bad item', { tags: { type: 'array', items: { type: 'nope' } } }, /\(at tags\[\]\)/],
    ['a bad map value', { m: { type: 'object', additionalProperties: { type: 'nope' } } }, /\(at m\.\*\)/],
    ['a non-object schema', 'string', /expected a schema object/],
    ['an array schema', [], /expected a schema object/],
  ])('rejects %s', (_label, schema, message) => {
    expect(() => defineSchema('/api/x', schema as ApiSchema)).toThrow(TypeError);
    expect(() => defineSchema('/api/x', schema as ApiSchema)).toThrow(message);
  });

  it('names the endpoint in the error', () => {
    expect(() => defineSchema('/api/x', { id: { type: 'nope' } } as unknown as ApiSchema))
      .toThrow('[api-diff] Invalid schema for /api/x: unknown type "nope" (at id)');
  });

  it.each<[string, object, RegExp]>([
    ['a status out of range', { status: 99 }, /invalid status 99/],
    ['a made-up status class', { status: '6xx' }, /invalid status "6xx"/],
    ['an empty status list', { status: [] }, /at least one status/],
    ['an empty method', { method: '' }, /invalid method ""/],
    ['an empty method list', { method: [] }, /at least one method/],
  ])('rejects %s', (_label, options, message) => {
    expect(() => defineSchema('/api/x', userSchema, options)).toThrow(message);
  });

  it('does not register a schema that failed validation', () => {
    expect(() => defineSchema('/api/x', { id: { type: 'nope' } } as unknown as ApiSchema)).toThrow();
    expect(getSchema('/api/x')).toBeUndefined();
  });

  it('accepts every valid form', () => {
    expect(() => defineSchema('/api/x', {
      id:     { type: 'string' },
      bio:    { type: ['string', 'null'], required: false },
      role:   { type: 'string', enum: ['admin', 'user'] },
      tags:   { type: 'array', items: { type: 'string' } },
      users:  { type: 'array', items: { id: { type: 'string' } } },
      prefs:  { type: 'object', additionalProperties: { type: 'boolean' } },
      nested: { type: 'object', fields: { deep: { type: 'object' } } },
    })).not.toThrow();
    expect(() => defineSchema('/api/y', { type: 'array', items: { type: 'number' } })).not.toThrow();
  });

});
