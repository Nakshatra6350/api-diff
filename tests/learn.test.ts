import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  init,
  restore,
  flush,
  defineSchema,
  clearRegistry,
  exportSchemas,
  clearLearned,
} from '../src/index.js';
import { createAxiosAdapter } from '../src/axios.js';
import { diffResponse } from '../src/diff.js';

const realFetch = globalThis.fetch;

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
    ...init,
  });
}

// each call answers with the next queued response
function queueFetch(...responses: Response[]) {
  const mock = vi.fn(async (..._args: Parameters<typeof fetch>) => responses.shift()!);
  globalThis.fetch = mock as unknown as typeof fetch;
  return mock;
}

async function learnFrom(calls: [string, unknown, ResponseInit?, RequestInit?][]) {
  queueFetch(...calls.map(([, body, responseInit]) => jsonResponse(body, responseInit)));
  init('learn');
  for (const [url, , , requestInit] of calls) await fetch(url, requestInit);
  await flush();
  return exportSchemas();
}

beforeEach(() => {
  restore();
  clearRegistry();
  clearLearned();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'debug').mockImplementation(() => {});
});

afterEach(() => {
  restore();
  clearRegistry();
  clearLearned();
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

// ── recording ─────────────────────────────────────────────────

describe('learn mode', () => {

  it('records responses that have no schema', async () => {
    const learned = await learnFrom([['/api/users/me', { id: '1', name: 'a', age: 3, admin: false }]]);
    expect(learned).toEqual([{
      url: '/api/users/me',
      method: 'GET',
      status: '2xx',
      samples: 1,
      schema: {
        id:    { type: 'string' },
        name:  { type: 'string' },
        age:   { type: 'number' },
        admin: { type: 'boolean' },
      },
    }]);
  });

  it('checks nothing and reports nothing, even where a schema exists', async () => {
    const onDrift = vi.fn();
    defineSchema('/api/users', { id: { type: 'string' } });
    queueFetch(jsonResponse({ id: 1 }));
    init({ mode: 'learn', onDrift });

    await fetch('/api/users');
    await flush();

    expect(onDrift).not.toHaveBeenCalled();
    expect(console.warn).not.toHaveBeenCalled();
    expect(exportSchemas()).toHaveLength(1);
  });

  it('does not hold up the response', async () => {
    let release!: () => void;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        release = () => {
          controller.enqueue(new TextEncoder().encode('{"id":"1"}'));
          controller.close();
        };
      },
    });
    queueFetch(new Response(body, { headers: { 'Content-Type': 'application/json' } }));
    init('learn');

    await fetch('/api/users');
    expect(exportSchemas()).toEqual([]);

    release();
    await flush();
    expect(exportSchemas()).toHaveLength(1);
  });

  it('skips responses that are not JSON', async () => {
    queueFetch(new Response('<html></html>', { headers: { 'Content-Type': 'text/html' } }));
    init('learn');
    await fetch('/api/page');
    await flush();
    expect(exportSchemas()).toEqual([]);
  });

  it('skips responses over 1MB', async () => {
    queueFetch(jsonResponse({ payload: 'x'.repeat(1024 * 1024 + 10) }));
    init('learn');
    await fetch('/api/big');
    await flush();
    expect(exportSchemas()).toEqual([]);
  });

  it('clearLearned() forgets everything', async () => {
    await learnFrom([['/api/users', { id: '1' }]]);
    clearLearned();
    expect(exportSchemas()).toEqual([]);
  });

});

// ── grouping ──────────────────────────────────────────────────

describe('grouping responses into endpoints', () => {

  it('replaces id segments with :id', async () => {
    const learned = await learnFrom([
      ['https://api.test/api/users/42?include=posts', { id: 42 }],
      ['/api/users/7', { id: 7 }],
      ['/api/orders/3f2b8c1e-9d4a-4f6b-8a2e-1c5d7e9f0a3b', { id: 'x' }],
      ['/api/docs/507f1f77bcf86cd799439011/versions/3', { v: 3 }],
    ]);
    expect(learned.map(l => [l.url, l.samples])).toEqual([
      ['/api/docs/:id/versions/:id2', 1],
      ['/api/orders/:id', 1],
      ['/api/users/:id', 2],
    ]);
  });

  it('files responses under a registered pattern when one matches', async () => {
    defineSchema('/api/users/:userId', { id: { type: 'number' } });
    const learned = await learnFrom([['/api/users/ada', { id: 1 }]]);
    expect(learned[0].url).toBe('/api/users/:userId');
  });

  it('keeps methods apart', async () => {
    const learned = await learnFrom([
      ['/api/users', [{ id: '1' }]],
      ['/api/users', { id: '2' }, {}, { method: 'post' }],
    ]);
    expect(learned.map(l => [l.method, l.schema])).toEqual([
      ['GET', { type: 'array', items: { id: { type: 'string' } } }],
      ['POST', { id: { type: 'string' } }],
    ]);
  });

  it('merges every 2xx and keeps each error status apart', async () => {
    const learned = await learnFrom([
      ['/api/users', { id: '1' }],
      ['/api/users', { id: '2' }, { status: 201 }],
      ['/api/users', { message: 'nope' }, { status: 404 }],
      ['/api/users', { error: 'down' }, { status: 503 }],
    ]);
    expect(learned.map(l => [l.status, l.samples, Object.keys(l.schema)])).toEqual([
      ['2xx', 2, ['id']],
      [404, 1, ['message']],
      [503, 1, ['error']],
    ]);
  });

});

