import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createAxiosAdapter } from '../src/axios.js';
import { defineSchema, clearRegistry } from '../src/index.js';
import type { ApiSchema, FieldMap } from '../src/index.js';

const userSchema: FieldMap = {
  id:   { type: 'string' },
  name: { type: 'string' },
};

const validUser = { id: '1', name: 'Nakshatra' };

// real Axios is a peer dependency only — mock the interceptors interface directly.
// Like Axios, a status outside 2xx rejects with an error carrying the response,
// status 0 rejects like a network error (no response), and each interceptor
// pair is chained with .then(onFulfilled, onRejected)
function makeAxiosMock(responseData: unknown, status = 200) {
  const requestHandlers: ((cfg: any) => any)[] = [];
  const responseHandlers: ((res: any) => any)[] = [];
  const rejectionHandlers: ((err: any) => any)[] = [];

  const instance = {
    requestHandlers,
    responseHandlers,
    interceptors: {
      request: {
        use: (fn: (cfg: any) => any) => { requestHandlers.push(fn); return 0; }
      },
      response: {
        use: (onFulfilled: (res: any) => any, onRejected: (err: any) => any) => {
          responseHandlers.push(onFulfilled);
          rejectionHandlers.push(onRejected);
          return 0;
        }
      }
    },
    // simulate a request
    async request(cfg: any) {
      let config = { ...cfg };
      for (const h of requestHandlers) config = h(config);
      const response = { data: responseData, config, status };

      let result: Promise<any>;
      if (status === 0) {
        result = Promise.reject(Object.assign(new Error('Network Error'), { isAxiosError: true, config }));
      } else if (status < 200 || status >= 300) {
        result = Promise.reject(Object.assign(new Error(`Request failed with status code ${status}`), {
          isAxiosError: true,
          config,
          response,
        }));
      } else {
        result = Promise.resolve(response);
      }

      responseHandlers.forEach((onFulfilled, i) => {
        result = result.then(onFulfilled, rejectionHandlers[i]);
      });
      return result;
    }
  };

  return instance;
}

beforeEach(() => {
  clearRegistry();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  clearRegistry();
  vi.restoreAllMocks();
});

