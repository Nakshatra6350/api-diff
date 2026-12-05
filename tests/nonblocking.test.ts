import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { init, restore, flush, defineSchema, clearRegistry } from '../src/index.js';
import type { ApiSchema } from '../src/index.js';

const userSchema: ApiSchema = { id: { type: 'string' }, name: { type: 'string' } };
const driftedUser = { id: 1, name: 'Nakshatra' };

const realFetch = globalThis.fetch;

// a JSON response whose body only arrives when release() is called
function heldResponse(body: unknown) {
  let release!: () => void;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      release = () => {
        controller.enqueue(new TextEncoder().encode(JSON.stringify(body)));
        controller.close();
      };
    },
  });
  const response = new Response(stream, { headers: { 'Content-Type': 'application/json' } });
  return { response, release: () => release() };
}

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
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
  await flush();
  restore();
  clearRegistry();
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

describe('checks do not hold up the response', () => {

  it.each(['warn', 'silent'] as const)('%s mode resolves fetch before the body has arrived', async mode => {
    const { response, release } = heldResponse(driftedUser);
    mockFetch(() => response);
    const onDrift = vi.fn();
    defineSchema('/api/users', userSchema);
    init({ mode, onDrift });

    const returned = await fetch('/api/users');
    expect(returned).toBe(response);
    expect(onDrift).not.toHaveBeenCalled();

    release();
    await flush();
    expect(onDrift).toHaveBeenCalledTimes(1);
  });

  it('the app and the check can read the body at the same time', async () => {
    const { response, release } = heldResponse(driftedUser);
    mockFetch(() => response);
    const onDrift = vi.fn();
    defineSchema('/api/users', userSchema);
    init({ mode: 'silent', onDrift });

    const returned = await fetch('/api/users');
    const appRead = returned.json();
    release();

    expect(await appRead).toEqual(driftedUser);
    await flush();
    expect(onDrift).toHaveBeenCalledTimes(1);
  });

  it('throw mode still waits for the check and rejects the fetch', async () => {
    const { response, release } = heldResponse(driftedUser);
    mockFetch(() => response);
    defineSchema('/api/users', userSchema);
    init('throw');

    const pending = fetch('/api/users');
    let settled = false;
    pending.then(() => { settled = true; }, () => { settled = true; });
    await new Promise(r => setTimeout(r, 10));
    expect(settled).toBe(false);

    release();
    await expect(pending).rejects.toThrow('Contract drift on /api/users');
  });

  it('warn mode logs drift once the check finishes', async () => {
    mockFetch(() => new Response(JSON.stringify(driftedUser), {
      headers: { 'Content-Type': 'application/json' },
    }));
    defineSchema('/api/users', userSchema);
    init('warn');

    await fetch('/api/users');
    await flush();

    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('Contract drift on /api/users'));
  });

});