// ── inferring the schema ──────────────────────────────────────

describe('inferring schemas from several responses', () => {

  it('a field missing from some responses is not required', async () => {
    const [learned] = await learnFrom([
      ['/api/users', { id: '1', bio: 'hi' }],
      ['/api/users', { id: '2' }],
    ]);
    expect(learned.schema).toEqual({
      id:  { type: 'string' },
      bio: { type: 'string', required: false },
    });
  });

  it('a field that is sometimes null gets both types', async () => {
    const [learned] = await learnFrom([
      ['/api/users', { nick: 'a' }],
      ['/api/users', { nick: null }],
    ]);
    expect(learned.schema).toEqual({ nick: { type: ['string', 'null'] } });
  });

  it('a field only ever seen as null is typed null', async () => {
    const [learned] = await learnFrom([['/api/users', { deletedAt: null }]]);
    expect(learned.schema).toEqual({ deletedAt: { type: 'null' } });
  });

  it('nested objects get fields', async () => {
    const [learned] = await learnFrom([
      ['/api/users', { address: { city: 'x', zip: '1' } }],
      ['/api/users', { address: { city: 'y' } }],
    ]);
    expect(learned.schema).toEqual({
      address: {
        type: 'object',
        fields: { city: { type: 'string' }, zip: { type: 'string', required: false } },
      },
    });
  });

  it('arrays of objects merge every item', async () => {
    const [learned] = await learnFrom([
      ['/api/users', { users: [{ id: '1', admin: true }, { id: '2' }] }],
    ]);
    expect(learned.schema).toEqual({
      users: {
        type: 'array',
        items: { id: { type: 'string' }, admin: { type: 'boolean', required: false } },
      },
    });
  });

  it('arrays of primitives, mixed items, and empty arrays', async () => {
    const [learned] = await learnFrom([
      ['/api/posts', { tags: ['a', 'b'], scores: [1, null], empty: [] }],
    ]);
    expect(learned.schema).toEqual({
      tags:   { type: 'array', items: { type: 'string' } },
      scores: { type: 'array', items: { type: ['number', 'null'] } },
      empty:  { type: 'array' },
    });
  });

  it('an object keyed by ids becomes a map', async () => {
    const [learned] = await learnFrom([
      ['/api/users', { byId: { '1': { name: 'a' }, '2': { name: 'b', admin: true } } }],
      ['/api/users', { byId: { '3': { name: 'c' } } }],
    ]);
    expect(learned.schema).toEqual({
      byId: {
        type: 'object',
        additionalProperties: {
          name:  { type: 'string' },
          admin: { type: 'boolean', required: false },
        },
      },
    });
  });

  it('an empty object is left unchecked inside', async () => {
    const [learned] = await learnFrom([['/api/users', { meta: {} }]]);
    expect(learned.schema).toEqual({ meta: { type: 'object' } });
  });

  it('fields are optional when the object was sometimes empty', async () => {
    const [learned] = await learnFrom([
      ['/api/users', { meta: { v: 1 } }],
      ['/api/users', { meta: {} }],
    ]);
    expect(learned.schema).toEqual({
      meta: { type: 'object', fields: { v: { type: 'number', required: false } } },
    });
  });

  it('a top-level array becomes a node', async () => {
    const [learned] = await learnFrom([['/api/users', [{ id: '1' }, { id: '2' }]]]);
    expect(learned.schema).toEqual({ type: 'array', items: { id: { type: 'string' } } });
  });

  it('a response that is sometimes null becomes a nullable node', async () => {
    const [learned] = await learnFrom([
      ['/api/session', { userId: '1' }],
      ['/api/session', null],
    ]);
    expect(learned.schema).toEqual({
      type: ['object', 'null'],
      fields: { userId: { type: 'string' } },
    });
  });

});

