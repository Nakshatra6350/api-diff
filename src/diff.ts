import { classifySeverity } from './severity.js';
import { isNode } from './schema.js';
import type { ApiSchema, DriftItem, DiffResult, FieldMap, SchemaNode } from './types.js';

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// turns ignore patterns into one test, compiled once per diff
function compileIgnore(ignore: string[]): (path: string) => boolean {
  if (ignore.length === 0) return () => false;

  const exact = new Set<string>();
  const bare = new Set<string>();
  const rootOnly = new Set<string>();
  const wildcards: RegExp[] = [];

  for (const pattern of ignore) {
    // 1. exact full path — 'user.createdOnDate' or 'users[0].createdOnDate'
    exact.add(pattern);
    // 2. bare field name — 'updatedAt' matches at any depth
    if (!pattern.includes('.') && !pattern.includes('[')) bare.add(pattern);
    // 3. root-level prefix — 'root.createdOnDate' matches only the top-level key
    if (pattern.startsWith('root.')) rootOnly.add(pattern.slice('root.'.length));
    // 4. array wildcard — 'users[*].createdOnDate' matches every index
    if (pattern.includes('[*]')) {
      const source = pattern.split('[*]').map(escapeRegex).join('\\[\\d+\\]');
      wildcards.push(new RegExp(`^${source}$`));
    }
  }

  return (path: string) => {
    if (exact.has(path)) return true;
    // trailing field name, without array indexes — 'users[0].name' → 'name'
    const fieldName = path.split('.').pop()?.replace(/\[\d+\].*/, '') ?? '';
    if (bare.has(fieldName)) return true;
    if (rootOnly.has(path) && !path.includes('.') && !path.includes('[')) return true;
    return wildcards.some(regex => regex.test(path));
  };
}

// typeof, but with 'array' and 'null' told apart from 'object'
function typeOf(value: unknown): string {
  if (Array.isArray(value)) return 'array';
  if (value === null) return 'null';
  return typeof value;
}

function typeLabel(node: SchemaNode): string {
  return Array.isArray(node.type) ? node.type.join(' | ') : (node.type as string);
}

function formatValue(value: unknown): string {
  return typeof value === 'string' ? JSON.stringify(value) : String(value);
}

const hasOwn = (obj: object, key: string) => Object.prototype.hasOwnProperty.call(obj, key);

interface Walk {
  drifts: DriftItem[];
  strict: boolean;
  isIgnored: (path: string) => boolean;
}

function push(walk: Walk, raw: Omit<DriftItem, 'driftSeverity'>): void {
  walk.drifts.push({ ...raw, driftSeverity: classifySeverity(raw) });
}

const childPath = (path: string, key: string) => (path ? `${path}.${key}` : key);

// a node, or a field map standing for an object with those fields
function checkShape(walk: Walk, value: unknown, shape: SchemaNode | FieldMap, path: string): void {
  if (isNode(shape)) checkNode(walk, value, shape, path);
  else checkNode(walk, value, { type: 'object', fields: shape }, path);
}

function checkNode(walk: Walk, value: unknown, node: SchemaNode, path: string): void {
  const types: readonly string[] = Array.isArray(node.type) ? node.type : [node.type];
  const actual = typeOf(value);

  if (!types.includes(actual)) {
    push(walk, {
      field: path || 'root',
      expected: typeLabel(node),
      received: actual,
      severity: 'type_mismatch',
    });
    return;
  }

  // enum limits the non-null values — type: ['string', 'null'] with an enum
  // still accepts null
  if (node.enum && value !== null && !node.enum.some(allowed => allowed === value)) {
    push(walk, {
      field: path || 'root',
      expected: `one of ${node.enum.map(formatValue).join(' | ')}`,
      received: formatValue(value),
      severity: 'enum_mismatch',
    });
    return;
  }

  if (actual === 'object') {
    checkObject(walk, value as Record<string, unknown>, node, path);
  } else if (actual === 'array' && node.items) {
    const items = node.items;
    (value as unknown[]).forEach((item, index) => {
      const itemPath = `${path}[${index}]`;
      if (!walk.isIgnored(itemPath)) checkShape(walk, item, items, itemPath);
    });
  }
}

function checkObject(walk: Walk, obj: Record<string, unknown>, node: SchemaNode, path: string): void {
  const { fields, additionalProperties } = node;

  // an object with nothing described inside it is not looked into
  if (!fields && !additionalProperties) return;

  if (fields) {
    for (const [key, def] of Object.entries(fields)) {
      const fullKey = childPath(path, key);
      if (walk.isIgnored(fullKey)) continue;

      if (!hasOwn(obj, key)) {
        if (def.required !== false) {
          push(walk, {
            field: fullKey,
            expected: typeLabel(def),
            received: 'missing',
            severity: 'missing',
          });
        }
        continue;
      }

      checkNode(walk, obj[key], def, fullKey);
    }
  }

  // keys the schema doesn't list — checked against additionalProperties,
  // or reported as unexpected in strict mode
  if (!additionalProperties && !walk.strict) return;

  for (const key of Object.keys(obj)) {
    if (fields && hasOwn(fields, key)) continue;
    const fullKey = childPath(path, key);
    if (walk.isIgnored(fullKey)) continue;

    if (additionalProperties) {
      checkShape(walk, obj[key], additionalProperties, fullKey);
    } else {
      push(walk, {
        field: fullKey,
        expected: 'not in schema',
        received: typeOf(obj[key]),
        severity: 'unexpected',
      });
    }
  }
}

export function diffResponse(
  data: unknown,
  schema: ApiSchema,
  prefix = '',
  strict = false,
  ignore: string[] = []
): DiffResult {
  const walk: Walk = { drifts: [], strict, isIgnored: compileIgnore(ignore) };
  checkShape(walk, data, schema, prefix);
  return { passed: walk.drifts.length === 0, drifts: walk.drifts };
}