describe('flush()', () => {

  it('resolves straight away when nothing is pending', async () => {
    await expect(flush()).resolves.toBeUndefined();
  });

  it('waits for every pending check', async () => {
    const held = [heldResponse(driftedUser), heldResponse(driftedUser), heldResponse(driftedUser)];
    let next = 0;
    mockFetch(() => held[next++].response);
    const onDrift = vi.fn();
    defineSchema('/api/users', userSchema);
    init({ mode: 'silent', onDrift });

    await Promise.all([fetch('/api/users'), fetch('/api/users'), fetch('/api/users')]);
    const flushed = flush();
    held.forEach(h => h.release());
    await flushed;

    expect(onDrift).toHaveBeenCalledTimes(3);
  });

  it('waits for a request whose response has not arrived yet', async () => {
    let respond!: (r: Response) => void;
    globalThis.fetch = vi.fn(() => new Promise<Response>(r => { respond = r; })) as unknown as typeof fetch;
    const onDrift = vi.fn();
    defineSchema('/api/users', userSchema);
    init({ mode: 'silent', onDrift });

    void fetch('/api/users');
    const flushed = flush();
    let done = false;
    flushed.then(() => { done = true; });
    await new Promise(r => setTimeout(r, 10));
    expect(done).toBe(false);

    respond(new Response(JSON.stringify(driftedUser), { headers: { 'Content-Type': 'application/json' } }));
    await flushed;
    expect(onDrift).toHaveBeenCalledTimes(1);
  });

  it('does not wait for a request that failed', async () => {
    globalThis.fetch = vi.fn(async () => { throw new TypeError('offline'); }) as unknown as typeof fetch;
    defineSchema('/api/users', userSchema);
    init('silent');

    await expect(fetch('/api/users')).rejects.toThrow('offline');
    await expect(flush()).resolves.toBeUndefined();
  });

  it('also waits for checks started while it was waiting', async () => {
    const first = heldResponse(driftedUser);
    const second = heldResponse(driftedUser);
    const responses = [first.response, second.response];
    mockFetch(() => responses.shift()!);
    const onDrift = vi.fn();
    defineSchema('/api/users', userSchema);
    init({ mode: 'silent', onDrift });

    await fetch('/api/users');
    const flushed = flush();
    await fetch('/api/users');
    first.release();
    await new Promise(r => setTimeout(r, 0));
    second.release();
    await flushed;

    expect(onDrift).toHaveBeenCalledTimes(2);
  });

});

describe('errors inside a background check', () => {

  it('an onDrift that throws is logged, not left unhandled', async () => {
    mockFetch(() => new Response(JSON.stringify(driftedUser), {
      headers: { 'Content-Type': 'application/json' },
    }));
    defineSchema('/api/users', userSchema);
    init({ mode: 'silent', onDrift: () => { throw new Error('boom'); } });

    await expect(fetch('/api/users')).resolves.toBeInstanceOf(Response);
    await flush();

    expect(console.error).toHaveBeenCalledWith('[api-diff] Drift check failed:', expect.any(Error));
  });

  it('a body stream that errors is skipped quietly', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { controller.error(new Error('connection reset')); },
    });
    mockFetch(() => new Response(stream, { headers: { 'Content-Type': 'application/json' } }));
    const onDrift = vi.fn();
    defineSchema('/api/users', userSchema);
    init({ mode: 'silent', onDrift });

    await fetch('/api/users');
    await flush();

    expect(onDrift).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
  });

});

describe('config is fixed when the request is made', () => {

  it('re-running init() mid-check does not change how that check reports', async () => {
    const { response, release } = heldResponse(driftedUser);
    mockFetch(() => response);
    const first = vi.fn();
    const second = vi.fn();
    defineSchema('/api/users', userSchema);
    init({ mode: 'silent', onDrift: first });

    await fetch('/api/users');
    init({ mode: 'silent', onDrift: second });
    release();
    await flush();

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
  });

});

describe('JSON null bodies', () => {

  it('checks a null body against an object schema', async () => {
    mockFetch(() => new Response('null', { headers: { 'Content-Type': 'application/json' } }));
    const onDrift = vi.fn();
    defineSchema('/api/users', userSchema);
    init({ mode: 'silent', onDrift });

    await fetch('/api/users');
    await flush();

    expect(onDrift.mock.calls[0][1]).toEqual([
      expect.objectContaining({ field: 'root', expected: 'object', received: 'null' }),
    ]);
  });

  it('passes a null body when the schema allows it', async () => {
    mockFetch(() => new Response('null', { headers: { 'Content-Type': 'application/json' } }));
    const onDrift = vi.fn();
    defineSchema('/api/users/me', {
      type: ['object', 'null'],
      fields: { id: { type: 'string' }, name: { type: 'string' } },
    });
    init({ mode: 'silent', onDrift });

    await fetch('/api/users/me');
    await flush();

    expect(onDrift).not.toHaveBeenCalled();
  });

});
