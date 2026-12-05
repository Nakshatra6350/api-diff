import { findSchema } from './schema.js';
import { checkResponse, sampled, validateSampling } from './report.js';
import { record } from './learn.js';
import type { ReportConfig } from './report.js';
import type { DiffMode, InitConfig } from './types.js';

// tags our interceptor and points at the fetch it wraps.
// Symbol.for so the CJS and ESM builds recognise each other's interceptor.
const INTERCEPTOR_TAG = Symbol.for('api-diff.interceptor');

type TaggedFetch = typeof fetch & { [INTERCEPTOR_TAG]?: typeof fetch };

// responses larger than this are not inspected — reading a clone buffers it
const MAX_INSPECT_BYTES = 1024 * 1024; // 1MB

let _config: ReportConfig = { mode: 'warn', strict: false, ignore: [] };
let _active: typeof fetch | undefined;

// requests still waiting for their response, and checks still running after
// their fetch resolved (warn / silent mode) — what flush() waits for
const _pending = new Set<Promise<unknown>>();

// the fetch underneath any api-diff interceptors, for requests api-diff makes
// itself (the reporter) so they are never checked or learned
export function nativeFetch(): typeof fetch {
  let current = globalThis.fetch as TaggedFetch;
  while (current?.[INTERCEPTOR_TAG]) {
    current = current[INTERCEPTOR_TAG];
  }
  return current;
}

// peel every api-diff interceptor off globalThis.fetch
function unwrap(): void {
  let current = globalThis.fetch as TaggedFetch | undefined;
  while (current?.[INTERCEPTOR_TAG]) {
    current = current[INTERCEPTOR_TAG];
  }
  if (current && current !== globalThis.fetch) {
    globalThis.fetch = current;
  }
  _active = undefined;
}