describe('createAxiosAdapter', () => {

  it('returns the same instance it was given', () => {
    const axios = makeAxiosMock(validUser);
    expect(createAxiosAdapter(axios, { mode: 'throw' })).toBe(axios);
  });

  it('clean response — no error thrown', async () => {
    const axios = makeAxiosMock(validUser);
    defineSchema('/api/users', userSchema);
    createAxiosAdapter(axios, { mode: 'throw' });

    const response = await axios.request({ url: '/api/users' });

    expect(response.data).toEqual(validUser);
  });

  it('drifted response in throw mode — throws Contract drift', async () => {
    const axios = makeAxiosMock({ id: '1' });
    defineSchema('/api/users', userSchema);
    createAxiosAdapter(axios, { mode: 'throw' });

    await expect(axios.request({ url: '/api/users' })).rejects.toThrow('Contract drift');
  });

  it('wrong type — throws with the field name and severity in the message', async () => {
    const axios = makeAxiosMock({ id: 1, name: 'Nakshatra' });
    defineSchema('/api/users', userSchema);
    createAxiosAdapter(axios, { mode: 'throw' });

    await expect(axios.request({ url: '/api/users' })).rejects.toThrow(
      /BREAKING\s+id: expected string, got number/
    );
  });

  it('enabled: false — no interceptors installed', async () => {
    const axios = makeAxiosMock({ id: 1 });
    defineSchema('/api/users', userSchema);
    createAxiosAdapter(axios, { mode: 'throw', enabled: false });

    expect(axios.requestHandlers.length).toBe(0);
    expect(axios.responseHandlers.length).toBe(0);
    await expect(axios.request({ url: '/api/users' })).resolves.toBeDefined();
  });

  it('onDrift callback fires with url and drifts', async () => {
    const axios = makeAxiosMock({ id: 1, name: 'Nakshatra' });
    const onDrift = vi.fn();
    defineSchema('/api/users', userSchema);
    createAxiosAdapter(axios, { mode: 'silent', onDrift });

    await axios.request({ url: '/api/users' });

    expect(onDrift).toHaveBeenCalledTimes(1);
    expect(onDrift).toHaveBeenCalledWith(
      '/api/users',
      [expect.objectContaining({ field: 'id', expected: 'string', received: 'number' })],
      { method: 'GET', status: 200, pattern: '/api/users', responseTime: expect.any(Number), slow: false, suppressed: 0 }
    );
  });

  it('drifts include driftSeverity and responseTime', async () => {
    const axios = makeAxiosMock({ id: null, extra: true });
    const onDrift = vi.fn();
    defineSchema('/api/users', userSchema);
    createAxiosAdapter(axios, { mode: 'silent', strict: true, onDrift });

    await axios.request({ url: '/api/users' });

    const drifts = onDrift.mock.calls[0][1];
    expect(drifts.map((d: any) => [d.field, d.driftSeverity])).toEqual([
      ['id', 'warning'],
      ['name', 'breaking'],
      ['extra', 'info'],
    ]);
    for (const d of drifts) expect(typeof d.responseTime).toBe('number');
  });

  it('slow response triggers the maxResponseTime warning', async () => {
    const axios = makeAxiosMock(validUser);
    const onDrift = vi.fn();
    defineSchema('/api/users', userSchema);
    createAxiosAdapter(axios, { mode: 'warn', maxResponseTime: 2000, onDrift });

    // request stamped at 1000ms, response handled at 4000ms → 3000ms
    vi.spyOn(performance, 'now').mockReturnValueOnce(1000).mockReturnValueOnce(4000);
    await axios.request({ url: '/api/users' });

    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith(
      '[api-diff] Slow response on /api/users — 3000ms exceeded maxResponseTime of 2000ms'
    );
    expect(onDrift).toHaveBeenCalledWith('/api/users', [], expect.objectContaining({ slow: true, responseTime: 3000 }));
  });

  it('fast clean response does not warn', async () => {
    const axios = makeAxiosMock(validUser);
    defineSchema('/api/users', userSchema);
    createAxiosAdapter(axios, { mode: 'warn', maxResponseTime: 2000 });

    await axios.request({ url: '/api/users' });

    expect(console.warn).not.toHaveBeenCalled();
  });

  it('warn mode logs drift without throwing', async () => {
    const axios = makeAxiosMock({ id: '1' });
    defineSchema('/api/users', userSchema);
    createAxiosAdapter(axios, { mode: 'warn' });

    await expect(axios.request({ url: '/api/users' })).resolves.toBeDefined();
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('Contract drift on /api/users')
    );
  });

  it('ignores URLs with no registered schema', async () => {
    const axios = makeAxiosMock({ anything: true });
    defineSchema('/api/users', userSchema);
    createAxiosAdapter(axios, { mode: 'throw' });

    await expect(axios.request({ url: '/api/products' })).resolves.toBeDefined();
  });

  it('skips non-object response data', async () => {
    const axios = makeAxiosMock('<html></html>');
    defineSchema('/api/users', userSchema);
    createAxiosAdapter(axios, { mode: 'throw' });

    await expect(axios.request({ url: '/api/users' })).resolves.toBeDefined();
  });

  it('honours the ignore list in strict mode', async () => {
    const axios = makeAxiosMock({ ...validUser, __v: 0 });
    defineSchema('/api/users', userSchema);
    createAxiosAdapter(axios, { mode: 'throw', strict: true, ignore: ['__v'] });

    await expect(axios.request({ url: '/api/users' })).resolves.toBeDefined();
  });

  it.each([
    ['baseURL + path',                 { baseURL: 'https://api.example.com', url: '/api/users' }],
    ['baseURL with trailing slash',    { baseURL: 'https://api.example.com/', url: '/api/users' }],
    ['path without a leading slash',   { baseURL: 'https://api.example.com/api', url: 'users' }],
    ['relative baseURL',               { baseURL: '/api', url: '/users' }],
    ['absolute url ignoring baseURL',  { baseURL: 'https://other.example.com/v2', url: 'https://api.example.com/api/users?page=2' }],
  ])('matches the schema with %s', async (_label, requestConfig) => {
    const axios = makeAxiosMock({ id: 1, name: 'Nakshatra' });
    defineSchema('/api/users', userSchema);
    createAxiosAdapter(axios, { mode: 'throw' });

    await expect(axios.request(requestConfig)).rejects.toThrow('Contract drift');
  });

});

