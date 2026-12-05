import { matchPattern } from './schema.js';
import type { ApiSchema, FieldMap, FieldType, SchemaNode, StatusPattern } from './types.js';

// everything seen at one position in the responses of one endpoint
interface Shape {
  types: Set<FieldType>;
  // objects with at least one ordinary key, and objects with no keys at all
  plainObjects: number;
  emptyObjects: number;
  // per key: its shape, and how many plain objects had it
  fields: Map<string, { shape: Shape; present: number }>;
  // objects whose keys are all ids ({ "17": …, "42": … }) — their values
  idKeyedObjects: number;
  mapValues?: Shape;
  items?: Shape;
}

interface Learned {
  url: string;
  method: string;
  status: StatusPattern;
  samples: number;
  shape: Shape;
}

export interface LearnedSchema {
  url: string;
  method: string;
  status: StatusPattern;
  // how many responses the schema was learned from
  samples: number;
  schema: ApiSchema;
}

const learned = new Map<string, Learned>();

const TYPE_ORDER: FieldType[] = ['string', 'number', 'boolean', 'object', 'array', 'null'];

// numbers, UUIDs and Mongo ObjectIds — path segments and object keys that
// name a record rather than a field
function isId(s: string): boolean {
  return (
    /^\d+$/.test(s) ||
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s) ||
    /^[0-9a-f]{24}$/i.test(s)
  );
}

function newShape(): Shape {
  return { types: new Set(), plainObjects: 0, emptyObjects: 0, fields: new Map(), idKeyedObjects: 0 };
}

function typeOf(value: unknown): FieldType | undefined {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  const t = typeof value;
  return t === 'string' || t === 'number' || t === 'boolean' || t === 'object' ? t : undefined;
}

function observe(shape: Shape, value: unknown): void {
  const type = typeOf(value);
  if (!type) return;
  shape.types.add(type);

  if (type === 'array') {
    shape.items ??= newShape();
    for (const item of value as unknown[]) observe(shape.items, item);
  } else if (type === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj);
    if (keys.length === 0) {
      shape.emptyObjects += 1;
    } else if (keys.every(isId)) {
      shape.idKeyedObjects += 1;
      shape.mapValues ??= newShape();
      for (const key of keys) observe(shape.mapValues, obj[key]);
    } else {
      shape.plainObjects += 1;
      for (const key of keys) {
        let field = shape.fields.get(key);
        if (!field) {
          field = { shape: newShape(), present: 0 };
          shape.fields.set(key, field);
        }
        field.present += 1;
        observe(field.shape, obj[key]);
      }
    }
  }
}

// a URL as a pattern: a registered pattern it matches, or its path with id
// segments replaced — '/api/users/42?x=1' → '/api/users/:id'
function toPattern(url: string): string {
  const registered = matchPattern(url);
  if (registered) return registered;

  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    path = url.split(/[?#]/)[0];
  }

  let ids = 0;
  return path
    .split('/')
    .map(segment => {
      if (!isId(segment)) return segment;
      ids += 1;
      return ids === 1 ? ':id' : `:id${ids}`;
    })
    .join('/');
}

export function record(url: string, method: string, status: number, data: unknown): void {
  const pattern = toPattern(url);
  const upperMethod = method.toUpperCase();
  // all 2xx shapes are one schema; any other status gets its own
  const statusKey: StatusPattern = status >= 200 && status < 300 ? '2xx' : status;
  const key = `${upperMethod} ${pattern} ${statusKey}`;

  let entry = learned.get(key);
  if (!entry) {
    entry = { url: pattern, method: upperMethod, status: statusKey, samples: 0, shape: newShape() };
    learned.set(key, entry);
  }
  entry.samples += 1;
  observe(entry.shape, data);
}

// ── turning shapes into schemas ───────────────────────────────

function toNode(shape: Shape): SchemaNode {
  const types = TYPE_ORDER.filter(t => shape.types.has(t));
  const node: SchemaNode = { type: types.length === 1 ? types[0] : types };

  if (shape.types.has('object')) {
    const fields = toFields(shape);
    if (fields) node.fields = fields;
    // keyed only by ids — a map, not a record
    if (!fields && shape.mapValues && shape.mapValues.types.size > 0) {
      node.additionalProperties = toShape(shape.mapValues);
    }
  }

  if (shape.types.has('array') && shape.items && shape.items.types.size > 0) {
    node.items = toShape(shape.items);
  }

  return node;
}

function toFields(shape: Shape): FieldMap | undefined {
  if (shape.fields.size === 0) return undefined;
  const objects = shape.plainObjects + shape.emptyObjects;
  const fields: FieldMap = {};
  for (const [key, { shape: fieldShape, present }] of shape.fields) {
    const node = toNode(fieldShape);
    // missing from some responses — not required
    fields[key] = present < objects ? { ...node, required: false } : node;
  }
  return fields;
}

// a plain object is written as its field map; anything else as a node
function toShape(shape: Shape): SchemaNode | FieldMap {
  const node = toNode(shape);
  if (node.type === 'object' && node.fields && !node.additionalProperties) return node.fields;
  return node;
}

export function learnedSchemas(): LearnedSchema[] {
  return [...learned.values()]
    .sort((a, b) =>
      a.url.localeCompare(b.url) ||
      a.method.localeCompare(b.method) ||
      String(a.status).localeCompare(String(b.status))
    )
    .map(entry => ({
      url: entry.url,
      method: entry.method,
      status: entry.status,
      samples: entry.samples,
      schema: toShape(entry.shape),
    }));
}

export function clearLearned(): void {
  learned.clear();
}

// ── as code ───────────────────────────────────────────────────

function quote(s: string): string {
  return `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

function key(k: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(k) ? k : quote(k);
}

function literal(value: unknown, indent: string): string {
  if (typeof value === 'string') return quote(value);
  if (Array.isArray(value)) return `[${value.map(v => literal(v, indent)).join(', ')}]`;
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value);
    if (entries.length === 0) return '{}';
    // on one line when it fits, otherwise one entry per line
    const inline = `{ ${entries.map(([k, v]) => `${key(k)}: ${literal(v, indent)}`).join(', ')} }`;
    if (indent.length + inline.length <= 72 && !inline.includes('\n')) return inline;
    const inner = indent + '  ';
    return `{\n${entries.map(([k, v]) => `${inner}${key(k)}: ${literal(v, inner)},`).join('\n')}\n${indent}}`;
  }
  return String(value);
}

export function learnedCode(): string {
  return learnedSchemas()
    .map(({ url, method, status, samples, schema }) => {
      const options = literal({ method, status }, '');
      const noun = samples === 1 ? 'response' : 'responses';
      return `// ${method} ${url} ${status} — ${samples} ${noun}\ndefineSchema(${quote(url)}, ${literal(schema, '')}, ${options});`;
    })
    .join('\n\n');
}

// what learn mode has seen, as schemas — or as defineSchema() code to paste
export function exportSchemas(): LearnedSchema[];
export function exportSchemas(options: { format: 'code' }): string;
export function exportSchemas(options?: { format?: 'code' }): LearnedSchema[] | string {
  return options?.format === 'code' ? learnedCode() : learnedSchemas();
}
