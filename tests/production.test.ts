import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  init,
  restore,
  flush,
  defineSchema,
  clearRegistry,
  exportSchemas,
  clearLearned,
  createReporter,
} from '../src/index.js';
import type { ApiSchema, DriftContext, DriftItem } from '../src/index.js';
import { createAxiosAdapter } from '../src/axios.js';

const userSchema: ApiSchema = { id: { type: 'string' }, name: { type: 'string' } };
const driftedUser = { id: 1, name: 'Nakshatra' };

const realFetch = globalThis.fetch;

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
    ...init,
  });
}

function mockFetch(makeResponse: () => Response = () => jsonResponse(driftedUser)) {
  const mock = vi.fn(async (..._args: Parameters<typeof fetch>) => makeResponse());
  globalThis.fetch = mock as unknown as typeof fetch;
  return mock;
}

async function fetchTimes(n: number, url = '/api/users', init?: RequestInit) {
  for (let i = 0; i < n; i++) await fetch(url, init);
  await flush();
}

const context = (overrides: Partial<DriftContext> = {}): DriftContext => ({
  method: 'GET', status: 200, pattern: '/api/users', responseTime: 1, slow: false, suppressed: 0, ...overrides,
});
const drift: DriftItem = {
  field: 'id', expected: 'string', received: 'number', severity: 'type_mismatch', driftSeverity: 'breaking',
};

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
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ── the context argument ──────────────────────────────────────

describe('onDrift context', () => {

  it('says which request and schema the drift came from', async () => {
    mockFetch(() => jsonResponse(driftedUser, { status: 201 }));
    const onDrift = vi.fn();
    defineSchema('/api/users/:id', userSchema);
    init({ mode: 'silent', onDrift });

    await fetch('https://api.test/api/users/7', { method: 'put' });
    await flush();

    expect(onDrift.mock.calls[0][2]).toEqual({
      method: 'PUT',
      status: 201,
      pattern: '/api/users/:id',
      responseTime: expect.any(Number),
      slow: false,
      suppressed: 0,
    });
  });

  it('marks slow responses', async () => {
    mockFetch(() => jsonResponse({ id: '1', name: 'a' }));
    const onDrift = vi.fn();
    defineSchema('/api/users', userSchema);
    init({ mode: 'silent', maxResponseTime: 100, onDrift });
    vi.spyOn(performance, 'now').mockReturnValueOnce(0).mockReturnValueOnce(250);

    await fetchTimes(1);

    expect(onDrift).toHaveBeenCalledWith('/api/users', [], expect.objectContaining({ slow: true, responseTime: 250 }));
  });

});

// ── sampleRate ────────────────────────────────────────────────

describe('sampleRate', () => {

  it('0 checks nothing — the body is not even cloned', async () => {
    const response = jsonResponse(driftedUser);
    mockFetch(() => response);
    const clone = vi.spyOn(response, 'clone');
    const onDrift = vi.fn();
    defineSchema('/api/users', userSchema);
    init({ mode: 'silent', sampleRate: 0, onDrift });

    await fetchTimes(1);

    expect(clone).not.toHaveBeenCalled();
    expect(onDrift).not.toHaveBeenCalled();
  });

  it('checks the responses whose random draw falls under the rate', async () => {
    mockFetch();
    const onDrift = vi.fn();
    defineSchema('/api/users', userSchema);
    init({ mode: 'silent', sampleRate: 0.5, onDrift });
    vi.spyOn(Math, 'random')
      .mockReturnValueOnce(0.2)
      .mockReturnValueOnce(0.7)
      .mockReturnValueOnce(0.49)
      .mockReturnValueOnce(0.5);

    await fetchTimes(4);

    expect(onDrift).toHaveBeenCalledTimes(2);
  });

  it('1 checks everything without drawing', async () => {
    mockFetch();
    const onDrift = vi.fn();
    const random = vi.spyOn(Math, 'random');
    defineSchema('/api/users', userSchema);
    init({ mode: 'silent', sampleRate: 1, onDrift });

    await fetchTimes(3);

    expect(onDrift).toHaveBeenCalledTimes(3);
    expect(random).not.toHaveBeenCalled();
  });

  it('is not applied in throw mode', async () => {
    mockFetch();
    defineSchema('/api/users', userSchema);
    init({ mode: 'throw', sampleRate: 0 });

    await expect(fetch('/api/users')).rejects.toThrow('Contract drift');
  });

  it('also thins out learn mode', async () => {
    mockFetch(() => jsonResponse({ id: '1' }));
    init({ mode: 'learn', sampleRate: 0 });

    await fetchTimes(2);

    expect(exportSchemas()).toEqual([]);
  });

  it('applies to the Axios adapter', async () => {
    const onDrift = vi.fn();
    const handlers: ((r: any) => any)[] = [];
    const axios = {
      interceptors: {
        request: { use: () => 0 },
        response: { use: (f: any) => { handlers.push(f); return 0; } },
      },
    };
    defineSchema('/api/users', userSchema);
    createAxiosAdapter(axios, { mode: 'silent', sampleRate: 0, onDrift });

    handlers[0]({ data: driftedUser, status: 200, config: { url: '/api/users' } });

    expect(onDrift).not.toHaveBeenCalled();
  });

  it.each([-0.1, 1.5, NaN, '0.5'])('rejects %s', value => {
    expect(() => init({ sampleRate: value as number })).toThrow(RangeError);
    expect(() => createAxiosAdapter(
      { interceptors: { request: { use: () => 0 }, response: { use: () => 0 } } },
      { sampleRate: value as number }
    )).toThrow(RangeError);
  });

});

