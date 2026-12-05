import { describe, it, expect } from 'vitest';
import { diffResponse } from '../src/diff.js';
import type { ApiSchema } from '../src/index.js';

const fields = (result: ReturnType<typeof diffResponse>) =>
  result.drifts.map(d => [d.field, d.expected, d.received]);

// ── type lists (nullable) ─────────────────────────────────────

describe('type lists', () => {

  const schema: ApiSchema = {
    id:       { type: 'string' },
    nickname: { type: ['string', 'null'] },
  };

  it('accepts any of the listed types', () => {
    expect(diffResponse({ id: '1', nickname: 'nak' }, schema).passed).toBe(true);
    expect(diffResponse({ id: '1', nickname: null }, schema).passed).toBe(true);
  });

  it('reports the full list when none match', () => {
    const result = diffResponse({ id: '1', nickname: 42 }, schema);
    expect(fields(result)).toEqual([['nickname', 'string | null', 'number']]);
    expect(result.drifts[0].driftSeverity).toBe('breaking');
  });

  it('a nullable field that is missing is still missing', () => {
    const result = diffResponse({ id: '1' }, schema);
    expect(fields(result)).toEqual([['nickname', 'string | null', 'missing']]);
    expect(result.drifts[0].driftSeverity).toBe('breaking');
  });

  it('null on a field that does not allow it is a warning', () => {
    const result = diffResponse({ id: null, nickname: null }, schema);
    expect(fields(result)).toEqual([['id', 'string', 'null']]);
    expect(result.drifts[0].driftSeverity).toBe('warning');
  });

  it('checks the fields of a nullable object only when it is an object', () => {
    const nullable: ApiSchema = {
      address: {
        type: ['object', 'null'],
        fields: { city: { type: 'string' } },
      },
    };
    expect(diffResponse({ address: null }, nullable).passed).toBe(true);
    expect(fields(diffResponse({ address: { city: 7 } }, nullable))).toEqual([
      ['address.city', 'string', 'number'],
    ]);
  });

});

// ── enum ──────────────────────────────────────────────────────

describe('enum', () => {

  const schema: ApiSchema = {
    status: { type: 'string', enum: ['active', 'inactive'] },
  };

  it('passes a listed value', () => {
    expect(diffResponse({ status: 'active' }, schema).passed).toBe(true);
  });

  it('reports an unlisted value as an enum mismatch warning', () => {
    const result = diffResponse({ status: 'suspended' }, schema);
    expect(result.drifts).toEqual([
      {
        field: 'status',
        expected: 'one of "active" | "inactive"',
        received: '"suspended"',
        severity: 'enum_mismatch',
        driftSeverity: 'warning',
      },
    ]);
  });

  it('checks the type before the enum', () => {
    const result = diffResponse({ status: 1 }, schema);
    expect(result.drifts[0].severity).toBe('type_mismatch');
  });

  it('works with numbers and booleans', () => {
    const numeric: ApiSchema = {
      level: { type: 'number', enum: [1, 2, 3] },
      flag:  { type: 'boolean', enum: [true] },
    };
    expect(diffResponse({ level: 2, flag: true }, numeric).passed).toBe(true);
    expect(fields(diffResponse({ level: 4, flag: false }, numeric))).toEqual([
      ['level', 'one of 1 | 2 | 3', '4'],
      ['flag', 'one of true', 'false'],
    ]);
  });

  it('lets null through when the type list allows null', () => {
    const nullable: ApiSchema = {
      status: { type: ['string', 'null'], enum: ['active', 'inactive'] },
    };
    expect(diffResponse({ status: null }, nullable).passed).toBe(true);
    expect(diffResponse({ status: 'gone' }, nullable).drifts[0].severity).toBe('enum_mismatch');
  });

  it('applies to array items', () => {
    const tags: ApiSchema = {
      tags: { type: 'array', items: { type: 'string', enum: ['a', 'b'] } },
    };
    expect(fields(diffResponse({ tags: ['a', 'c', 'b'] }, tags))).toEqual([
      ['tags[1]', 'one of "a" | "b"', '"c"'],
    ]);
  });

});

// ── arrays ────────────────────────────────────────────────────

