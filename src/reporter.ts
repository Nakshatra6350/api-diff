import { nativeFetch } from './interceptor.js';
import type { DriftContext, DriftItem, OnDriftCallback } from './types.js';

// one drift report, as the reporter sends it
export interface DriftEvent extends DriftContext {
  url: string;
  drifts: DriftItem[];
  timestamp: number;
}

export interface ReporterOptions {
  // where to POST { events: DriftEvent[] }
  endpoint: string;
  // send once this many events are queued (default 20)
  batchSize?: number;
  // send queued events at most this many ms after the first one (default 10000)
  flushInterval?: number;
  // events kept while waiting to send; the oldest are dropped past this (default 100)
  maxQueue?: number;
}

export interface Reporter extends OnDriftCallback {
  // send everything queued now
  flush(): void;
  // send what is queued, then stop listening for page hide
  stop(): void;
}

function sameOrigin(endpoint: string): boolean {
  if (typeof location === 'undefined') return true;
  try {
    return new URL(endpoint, location.href).origin === location.origin;
  } catch {
    return false;
  }
}

// a batching onDrift callback that sends reports to your endpoint with
// navigator.sendBeacon — which survives the page closing — or fetch where
// there is no sendBeacon (Node, SSR) or the beacon is refused
export function createReporter(options: ReporterOptions): Reporter {
  const { endpoint, batchSize = 20, flushInterval = 10_000, maxQueue = 100 } = options;
  if (typeof endpoint !== 'string' || endpoint === '') {
    throw new TypeError('[api-diff] createReporter needs an endpoint');
  }

  let queue: DriftEvent[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  const send = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (queue.length === 0) return;

    const body = JSON.stringify({ events: queue });
    queue = [];

    if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      // browsers refuse a cross-origin beacon with a JSON content type, so
      // other origins get the same JSON as text/plain
      const payload = sameOrigin(endpoint) ? new Blob([body], { type: 'application/json' }) : body;
      try {
        if (navigator.sendBeacon(endpoint, payload)) return;
      } catch {
        // fall through to fetch
      }
    }

    const fetchFn = nativeFetch();
    if (typeof fetchFn !== 'function') return;
    fetchFn(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: true,
    }).catch(() => {
      // reporting is best effort — a failed send must not break the app
    });
  };

  const onHide = (): void => {
    if (typeof document === 'undefined' || document.visibilityState === 'hidden') send();
  };

  if (typeof addEventListener === 'function') {
    addEventListener('pagehide', send);
    addEventListener('visibilitychange', onHide);
  }

  const reporter = ((url: string, drifts: DriftItem[], context: DriftContext) => {
    queue.push({ url, drifts, ...context, timestamp: Date.now() });
    if (queue.length > maxQueue) queue.splice(0, queue.length - maxQueue);

    if (queue.length >= batchSize) {
      send();
    } else if (timer === undefined) {
      timer = setTimeout(send, flushInterval);
      // don't keep a Node process alive just to send a report
      (timer as { unref?: () => void }).unref?.();
    }
  }) as Reporter;

  reporter.flush = send;
  reporter.stop = () => {
    send();
    if (typeof removeEventListener === 'function') {
      removeEventListener('pagehide', send);
      removeEventListener('visibilitychange', onHide);
    }
  };

  return reporter;
}