// ── exported code ─────────────────────────────────────────────

describe('exportSchemas({ format: "code" })', () => {

  it('writes defineSchema calls', async () => {
    await learnFrom([
      ['/api/users/1', { id: 1, 'display-name': 'a', tags: ['x'], bio: null }],
      ['/api/users/2', { id: 2, 'display-name': "o'neil", tags: [], bio: 'hi' }],
    ]);
    expect(exportSchemas({ format: 'code' })).toBe(
`// GET /api/users/:id 2xx — 2 responses
defineSchema('/api/users/:id', {
  id: { type: 'number' },
  'display-name': { type: 'string' },
  tags: { type: 'array', items: { type: 'string' } },
  bio: { type: ['string', 'null'] },
}, { method: 'GET', status: '2xx' });`
    );
  });

  it('is empty when nothing was learned', () => {
    expect(exportSchemas({ format: 'code' })).toBe('');
  });

  it('round trip: the exported code defines schemas the same responses pass, strict', async () => {
    const samples: [string, unknown, ResponseInit?, RequestInit?][] = [
      ['/api/users/1', { id: 1, name: 'a', bio: null, roles: [{ name: 'admin', level: 2 }], prefs: {} }],
      ['/api/users/2', { id: 2, name: 'b', bio: 'x', roles: [], extra: { deep: [1, 2] } }],
      ['/api/users/3', { id: 3, name: 'c', roles: [{ name: 'user' }], scores: { '10': 1, '11': 2 } }],
      ['/api/users', [{ id: 1 }, { id: 2, tags: ['t'] }]],
      ['/api/users', { id: 9 }, { status: 201 }, { method: 'POST' }],
      ['/api/users/4', { message: 'gone', code: 410 }, { status: 410 }],
    ];
    await learnFrom(samples);
    const code = exportSchemas({ format: 'code' });

    restore();
    clearRegistry();
    new Function('defineSchema', code)(defineSchema);

    const onDrift = vi.fn();
    queueFetch(...samples.map(([, body, responseInit]) => jsonResponse(body, responseInit)));
    init({ mode: 'silent', strict: true, onDrift });
    for (const [url, , , requestInit] of samples) await fetch(url, requestInit);
    await flush();

    expect(onDrift).not.toHaveBeenCalled();
  });

  it('each learned schema passes its own samples (object form)', async () => {
    const bodies = [
      { a: 1, b: [{ c: 'x' }], d: { e: null } },
      { a: 2, b: [{ c: 'y', f: true }], d: { e: 'z' }, g: [] },
    ];
    const [learned] = await learnFrom(bodies.map(body => ['/api/x', body] as [string, unknown]));
    for (const body of bodies) {
      expect(diffResponse(body, learned.schema, '', true).drifts).toEqual([]);
    }
  });

});

// ── Axios ─────────────────────────────────────────────────────

describe('learn mode with the Axios adapter', () => {

  function axiosMock(responses: { data: unknown; status: number }[]) {
    const fulfilled: ((r: any) => any)[] = [];
    const rejected: ((e: any) => any)[] = [];
    return {
      interceptors: {
        request: { use: (_fn: any) => 0 },
        response: {
          use: (onFulfilled: any, onRejected: any) => {
            fulfilled.push(onFulfilled);
            rejected.push(onRejected);
            return 0;
          },
        },
      },
      async request(config: any) {
        const { data, status } = responses.shift()!;
        const response = { data, status, config };
        let result: Promise<any> = status < 400
          ? Promise.resolve(response)
          : Promise.reject(Object.assign(new Error(`status ${status}`), { response }));
        fulfilled.forEach((f, i) => { result = result.then(f, rejected[i]); });
        return result;
      },
    };
  }

  it('records success and error responses', async () => {
    const axios = axiosMock([
      { data: { id: '1' }, status: 200 },
      { data: { message: 'nope' }, status: 404 },
    ]);
    createAxiosAdapter(axios, { mode: 'learn' });

    await axios.request({ url: '/api/users/1', method: 'get' });
    await axios.request({ url: '/api/users/2', method: 'get' }).catch(() => {});

    expect(exportSchemas().map(l => [l.url, l.status, l.schema])).toEqual([
      ['/api/users/:id', '2xx', { id: { type: 'string' } }],
      ['/api/users/:id', 404, { message: { type: 'string' } }],
    ]);
  });

});