describe('arrays', () => {

  it('checks arrays of primitives', () => {
    const schema: ApiSchema = {
      scores: { type: 'array', items: { type: 'number' } },
    };
    expect(diffResponse({ scores: [1, 2, 3] }, schema).passed).toBe(true);
    expect(fields(diffResponse({ scores: [1, '2', null] }, schema))).toEqual([
      ['scores[1]', 'number', 'string'],
      ['scores[2]', 'number', 'null'],
    ]);
  });

  it('accepts items written as a node with fields', () => {
    const schema: ApiSchema = {
      users: {
        type: 'array',
        items: { type: 'object', fields: { id: { type: 'string' } } },
      },
    };
    expect(fields(diffResponse({ users: [{ id: '1' }, { id: 2 }] }, schema))).toEqual([
      ['users[1].id', 'string', 'number'],
    ]);
  });

  it('reports a non-object item where a field map is expected', () => {
    const schema: ApiSchema = {
      users: { type: 'array', items: { id: { type: 'string' } } },
    };
    expect(fields(diffResponse({ users: [{ id: '1' }, 'oops'] }, schema))).toEqual([
      ['users[1]', 'object', 'string'],
    ]);
  });

  it('checks arrays of arrays', () => {
    const schema: ApiSchema = {
      grid: { type: 'array', items: { type: 'array', items: { type: 'number' } } },
    };
    expect(fields(diffResponse({ grid: [[1, 2], [3, 'x']] }, schema))).toEqual([
      ['grid[1][1]', 'number', 'string'],
    ]);
  });

  it('an array with no items described is not looked into', () => {
    const schema: ApiSchema = { anything: { type: 'array' } };
    expect(diffResponse({ anything: [1, 'two', null] }, schema).passed).toBe(true);
  });

});

// ── the root as a node ────────────────────────────────────────

describe('root schema as a node', () => {

  it('checks a top-level array of objects', () => {
    const schema: ApiSchema = {
      type: 'array',
      items: { id: { type: 'string' }, name: { type: 'string' } },
    };
    expect(diffResponse([{ id: '1', name: 'a' }], schema).passed).toBe(true);
    expect(fields(diffResponse([{ id: '1', name: 'a' }, { id: 2 }], schema))).toEqual([
      ['[1].id', 'string', 'number'],
      ['[1].name', 'string', 'missing'],
    ]);
  });

  it('reports an object where a top-level array is expected', () => {
    const schema: ApiSchema = { type: 'array', items: { type: 'string' } };
    expect(fields(diffResponse({ items: [] }, schema))).toEqual([['root', 'array', 'object']]);
  });

  it('reports an array where a field map is expected', () => {
    const schema: ApiSchema = { id: { type: 'string' } };
    expect(fields(diffResponse([{ id: '1' }], schema))).toEqual([['root', 'object', 'array']]);
  });

  it('checks a top-level primitive', () => {
    expect(diffResponse(42, { type: 'number' }).passed).toBe(true);
    expect(fields(diffResponse('42', { type: 'number' }))).toEqual([['root', 'number', 'string']]);
  });

  it('allows a nullable object at the root', () => {
    const schema: ApiSchema = {
      type: ['object', 'null'],
      fields: { id: { type: 'string' } },
    };
    expect(diffResponse(null, schema).passed).toBe(true);
    expect(fields(diffResponse({ id: 1 }, schema))).toEqual([['id', 'string', 'number']]);
  });

  it('a field called "type" does not turn a field map into a node', () => {
    const schema: ApiSchema = {
      type: { type: 'string', enum: ['card', 'bank'] },
      id:   { type: 'string' },
    };
    expect(diffResponse({ type: 'card', id: '1' }, schema).passed).toBe(true);
    expect(fields(diffResponse({ type: 'cash', id: '1' }, schema))).toEqual([
      ['type', 'one of "card" | "bank"', '"cash"'],
    ]);
  });

});

// ── additionalProperties (objects used as maps) ───────────────