function isJson(response: Response): boolean {
  // 'application/json; charset=utf-8' → 'application/json'
  const contentType = (response.headers.get('content-type') ?? '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  return contentType === 'application/json' || contentType.endsWith('+json');
}

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

// init.method wins over a Request's own method, as in fetch itself
function requestMethod(input: Parameters<typeof fetch>[0], init?: RequestInit): string {
  if (init?.method) return init.method.toUpperCase();
  if (typeof input === 'object' && !(input instanceof URL) && input.method) {
    return input.method.toUpperCase();
  }
  return 'GET';
}

// reads the body of a clone, giving up once it passes MAX_INSPECT_BYTES —
// covers chunked responses with no Content-Length, and a Content-Length that
// undercounts the decoded body (e.g. gzip). undefined means the cap was hit.
async function readCappedBody(copy: Response): Promise<string | undefined> {
  const body = copy.body;
  if (!body) return '';

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_INSPECT_BYTES) {
      // stop pulling into our copy — the app's copy keeps streaming.
      // not awaited: cancelling one half of a clone only settles once the
      // other half is finished too, which may be never
      reader.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(value);
  }

  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

// reads and parses the clone, then hands the data to `use`
async function inspect(
  copy: Response,
  url: string,
  config: ReportConfig,
  use: (data: unknown) => void
): Promise<void> {
  let data: unknown;
  try {
    const text = await readCappedBody(copy);
    if (text === undefined) {
      if (config.mode !== 'silent') {
        console.warn(
          `[api-diff] Skipped large response on ${url} — body exceeds inspection limit of ${MAX_INSPECT_BYTES} bytes`
        );
      }
      return;
    }
    data = JSON.parse(text);
  } catch {
    // body could not be read or is not valid JSON — skip
    if (config.mode === 'warn') {
      console.debug(`[api-diff] Skipped unparseable JSON response on ${url}`);
    }
    return;
  }

  use(data);
}

// runs a check after its fetch has already resolved. Nothing awaits it, so
// anything it throws (an onDrift callback, say) is logged rather than lost
function track(check: Promise<void>): void {
  const tracked: Promise<void> = check
    .catch(err => {
      console.error('[api-diff] Drift check failed:', err);
    })
    .finally(() => {
      _pending.delete(tracked);
    });
  _pending.add(tracked);
}

export function init(config: DiffMode | InitConfig = 'warn'): void {
  const options: InitConfig = typeof config === 'string' ? { mode: config } : config;
  validateSampling(options.sampleRate, options.dedupe);

  _config = {
    mode: options.mode ?? 'warn',
    onDrift: options.onDrift,
    strict: options.strict ?? false,
    ignore: options.ignore ?? [],
    maxResponseTime: options.maxResponseTime,
    sampleRate: options.sampleRate,
    dedupe: options.dedupe,
    recent: new Map(),
  };

  // remove any interceptor from a previous init() so we never wrap ourselves
  unwrap();

  // if disabled, leave fetch untouched
  if (options.enabled === false) return;

  const originalFetch = globalThis.fetch;

  const interceptor: TaggedFetch = function (...args: Parameters<typeof fetch>) {
    // restored, but something else still holds a reference to us — pass through
    if (_active !== interceptor) return originalFetch(...args);

    // flush() waits for this request from now on: until its response is back
    // and any check is tracked on its own (or, in throw mode, done)
    const request = intercept(args);
    const settled = request.then(() => {}, () => {});
    _pending.add(settled);
    settled.then(() => _pending.delete(settled));
    return request;
  };

  async function intercept(args: Parameters<typeof fetch>): Promise<Response> {
    // the config this request is checked with, even if init() runs again meanwhile
    const config = _config;

    const start = performance.now();
    const response = await originalFetch(...args);
    const responseTime = Math.round(performance.now() - start);

    const url = requestUrl(args[0]);
    const method = requestMethod(args[0], args[1]);
    // learn mode records every JSON response, with or without a schema
    const learning = config.mode === 'learn';
    const entry = learning ? undefined : findSchema(url, method, response.status);
    if (!learning && !entry) return response;
    if (!sampled(config)) return response;

    // 204 / 304 never carry a body — nothing to inspect
    if (response.status === 204 || response.status === 304) return response;

    if (!isJson(response)) {
      // non-JSON response — skip silently, debug log in warn mode
      if (config.mode === 'warn') {
        console.debug(`[api-diff] Skipped non-JSON response on ${url}`);
      }
      return response;
    }

    // declared too large — skip without cloning. A missing (→ 0) or
    // unparseable (→ NaN) Content-Length falls through to the streamed cap
    const contentLength = Number(response.headers.get('content-length'));
    if (contentLength > MAX_INSPECT_BYTES) {
      if (config.mode !== 'silent') {
        console.warn(
          `[api-diff] Skipped large response on ${url} — ${contentLength} bytes exceeds inspection limit of ${MAX_INSPECT_BYTES} bytes`
        );
      }
      return response;
    }

    // clone before handing the response back, while its body is still unread
    let copy: Response;
    try {
      copy = response.clone();
    } catch {
      return response;
    }

    const check = inspect(copy, url, config, data => {
      if (entry) checkResponse(data, { url, method, status: response.status, responseTime }, entry, config);
      else record(url, method, response.status, data);
    });

    // throw mode has to reject this fetch, so it waits for the check.
    // warn / silent hand the response back now and check alongside the app
    if (config.mode === 'throw') {
      await check;
    } else {
      track(check);
    }

    return response;
  }

  interceptor[INTERCEPTOR_TAG] = originalFetch;
  _active = interceptor;
  globalThis.fetch = interceptor;
}

export function restore(): void {
  unwrap();
}

export function isActive(): boolean {
  return _active !== undefined;
}

// resolves once every request made so far has its response and has been
// checked — for tests, where warn / silent mode no longer hold the fetch
// until the check is done
export async function flush(): Promise<void> {
  while (_pending.size > 0) {
    await Promise.all(_pending);
  }
}