// ── dedupe ────────────────────────────────────────────────────

describe('dedupe', () => {

  it('reports the same drift once per window', async () => {
    mockFetch();
    const onDrift = vi.fn();
    defineSchema('/api/users', userSchema);
    init({ mode: 'warn', dedupe: 60_000, onDrift });

    await fetchTimes(3);

    expect(onDrift).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it('reports again after the window, with how many were held back', async () => {
    mockFetch();
    const onDrift = vi.fn();
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    defineSchema('/api/users', userSchema);
    init({ mode: 'warn', dedupe: 60_000, onDrift });

    await fetchTimes(3);
    now.mockReturnValue(61_000);
    await fetchTimes(1);

    expect(onDrift).toHaveBeenCalledTimes(2);
    expect(onDrift.mock.calls[0][2].suppressed).toBe(0);
    expect(onDrift.mock.calls[1][2].suppressed).toBe(2);
    expect(console.warn).toHaveBeenLastCalledWith(
      expect.stringMatching(/^\[api-diff\] Contract drift on \/api\/users \(\d+ms, 2 more like it held back\):/)
    );
  });

  it('keeps different drifts apart', async () => {
    const bodies = [driftedUser, { id: '1' }, driftedUser, { id: '1' }];
    mockFetch(() => jsonResponse(bodies.shift()));
    const onDrift = vi.fn();
    defineSchema('/api/users', userSchema);
    init({ mode: 'silent', dedupe: 60_000, onDrift });

    await fetchTimes(4);

    expect(onDrift.mock.calls.map(c => c[1][0].field)).toEqual(['id', 'name']);
  });

  it('keeps different methods, statuses and endpoints apart', async () => {
    const statuses = [200, 200, 500];
    mockFetch(() => jsonResponse(driftedUser, { status: statuses.shift() ?? 200 }));
    const onDrift = vi.fn();
    defineSchema('/api/users', userSchema);
    defineSchema('/api/people', userSchema);
    init({ mode: 'silent', dedupe: 60_000, onDrift });

    await fetch('/api/users');
    await fetch('/api/users', { method: 'POST' });
    await fetch('/api/users');
    await fetch('/api/people');
    await flush();

    expect(onDrift.mock.calls.map(c => [c[0], c[2].method, c[2].status])).toEqual([
      ['/api/users', 'GET', 200],
      ['/api/users', 'POST', 200],
      ['/api/users', 'GET', 500],
      ['/api/people', 'GET', 200],
    ]);
  });

  it('is not applied in throw mode', async () => {
    mockFetch();
    defineSchema('/api/users', userSchema);
    init({ mode: 'throw', dedupe: 60_000 });

    await expect(fetch('/api/users')).rejects.toThrow('Contract drift');
    await expect(fetch('/api/users')).rejects.toThrow('Contract drift');
  });

  it('init() starts with a clean slate', async () => {
    mockFetch();
    const onDrift = vi.fn();
    defineSchema('/api/users', userSchema);
    init({ mode: 'silent', dedupe: 60_000, onDrift });
    await fetchTimes(1);
    init({ mode: 'silent', dedupe: 60_000, onDrift });
    await fetchTimes(1);

    expect(onDrift).toHaveBeenCalledTimes(2);
  });

  it('applies to the Axios adapter', async () => {
    const onDrift = vi.fn();
    const handlers: ((r: any) => any)[] = [];
    const axios = {
      interceptors: {
        request: { use: () => 0 },
        response: { use: (f: any) => { handlers.push(f); return 0; } },
      },
    };
    defineSchema('/api/users', userSchema);
    createAxiosAdapter(axios, { mode: 'silent', dedupe: 60_000, onDrift });

    for (let i = 0; i < 3; i++) handlers[0]({ data: driftedUser, status: 200, config: { url: '/api/users' } });

    expect(onDrift).toHaveBeenCalledTimes(1);
  });

  it('fetch and each Axios instance remember separately', async () => {
    mockFetch();
    const fetchDrift = vi.fn();
    const axiosDrift = vi.fn();
    const handlers: ((r: any) => any)[] = [];
    const axios = {
      interceptors: {
        request: { use: () => 0 },
        response: { use: (f: any) => { handlers.push(f); return 0; } },
      },
    };
    defineSchema('/api/users', userSchema);
    init({ mode: 'silent', dedupe: 60_000, onDrift: fetchDrift });
    createAxiosAdapter(axios, { mode: 'silent', dedupe: 60_000, onDrift: axiosDrift });

    await fetchTimes(2);
    handlers[0]({ data: driftedUser, status: 200, config: { url: '/api/users' } });
    handlers[0]({ data: driftedUser, status: 200, config: { url: '/api/users' } });

    expect(fetchDrift).toHaveBeenCalledTimes(1);
    expect(axiosDrift).toHaveBeenCalledTimes(1);

    // re-configuring the instance starts it afresh
    createAxiosAdapter(axios, { mode: 'silent', dedupe: 60_000, onDrift: axiosDrift });
    handlers[0]({ data: driftedUser, status: 200, config: { url: '/api/users' } });
    expect(axiosDrift).toHaveBeenCalledTimes(2);
  });

  it('rejects a negative window', () => {
    expect(() => init({ dedupe: -1 })).toThrow(RangeError);
  });

});

// ── createReporter ────────────────────────────────────────────

describe('createReporter', () => {

  function sentBodies(mock: ReturnType<typeof mockFetch>) {
    return mock.mock.calls
      .filter(([url]) => url === '/internal/drift')
      .map(([, init]) => JSON.parse(String((init as RequestInit).body)));
  }

  it('sends one batch when batchSize is reached', () => {
    const mock = mockFetch();
    const report = createReporter({ endpoint: '/internal/drift', batchSize: 3 });

    report('/api/a', [drift], context());
    report('/api/b', [drift], context());
    expect(mock).not.toHaveBeenCalled();
    report('/api/c', [drift], context());

    expect(mock).toHaveBeenCalledTimes(1);
    expect(mock).toHaveBeenCalledWith('/internal/drift', expect.objectContaining({
      method: 'POST',
      keepalive: true,
      headers: { 'Content-Type': 'application/json' },
    }));
    const [body] = sentBodies(mock);
    expect(body.events.map((e: { url: string }) => e.url)).toEqual(['/api/a', '/api/b', '/api/c']);
    expect(body.events[0]).toEqual({
      url: '/api/a',
      drifts: [drift],
      ...context(),
      timestamp: expect.any(Number),
    });
  });

  it('sends what is queued after flushInterval', () => {
    vi.useFakeTimers();
    const mock = mockFetch();
    const report = createReporter({ endpoint: '/internal/drift', flushInterval: 5_000 });

    report('/api/a', [drift], context());
    vi.advanceTimersByTime(4_999);
    expect(mock).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);

    expect(sentBodies(mock)[0].events).toHaveLength(1);
  });

  it('flush() sends now, and sends nothing when the queue is empty', () => {
    const mock = mockFetch();
    const report = createReporter({ endpoint: '/internal/drift' });

    report.flush();
    expect(mock).not.toHaveBeenCalled();

    report('/api/a', [drift], context());
    report.flush();
    report.flush();
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it('keeps only the newest maxQueue events', () => {
    const mock = mockFetch();
    const report = createReporter({ endpoint: '/internal/drift', batchSize: 100, maxQueue: 2 });

    report('/api/a', [drift], context());
    report('/api/b', [drift], context());
    report('/api/c', [drift], context());
    report.flush();

    expect(sentBodies(mock)[0].events.map((e: { url: string }) => e.url)).toEqual(['/api/b', '/api/c']);
  });

  it('uses sendBeacon with a JSON blob for a same-origin endpoint', async () => {
    const mock = mockFetch();
    const sendBeacon = vi.fn(() => true);
    vi.stubGlobal('navigator', { sendBeacon });
    vi.stubGlobal('location', new URL('https://app.test/page'));
    const report = createReporter({ endpoint: '/internal/drift' });

    report('/api/a', [drift], context());
    report.flush();

    expect(mock).not.toHaveBeenCalled();
    const [endpoint, payload] = sendBeacon.mock.calls[0] as unknown as [string, Blob];
    expect(endpoint).toBe('/internal/drift');
    expect(payload).toBeInstanceOf(Blob);
    expect(payload.type).toBe('application/json');
    expect(JSON.parse(await payload.text()).events).toHaveLength(1);
  });

  it('sends a cross-origin beacon as a plain string', () => {
    mockFetch();
    const sendBeacon = vi.fn(() => true);
    vi.stubGlobal('navigator', { sendBeacon });
    vi.stubGlobal('location', new URL('https://app.test/page'));
    const report = createReporter({ endpoint: 'https://collector.other.test/drift' });

    report('/api/a', [drift], context());
    report.flush();

    const payload = (sendBeacon.mock.calls[0] as unknown as [string, unknown])[1];
    expect(typeof payload).toBe('string');
    expect(JSON.parse(payload as string).events).toHaveLength(1);
  });

  it('falls back to fetch when the beacon is refused', () => {
    const mock = mockFetch();
    vi.stubGlobal('navigator', { sendBeacon: vi.fn(() => false) });
    const report = createReporter({ endpoint: '/internal/drift' });

    report('/api/a', [drift], context());
    report.flush();

    expect(sentBodies(mock)[0].events).toHaveLength(1);
  });

  it('sends on pagehide and when the page is hidden, until stopped', () => {
    const mock = mockFetch();
    const page = new EventTarget();
    const doc = { visibilityState: 'visible' };
    vi.stubGlobal('addEventListener', page.addEventListener.bind(page));
    vi.stubGlobal('removeEventListener', page.removeEventListener.bind(page));
    vi.stubGlobal('document', doc);
    const report = createReporter({ endpoint: '/internal/drift' });

    report('/api/a', [drift], context());
    page.dispatchEvent(new Event('visibilitychange'));
    expect(mock).not.toHaveBeenCalled();

    doc.visibilityState = 'hidden';
    page.dispatchEvent(new Event('visibilitychange'));
    expect(mock).toHaveBeenCalledTimes(1);

    report('/api/b', [drift], context());
    page.dispatchEvent(new Event('pagehide'));
    expect(mock).toHaveBeenCalledTimes(2);

    report('/api/c', [drift], context());
    report.stop();
    expect(mock).toHaveBeenCalledTimes(3);
    report('/api/d', [drift], context());
    page.dispatchEvent(new Event('pagehide'));
    expect(mock).toHaveBeenCalledTimes(3);
  });

  it('a failed send is swallowed', async () => {
    globalThis.fetch = vi.fn(async () => { throw new TypeError('offline'); }) as unknown as typeof fetch;
    const report = createReporter({ endpoint: '/internal/drift' });

    report('/api/a', [drift], context());
    expect(() => report.flush()).not.toThrow();
    await new Promise(r => setTimeout(r, 0));
  });

  it('needs an endpoint', () => {
    expect(() => createReporter({ endpoint: '' })).toThrow(TypeError);
  });

  it('end to end: drift through fetch, deduped, sent past the interceptor', async () => {
    const mock = mockFetch();
    const report = createReporter({ endpoint: '/internal/drift' });
    const reported: string[] = [];
    defineSchema('/api/users', userSchema);
    // a schema on the endpoint itself — the reporter's own POST must not be checked
    defineSchema('/internal/drift', { never: { type: 'string' } });
    init({
      mode: 'silent',
      dedupe: 60_000,
      onDrift: (url, drifts, ctx) => {
        reported.push(url);
        report(url, drifts, ctx);
      },
    });

    await fetchTimes(3);
    report.flush();
    await flush();

    const bodies = sentBodies(mock);
    expect(bodies).toHaveLength(1);
    expect(bodies[0].events).toEqual([
      expect.objectContaining({ url: '/api/users', pattern: '/api/users', method: 'GET', suppressed: 0 }),
    ]);
    // the POST went to the fetch underneath, so it was never checked
    expect(mock).toHaveBeenCalledTimes(4);
    expect(reported).toEqual(['/api/users']);
  });

});