describe('additionalProperties', () => {

  it('checks every value of a map', () => {
    const schema: ApiSchema = {
      prices: { type: 'object', additionalProperties: { type: 'number' } },
    };
    expect(diffResponse({ prices: { usd: 1, eur: 2 } }, schema).passed).toBe(true);
    expect(fields(diffResponse({ prices: { usd: 1, eur: '2' } }, schema))).toEqual([
      ['prices.eur', 'number', 'string'],
    ]);
  });

  it('accepts a field map for map values', () => {
    const schema: ApiSchema = {
      users: {
        type: 'object',
        additionalProperties: { name: { type: 'string' } },
      },
    };
    expect(fields(diffResponse({ users: { u1: { name: 'a' }, u2: {} } }, schema))).toEqual([
      ['users.u2.name', 'string', 'missing'],
    ]);
  });

  it('checks listed fields by their own schema and the rest by additionalProperties', () => {
    const schema: ApiSchema = {
      type: 'object',
      fields: { total: { type: 'number' } },
      additionalProperties: { type: 'string' },
    };
    expect(diffResponse({ total: 3, a: 'x', b: 'y' }, schema).passed).toBe(true);
    expect(fields(diffResponse({ total: 3, a: 1 }, schema))).toEqual([['a', 'string', 'number']]);
  });

  it('keys covered by additionalProperties are not unexpected in strict mode', () => {
    const schema: ApiSchema = {
      prices: { type: 'object', additionalProperties: { type: 'number' } },
    };
    expect(diffResponse({ prices: { usd: 1 } }, schema, '', true).passed).toBe(true);
  });

  it('an empty map passes', () => {
    const schema: ApiSchema = {
      prices: { type: 'object', additionalProperties: { type: 'number' } },
    };
    expect(diffResponse({ prices: {} }, schema).passed).toBe(true);
  });

});

// ── fields that share a name with Object.prototype ────────────

describe('inherited property names', () => {

  it('reports a missing field named like an Object.prototype method', () => {
    // `as const` because TypeScript widens literals under these two names
    const schema = {
      constructor: { type: 'string' },
      toString:    { type: 'string' },
    } as const;
    expect(fields(diffResponse({}, schema))).toEqual([
      ['constructor', 'string', 'missing'],
      ['toString', 'string', 'missing'],
    ]);
  });

});

// ── ignore skips a field entirely ─────────────────────────────

describe('ignore', () => {

  it('skips the type check of a field the schema lists', () => {
    const schema: ApiSchema = { id: { type: 'string' }, updatedAt: { type: 'string' } };
    expect(diffResponse({ id: '1', updatedAt: 1700000000 }, schema, '', false, ['updatedAt']).passed)
      .toBe(true);
  });

  it('skips the missing check of a field the schema lists', () => {
    const schema: ApiSchema = { id: { type: 'string' }, updatedAt: { type: 'string' } };
    expect(diffResponse({ id: '1' }, schema, '', false, ['updatedAt']).passed).toBe(true);
  });

  it('skips everything under an ignored object', () => {
    const schema: ApiSchema = {
      id:   { type: 'string' },
      meta: { type: 'object', fields: { version: { type: 'number' } } },
    };
    const data = { id: '1', meta: { version: 'two', extra: true } };
    expect(diffResponse(data, schema, '', true, ['meta']).passed).toBe(true);
  });

  it('skips one nested path without skipping its siblings', () => {
    const schema: ApiSchema = {
      user: {
        type: 'object',
        fields: { id: { type: 'string' }, lastSeen: { type: 'string' } },
      },
    };
    const result = diffResponse({ user: { id: 1, lastSeen: 0 } }, schema, '', false, ['user.lastSeen']);
    expect(fields(result)).toEqual([['user.id', 'string', 'number']]);
  });

  it('[*] skips a field in every array item, listed or not', () => {
    const schema: ApiSchema = {
      users: {
        type: 'array',
        items: { id: { type: 'string' }, createdAt: { type: 'string' } },
      },
    };
    const data = { users: [{ id: '1', createdAt: 1 }, { id: '2' }] };
    expect(diffResponse(data, schema, '', false, ['users[*].createdAt']).passed).toBe(true);
    expect(diffResponse(data, schema).passed).toBe(false);
  });

  it('[*] works on a top-level array', () => {
    const schema: ApiSchema = {
      type: 'array',
      items: { id: { type: 'string' }, createdAt: { type: 'string' } },
    };
    expect(diffResponse([{ id: '1', createdAt: 5 }], schema, '', false, ['[*].createdAt']).passed)
      .toBe(true);
  });

  it('root. still only matches the top level', () => {
    const schema: ApiSchema = {
      id:   { type: 'string' },
      user: { type: 'object', fields: { id: { type: 'string' } } },
    };
    const result = diffResponse({ id: 1, user: { id: 2 } }, schema, '', false, ['root.id']);
    expect(fields(result)).toEqual([['user.id', 'string', 'number']]);
  });

  it('treats regex characters in a [*] pattern literally', () => {
    const schema: ApiSchema = {
      items: { type: 'array', items: { $ref: { type: 'string' } } },
    };
    const data = { items: [{ $ref: 1 }] };
    expect(diffResponse(data, schema, '', false, ['items[*].$ref']).passed).toBe(true);
  });

});