// ── 0.5.1: non-JSON data and re-attaching ─────────────────────

describe('createAxiosAdapter — non-JSON response data', () => {

  class FakeReadable {
    readable = true;
    on() { return this; }
  }

  it.each([
    ['an ArrayBuffer (responseType arraybuffer, browser)', new ArrayBuffer(16)],
    ['a Uint8Array / Buffer (responseType arraybuffer, Node)', new Uint8Array(16)],
    ['a Blob (responseType blob)', new Blob(['{"id":1}'])],
    ['a stream (responseType stream)', new FakeReadable()],
    ['a Date', new Date()],
  ])('skips %s', async (_label, data) => {
    const axios = makeAxiosMock(data);
    const onDrift = vi.fn();
    defineSchema('/api/users', userSchema);
    createAxiosAdapter(axios, { mode: 'throw', onDrift });

    await expect(axios.request({ url: '/api/users' })).resolves.toBeDefined();
    expect(onDrift).not.toHaveBeenCalled();
  });

  it('still inspects a parsed JSON object', async () => {
    const axios = makeAxiosMock(JSON.parse('{"id":1,"name":"Nakshatra"}'));
    defineSchema('/api/users', userSchema);
    createAxiosAdapter(axios, { mode: 'throw' });

    await expect(axios.request({ url: '/api/users' })).rejects.toThrow('id: expected string, got number');
  });

  it('still inspects an object with a null prototype', async () => {
    const data = Object.assign(Object.create(null), { id: 1, name: 'Nakshatra' });
    const axios = makeAxiosMock(data);
    defineSchema('/api/users', userSchema);
    createAxiosAdapter(axios, { mode: 'throw' });

    await expect(axios.request({ url: '/api/users' })).rejects.toThrow('Contract drift');
  });

});

describe('createAxiosAdapter — calling it again on the same instance', () => {

  it('does not add a second set of interceptors', async () => {
    const axios = makeAxiosMock({ id: 1, name: 'Nakshatra' });
    const onDrift = vi.fn();
    defineSchema('/api/users', userSchema);

    createAxiosAdapter(axios, { mode: 'silent', onDrift });
    createAxiosAdapter(axios, { mode: 'silent', onDrift });
    createAxiosAdapter(axios, { mode: 'silent', onDrift });
    await axios.request({ url: '/api/users' });

    expect(axios.requestHandlers.length).toBe(1);
    expect(axios.responseHandlers.length).toBe(1);
    expect(onDrift).toHaveBeenCalledTimes(1);
  });

  it('applies the latest config', async () => {
    const axios = makeAxiosMock({ id: 1, name: 'Nakshatra' });
    const first = vi.fn();
    defineSchema('/api/users', userSchema);

    createAxiosAdapter(axios, { mode: 'silent', onDrift: first });
    const returned = createAxiosAdapter(axios, { mode: 'throw' });

    expect(returned).toBe(axios);
    await expect(axios.request({ url: '/api/users' })).rejects.toThrow('Contract drift');
    expect(first).not.toHaveBeenCalled();
  });

  it('enabled: false on an attached instance turns checking off, and true turns it back on', async () => {
    const axios = makeAxiosMock({ id: 1, name: 'Nakshatra' });
    const onDrift = vi.fn();
    defineSchema('/api/users', userSchema);

    createAxiosAdapter(axios, { mode: 'silent', onDrift });
    createAxiosAdapter(axios, { mode: 'throw', onDrift, enabled: false });
    await expect(axios.request({ url: '/api/users' })).resolves.toBeDefined();
    expect(onDrift).not.toHaveBeenCalled();

    createAxiosAdapter(axios, { mode: 'silent', onDrift });
    await axios.request({ url: '/api/users' });
    expect(onDrift).toHaveBeenCalledTimes(1);
  });

  it('installs on a later call when the first call was disabled', async () => {
    const axios = makeAxiosMock({ id: 1, name: 'Nakshatra' });
    const onDrift = vi.fn();
    defineSchema('/api/users', userSchema);

    createAxiosAdapter(axios, { enabled: false });
    expect(axios.responseHandlers.length).toBe(0);

    createAxiosAdapter(axios, { mode: 'silent', onDrift });
    await axios.request({ url: '/api/users' });
    expect(axios.responseHandlers.length).toBe(1);
    expect(onDrift).toHaveBeenCalledTimes(1);
  });

  it('keeps separate instances independent', async () => {
    const a = makeAxiosMock({ id: 1, name: 'Nakshatra' });
    const b = makeAxiosMock({ id: 1, name: 'Nakshatra' });
    defineSchema('/api/users', userSchema);

    createAxiosAdapter(a, { mode: 'throw' });
    createAxiosAdapter(b, { mode: 'silent' });

    await expect(a.request({ url: '/api/users' })).rejects.toThrow('Contract drift');
    await expect(b.request({ url: '/api/users' })).resolves.toBeDefined();
  });

});

