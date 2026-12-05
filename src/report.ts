import { diffResponse } from './diff.js';
import { severityLabel } from './severity.js';
import type { SchemaEntry } from './schema.js';
import type { DiffMode, DriftContext, OnDriftCallback } from './types.js';

// drift signature → when it may be reported again, and how many were held back.
// Each init() and each Axios instance keeps its own
export type DedupeMemory = Map<string, { until: number; suppressed: number }>;

export interface ReportConfig {
  mode: DiffMode;
  strict: boolean;
  ignore: string[];
  maxResponseTime?: number;
  onDrift?: OnDriftCallback;
  sampleRate?: number;
  dedupe?: number;
  recent?: DedupeMemory;
}

export interface ResponseInfo {
  url: string;
  method: string;
  status: number;
  responseTime: number;
}

// most distinct drifts remembered for dedupe — the oldest is forgotten first
const MAX_DEDUPE_KEYS = 1000;

export function validateSampling(sampleRate: unknown, dedupe: unknown): void {
  if (sampleRate !== undefined && !(typeof sampleRate === 'number' && sampleRate >= 0 && sampleRate <= 1)) {
    throw new RangeError(`[api-diff] sampleRate must be a number from 0 to 1, got ${String(sampleRate)}`);
  }
  if (dedupe !== undefined && !(typeof dedupe === 'number' && dedupe >= 0 && Number.isFinite(dedupe))) {
    throw new RangeError(`[api-diff] dedupe must be a number of milliseconds, got ${String(dedupe)}`);
  }
}

// whether this response is one of the sampled ones. Throw mode checks all
export function sampled(config: ReportConfig): boolean {
  if (config.mode === 'throw' || config.sampleRate === undefined || config.sampleRate >= 1) return true;
  return Math.random() < config.sampleRate;
}

// undefined while the same report is inside its dedupe window, otherwise how
// many identical reports were held back since it was last let through
function dedupe(memory: DedupeMemory, signature: string, window: number): number | undefined {
  const now = Date.now();
  const recent = memory.get(signature);
  if (recent && now < recent.until) {
    recent.suppressed += 1;
    return undefined;
  }
  memory.delete(signature);
  if (memory.size >= MAX_DEDUPE_KEYS) {
    memory.delete(memory.keys().next().value as string);
  }
  memory.set(signature, { until: now + window, suppressed: 0 });
  return recent?.suppressed ?? 0;
}

// diffs one response body and reports drift / slowness the way `mode` says.
// Throws in throw mode, so callers decide what that rejects.
export function checkResponse(
  data: unknown,
  response: ResponseInfo,
  entry: SchemaEntry,
  config: ReportConfig
): void {
  const { url, method, status, responseTime } = response;

  // per-endpoint strict / ignore win over the global ones
  const strict = entry.strict ?? config.strict;
  const ignore = entry.ignore ?? config.ignore;

  const result = diffResponse(data, entry.schema, '', strict, ignore);

  // check response time breach even if schema passed
  const isSlowBreach =
    config.maxResponseTime !== undefined && responseTime > config.maxResponseTime;

  if (result.passed && !isSlowBreach) return;

  let suppressed = 0;
  if (config.dedupe && config.recent && config.mode !== 'throw') {
    const signature = [
      method,
      entry.pattern,
      status,
      isSlowBreach ? 'slow' : '',
      ...result.drifts.map(d => `${d.field}|${d.severity}|${d.received}`),
    ].join('\n');
    const held = dedupe(config.recent, signature, config.dedupe);
    if (held === undefined) return;
    suppressed = held;
  }

  // attach responseTime to every drift item as raw number in ms
  const driftsWithTime = result.drifts.map(d => ({ ...d, responseTime }));

  if (config.onDrift) {
    const context: DriftContext = {
      method,
      status,
      pattern: entry.pattern,
      responseTime,
      slow: isSlowBreach,
      suppressed,
    };
    config.onDrift(url, driftsWithTime, context);
  }

  const parts: string[] = [];

  if (isSlowBreach) {
    parts.push(
      `[api-diff] Slow response on ${url} — ${responseTime}ms exceeded maxResponseTime of ${config.maxResponseTime}ms`
    );
  }

  if (!result.passed) {
    const driftLines = driftsWithTime
      .map(d =>
        `  ${severityLabel(d.driftSeverity)}  ${d.field}: expected ${d.expected}, got ${d.received}`
      )
      .join('\n');
    const repeats = suppressed > 0 ? `, ${suppressed} more like it held back` : '';
    parts.push(
      `[api-diff] Contract drift on ${url} (${responseTime}ms${repeats}):\n${driftLines}`
    );
  }

  const msg = parts.join('\n');

  if (config.mode === 'warn') console.warn(msg);
  else if (config.mode === 'throw') throw new Error(msg);
}
