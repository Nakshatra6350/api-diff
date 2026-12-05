import type {
  ApiSchema,
  FieldMap,
  SchemaNode,
  SchemaOptions,
  StatusPattern,
} from './types.js';

export interface SchemaEntry {
  pattern: string;
  regex: RegExp;
  schema: ApiSchema;
  methods?: string[];
  statuses?: StatusPattern[];
  strict?: boolean;
  ignore?: string[];
  // pattern + methods + statuses — defining the same key again replaces it
  key: string;
}

const registry: SchemaEntry[] = [];

const FIELD_TYPES = new Set(['string', 'number', 'boolean', 'array', 'object', 'null']);
const NODE_KEYS = new Set(['type', 'required', 'enum', 'fields', 'items', 'additionalProperties']);

// keys people bring over from JSON Schema / OpenAPI, and what to write instead
const KEY_HINTS: Record<string, string> = {
  nullable: `list the types instead, e.g. type: ['string', 'null']`,
  properties: 'use "fields"',
  optional: 'use required: false',
};

function patternToRegex(pattern: string): RegExp {
  const safe = pattern
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\\\*/g, '[^/]+')
    .replace(/:([a-zA-Z_][a-zA-Z0-9_]*)/g, '[^/]+');

  return new RegExp(`^${safe}($|\\?)`);
}

