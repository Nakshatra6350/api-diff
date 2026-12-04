import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createAxiosAdapter } from '../src/axios.js';
import { defineSchema, clearRegistry } from '../src/index.js';
import type { ApiSchema } from '../src/index.js';

const userSchema: ApiSchema = {
  id:   { type: 'string' },
  name: { type: 'string' },
};

const validUser = { id: '1', name: 'Nakshatra' };

// real Axios is a peer dependency only — mock the interceptors interface directly
function makeAxiosMock(responseData: unknown, status = 200) {
  const requestHandlers: ((cfg: any) => any)[] = [];
  const responseHandlers: ((res: any) => any)[] = [];

  const instance = {
    requestHandlers,
    responseHandlers,
    interceptors: {
      request: {
        use: (fn: (cfg: any) => any) => { requestHandlers.push(fn); return 0; }
      },
      response: {
        use: (onFulfilled: (res: any) => any, _onRejected: any) => {
          responseHandlers.push(onFulfilled);
          return 0;
        }
      }
    },
    // simulate a request
    async request(cfg: any) {
      let config = { ...cfg };
      for (const h of requestHandlers) config = h(config);
      const response = { data: responseData, config, status };
      let result = response;
      for (const h of responseHandlers) result = h(result);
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
    expect(onDrift).toHaveBeenCalledWith('/api/users', [
      expect.objectContaining({ field: 'id', expected: 'string', received: 'number' }),
    ]);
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
    expect(onDrift).toHaveBeenCalledWith('/api/users', []);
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
