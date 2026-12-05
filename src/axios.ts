import { findSchema } from './schema.js';
import { checkResponse, sampled, validateSampling } from './report.js';
import type { DedupeMemory } from './report.js';
import { record } from './learn.js';
import type { DiffMode, OnDriftCallback } from './types.js';

export interface AxiosAdapterConfig {
  mode?: DiffMode;
  strict?: boolean;
  ignore?: string[];
  maxResponseTime?: number;
  enabled?: boolean;
  onDrift?: OnDriftCallback;
  sampleRate?: number;
  dedupe?: number;
}

// marks an instance we've attached to and holds its current config.
// Symbol.for so the CJS and ESM builds recognise each other's state.
const ADAPTER_STATE = Symbol.for('api-diff.axios-adapter');

interface AdapterState {
  config: AxiosAdapterConfig;
  recent: DedupeMemory;
}

export function createAxiosAdapter<T extends AxiosLike>(
  axiosInstance: T,
  config: AxiosAdapterConfig = {}
): T {
  const tagged = axiosInstance as T & { [ADAPTER_STATE]?: AdapterState };
  validateSampling(config.sampleRate, config.dedupe);

  // already attached — swap in the new config instead of stacking interceptors
  const existing = tagged[ADAPTER_STATE];
  if (existing) {
    existing.config = config;
    existing.recent.clear();
    return axiosInstance;
  }

  if (config.enabled === false) return axiosInstance;

  const state: AdapterState = { config, recent: new Map() };
  tagged[ADAPTER_STATE] = state;

  // request interceptor — stamp start time onto config
  axiosInstance.interceptors.request.use((cfg: any) => {
    if (state.config.enabled !== false) cfg.__apiDiffStart = performance.now();
    return cfg;
  });

  // checks one response, throwing the drift error in throw mode
  const check = (response: AxiosResponse): void => {
    const {
      mode = 'warn',
      strict = false,
      ignore = [],
      maxResponseTime,
      enabled = true,
      onDrift,
      sampleRate,
      dedupe,
    } = state.config;

    if (!enabled) return;

    const report = { mode, strict, ignore, maxResponseTime, onDrift, sampleRate, dedupe, recent: state.recent };
    if (!sampled(report)) return;

    const url = extractUrl(response);
    const method = String(response.config?.method ?? 'get').toUpperCase();
    const status = response.status ?? 200;
    const data = response.data;

    // learn mode records every JSON response, with or without a schema
    if (mode === 'learn') {
      if (isJsonData(data)) record(url, method, status, data);
      return;
    }

    const entry = findSchema(url, method, status);
    if (!entry) return;
    if (!isJsonData(data)) return;

    checkResponse(data, { url, method, status, responseTime: extractResponseTime(response) }, entry, report);
  };

  axiosInstance.interceptors.response.use(
    (response: AxiosResponse) => {
      check(response);
      return response;
    },
    // 4xx / 5xx reject in Axios — their bodies are checked here, then the
    // original error carries on (or the drift error, in throw mode)
    (error: unknown) => {
      const response = (error as { response?: AxiosResponse } | null)?.response;
      if (response && typeof response === 'object') {
        try {
          check(response);
        } catch (driftError) {
          (driftError as { cause?: unknown }).cause = error;
          return Promise.reject(driftError);
        }
      }
      return Promise.reject(error);
    }
  );

  return axiosInstance;
}

// a parsed JSON body is a plain object or an array — skip anything else, such
// as the ArrayBuffer, Buffer, Blob or stream from a non-JSON responseType
function isJsonData(data: unknown): data is object {
  if (Array.isArray(data)) return true;
  if (typeof data !== 'object' || data === null) return false;
  const proto = Object.getPrototypeOf(data);
  return proto === Object.prototype || proto === null;
}

function extractUrl(response: AxiosResponse): string {
  const config = response.config ?? {};
  const base = (config.baseURL ?? '').replace(/\/+$/, '');
  const path = config.url ?? '';
  if (path.startsWith('http')) return path;
  if (!base) return path;
  // join the way Axios does — exactly one slash between baseURL and url
  return path ? `${base}/${path.replace(/^\/+/, '')}` : base;
}

function extractResponseTime(response: AxiosResponse): number {
  const start = (response.config as any)?.__apiDiffStart;
  return start ? Math.round(performance.now() - start) : 0;
}

// minimal Axios type surface — avoids requiring @types/axios as a dependency
interface AxiosResponse {
  data: unknown;
  status?: number;
  config: Record<string, any>;
}

interface AxiosLike {
  interceptors: {
    request: {
      use(onFulfilled: (config: any) => any): number;
    };
    response: {
      // `any` here so a real Axios instance (whose response type carries
      // status, headers, etc.) is assignable — the handler itself only
      // relies on the AxiosResponse fields above
      use(
        onFulfilled: (response: any) => any,
        onRejected: (error: unknown) => Promise<never>
      ): number;
    };
  };
}