// a node's `type` is a string or a list of strings; in a field map every
// value is an object, so a field that happens to be called "type" is not
// mistaken for a node
export function isNode(shape: SchemaNode | FieldMap): shape is SchemaNode {
  const type = (shape as { type?: unknown }).type;
  return typeof type === 'string' || Array.isArray(type);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateShape(shape: unknown, path: string, fail: (path: string, msg: string) => never): void {
  if (!isPlainObject(shape)) fail(path, 'expected a schema object');
  if (isNode(shape as SchemaNode | FieldMap)) {
    validateNode(shape, path, fail);
  } else {
    validateFields(shape, path, fail);
  }
}

function validateFields(fields: unknown, path: string, fail: (path: string, msg: string) => never): void {
  if (!isPlainObject(fields)) fail(path, 'expected an object of fields');
  for (const [key, node] of Object.entries(fields as Record<string, unknown>)) {
    validateNode(node, path === 'root' ? key : `${path}.${key}`, fail);
  }
}

function validateNode(node: unknown, path: string, fail: (path: string, msg: string) => never): void {
  if (!isPlainObject(node)) fail(path, `expected an object like { type: 'string' }`);
  const n = node as Record<string, unknown>;

  for (const key of Object.keys(n)) {
    if (!NODE_KEYS.has(key)) {
      const hint = KEY_HINTS[key];
      fail(path, `unknown key "${key}"${hint ? ` — ${hint}` : ''}`);
    }
  }

  if (n.type === undefined) fail(path, 'missing "type"');
  const types = Array.isArray(n.type) ? n.type : [n.type];
  if (types.length === 0) fail(path, '"type" must list at least one type');
  for (const type of types) {
    if (typeof type !== 'string' || !FIELD_TYPES.has(type)) {
      fail(path, `unknown type ${JSON.stringify(type)}`);
    }
  }

  if (n.required !== undefined && typeof n.required !== 'boolean') {
    fail(path, '"required" must be true or false');
  }
  if (n.enum !== undefined) {
    if (!Array.isArray(n.enum)) fail(path, '"enum" must be an array of allowed values');
    for (const value of n.enum as unknown[]) {
      if (value !== null && !['string', 'number', 'boolean'].includes(typeof value)) {
        fail(path, '"enum" values must be strings, numbers, booleans or null');
      }
    }
  }
  if (n.fields !== undefined) validateFields(n.fields, path, fail);
  if (n.items !== undefined) validateShape(n.items, `${path}[]`, fail);
  if (n.additionalProperties !== undefined) {
    validateShape(n.additionalProperties, `${path}.*`, fail);
  }
}

function normalizeMethods(method: SchemaOptions['method'], fail: (msg: string) => never): string[] | undefined {
  if (method === undefined) return undefined;
  const list = (Array.isArray(method) ? method : [method]) as unknown[];
  if (list.length === 0) fail('"method" must name at least one method');
  const methods = list.map(m => {
    if (typeof m !== 'string' || m.trim() === '') fail(`invalid method ${JSON.stringify(m)}`);
    return (m as string).trim().toUpperCase();
  });
  return [...new Set(methods)].sort();
}

function normalizeStatuses(status: SchemaOptions['status'], fail: (msg: string) => never): StatusPattern[] | undefined {
  if (status === undefined) return undefined;
  const list = (Array.isArray(status) ? status : [status]) as unknown[];
  if (list.length === 0) fail('"status" must list at least one status');
  for (const s of list) {
    const ok =
      (typeof s === 'number' && Number.isInteger(s) && s >= 100 && s <= 599) ||
      (typeof s === 'string' && /^[1-5]xx$/.test(s));
    if (!ok) fail(`invalid status ${JSON.stringify(s)} — use a code like 404 or a class like '4xx'`);
  }
  return [...new Set(list as StatusPattern[])].sort((a, b) => String(a).localeCompare(String(b)));
}

export function defineSchema(
  pattern: string,
  schema: ApiSchema,
  options: SchemaOptions = {}
): void {
  const fail = (msg: string): never => {
    throw new TypeError(`[api-diff] Invalid schema for ${pattern}: ${msg}`);
  };

  validateShape(schema, 'root', (path, msg) =>
    fail(path === 'root' ? msg : `${msg} (at ${path})`)
  );

  const methods = normalizeMethods(options.method, fail);
  const statuses = normalizeStatuses(options.status, fail);
  const key = `${pattern} ${methods?.join(',') ?? '*'} ${statuses?.join(',') ?? '*'}`;

  const entry: SchemaEntry = {
    pattern,
    regex: patternToRegex(pattern),
    schema,
    methods,
    statuses,
    strict: options.strict,
    ignore: options.ignore,
    key,
  };

  // same url + method + status again — replace it where it stands
  const existing = registry.findIndex(e => e.key === key);
  if (existing === -1) registry.push(entry);
  else registry[existing] = entry;
}

// strings to test against each registered pattern
function normalizeUrl(url: string): string[] {
  try {
    // full URL — 'https://api.example.com/api/users?x=1' → '/api/users'
    const parsed = new URL(url);
    // also keep origin + path so schemas registered as full URLs still match
    return [parsed.pathname, `${parsed.origin}${parsed.pathname}`];
  } catch {
    // relative path — strip query string and hash
    return [url.split(/[?#]/)[0]];
  }
}

function matchesStatus(pattern: StatusPattern, status: number): boolean {
  if (typeof pattern === 'number') return pattern === status;
  return Math.floor(status / 100) === Number(pattern[0]);
}

// the most specific matching entry: url + method + status beats url + status,
// which beats url + method, which beats url alone. Ties go to the first defined.
export function findSchema(url: string, method: string, status: number): SchemaEntry | undefined {
  const candidates = normalizeUrl(url);
  const upperMethod = method.toUpperCase();

  let best: SchemaEntry | undefined;
  let bestScore = -1;

  for (const entry of registry) {
    if (entry.methods && !entry.methods.includes(upperMethod)) continue;
    if (entry.statuses && !entry.statuses.some(p => matchesStatus(p, status))) continue;
    if (!candidates.some(candidate => entry.regex.test(candidate))) continue;

    const score = (entry.statuses ? 2 : 0) + (entry.methods ? 1 : 0);
    if (score > bestScore) {
      best = entry;
      bestScore = score;
    }
  }
  return best;
}

// the first registered pattern the URL matches, whatever its method or status
export function matchPattern(url: string): string | undefined {
  const candidates = normalizeUrl(url);
  return registry.find(entry => candidates.some(c => entry.regex.test(c)))?.pattern;
}

export function getSchema(url: string, method = 'GET', status = 200): ApiSchema | undefined {
  return findSchema(url, method, status)?.schema;
}

export function clearRegistry(): void {
  registry.length = 0;
}