// ── 1.0: error responses, method / status schemas, per-endpoint options ──

describe('createAxiosAdapter — error responses', () => {

  const errorSchema: ApiSchema = { error: { type: 'string' }, code: { type: 'number' } };

  it('checks a 4xx body against its status schema', async () => {
    const axios = makeAxiosMock({ error: 'not found', code: '404' }, 404);
    const onDrift = vi.fn();
    defineSchema('/api/users/:id', userSchema);
    defineSchema('/api/users/:id', errorSchema, { status: 404 });
    createAxiosAdapter(axios, { mode: 'silent', onDrift });

    await expect(axios.request({ url: '/api/users/7' })).rejects.toThrow('status code 404');
    expect(onDrift).toHaveBeenCalledWith(
      '/api/users/7',
      [expect.objectContaining({ field: 'code', expected: 'number', received: 'string' })],
      expect.objectContaining({ status: 404, pattern: '/api/users/:id' })
    );
  });

  it('passes the original Axios error on in warn and silent mode', async () => {
    const axios = makeAxiosMock({ error: 1 }, 500);
    defineSchema('/api/users', errorSchema, { status: '5xx' });
    createAxiosAdapter(axios, { mode: 'warn' });

    const error = await axios.request({ url: '/api/users' }).catch(e => e);
    expect(error.isAxiosError).toBe(true);
    expect(error.response.status).toBe(500);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('Contract drift on /api/users'));
  });

  it('throw mode rejects with the drift error, keeping the Axios error as its cause', async () => {
    const axios = makeAxiosMock({ error: 1 }, 422);
    defineSchema('/api/users', errorSchema, { status: '4xx' });
    createAxiosAdapter(axios, { mode: 'throw' });

    const error = await axios.request({ url: '/api/users' }).catch(e => e);
    expect(error.message).toContain('Contract drift on /api/users');
    expect(error.cause.isAxiosError).toBe(true);
    expect(error.cause.response.status).toBe(422);
  });

  it('a clean error body passes the original error through in throw mode', async () => {
    const axios = makeAxiosMock({ error: 'nope', code: 404 }, 404);
    defineSchema('/api/users', errorSchema, { status: 404 });
    createAxiosAdapter(axios, { mode: 'throw' });

    const error = await axios.request({ url: '/api/users' }).catch(e => e);
    expect(error.isAxiosError).toBe(true);
  });

  it('a schema without status also checks error bodies, as fetch does', async () => {
    const axios = makeAxiosMock({ message: 'down' }, 503);
    const onDrift = vi.fn();
    defineSchema('/api/users', userSchema);
    createAxiosAdapter(axios, { mode: 'silent', onDrift });

    await axios.request({ url: '/api/users' }).catch(() => {});
    expect(onDrift).toHaveBeenCalledTimes(1);
  });

  it('a success-only schema leaves error responses alone', async () => {
    const axios = makeAxiosMock({ message: 'down' }, 503);
    const onDrift = vi.fn();
    defineSchema('/api/users', userSchema, { status: '2xx' });
    createAxiosAdapter(axios, { mode: 'throw', onDrift });

    const error = await axios.request({ url: '/api/users' }).catch(e => e);
    expect(error.isAxiosError).toBe(true);
    expect(onDrift).not.toHaveBeenCalled();
  });

  it('network errors with no response pass straight through', async () => {
    const axios = makeAxiosMock(null, 0);
    const onDrift = vi.fn();
    defineSchema('/api/users', userSchema);
    createAxiosAdapter(axios, { mode: 'throw', onDrift });

    const error = await axios.request({ url: '/api/users' }).catch(e => e);
    expect(error.message).toBe('Network Error');
    expect(onDrift).not.toHaveBeenCalled();
  });

  it('skips non-JSON error bodies', async () => {
    const axios = makeAxiosMock('<h1>Bad Gateway</h1>', 502);
    const onDrift = vi.fn();
    defineSchema('/api/users', userSchema);
    createAxiosAdapter(axios, { mode: 'throw', onDrift });

    const error = await axios.request({ url: '/api/users' }).catch(e => e);
    expect(error.isAxiosError).toBe(true);
    expect(onDrift).not.toHaveBeenCalled();
  });

  it('a drift error thrown on a 2xx is not checked again as an error response', async () => {
    const axios = makeAxiosMock({ id: 1, name: 'Nakshatra' });
    const onDrift = vi.fn();
    defineSchema('/api/users', userSchema);
    createAxiosAdapter(axios, { mode: 'throw', onDrift });

    await expect(axios.request({ url: '/api/users' })).rejects.toThrow('Contract drift');
    expect(onDrift).toHaveBeenCalledTimes(1);
  });

});

describe('createAxiosAdapter — method schemas and per-endpoint options', () => {

  it('matches the request method', async () => {
    const created: ApiSchema = { id: { type: 'string' } };
    const axios = makeAxiosMock({ id: '1' });
    const onDrift = vi.fn();
    defineSchema('/api/users', userSchema, { method: 'GET' });
    defineSchema('/api/users', created, { method: 'POST' });
    createAxiosAdapter(axios, { mode: 'silent', onDrift });

    await axios.request({ url: '/api/users', method: 'post' });
    expect(onDrift).not.toHaveBeenCalled();

    await axios.request({ url: '/api/users', method: 'get' });
    expect(onDrift).toHaveBeenCalledTimes(1);
  });

  it('defaults to GET when the config has no method', async () => {
    const axios = makeAxiosMock({ id: '1' });
    const onDrift = vi.fn();
    defineSchema('/api/users', userSchema, { method: 'GET' });
    createAxiosAdapter(axios, { mode: 'silent', onDrift });

    await axios.request({ url: '/api/users' });
    expect(onDrift).toHaveBeenCalledTimes(1);
  });

  it('per-endpoint strict and ignore override the adapter config', async () => {
    const axios = makeAxiosMock({ ...validUser, extra: 1, __v: 0 });
    const onDrift = vi.fn();
    defineSchema('/api/users', userSchema, { strict: true, ignore: ['__v'] });
    createAxiosAdapter(axios, { mode: 'silent', strict: false, ignore: ['extra'], onDrift });

    await axios.request({ url: '/api/users' });
    expect(onDrift.mock.calls[0][1].map((d: any) => d.field)).toEqual(['extra']);
  });

  it('checks a top-level array response', async () => {
    const axios = makeAxiosMock([{ id: '1', name: 'a' }, { id: 2, name: 'b' }]);
    const onDrift = vi.fn();
    defineSchema('/api/users', { type: 'array', items: userSchema });
    createAxiosAdapter(axios, { mode: 'silent', onDrift });

    await axios.request({ url: '/api/users' });
    expect(onDrift.mock.calls[0][1].map((d: any) => d.field)).toEqual(['[1].id']);
  });

});
