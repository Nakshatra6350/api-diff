// Type-level tests: `npm run typecheck` checks these. At runtime expectTypeOf
// does nothing, so vitest only runs the few value assertions.
import { describe, it, expect, expectTypeOf } from 'vitest';
import { schema, defineSchema, clearRegistry } from '../src/index.js';
import type { InferSchema, ApiSchema } from '../src/index.js';

describe('InferSchema', () => {

  it('maps each field to its TypeScript type', () => {
    const user = schema({
      id:      { type: 'string' },
      age:     { type: 'number', required: false },
      active:  { type: 'boolean' },
      bio:     { type: ['string', 'null'] },
      role:    { type: 'string', enum: ['admin', 'user'] },
      refund:  { type: ['string', 'null'], enum: ['partial', 'full'] },
      level:   { type: 'number', enum: [1, 2, 3] },
      tags:    { type: 'array', items: { type: 'string' } },
      posts:   { type: 'array', items: { id: { type: 'number' } } },
      grid:    { type: 'array', items: { type: 'array', items: { type: 'number' } } },
      list:    { type: 'array' },
      address: { type: 'object', fields: { city: { type: 'string' } } },
      meta:    { type: 'object' },
      prices:  { type: 'object', additionalProperties: { type: 'number' } },
      gone:    { type: 'null' },
    });

    expectTypeOf<InferSchema<typeof user>>().toEqualTypeOf<{
      id: string;
      age?: number;
      active: boolean;
      bio: string | null;
      role: 'admin' | 'user';
      refund: 'partial' | 'full' | null;
      level: 1 | 2 | 3;
      tags: string[];
      posts: { id: number }[];
      grid: number[][];
      list: unknown[];
      address: { city: string };
      meta: Record<string, unknown>;
      prices: { [key: string]: number };
      gone: null;
    }>();
  });

  it('reads a top-level array', () => {
    const users = schema({ type: 'array', items: { id: { type: 'string' } } });
    expectTypeOf<InferSchema<typeof users>>().toEqualTypeOf<{ id: string }[]>();
  });

  it('reads a nullable object at the root', () => {
    const session = schema({ type: ['object', 'null'], fields: { userId: { type: 'string' } } });
    expectTypeOf<InferSchema<typeof session>>().toEqualTypeOf<{ userId: string } | null>();
  });

  it('reads a primitive root', () => {
    const count = schema({ type: 'number' });
    expectTypeOf<InferSchema<typeof count>>().toEqualTypeOf<number>();
  });

  it('treats a field called "type" as a field', () => {
    const payment = schema({ type: { type: 'string', enum: ['card', 'bank'] }, id: { type: 'string' } });
    expectTypeOf<InferSchema<typeof payment>>().toEqualTypeOf<{ type: 'card' | 'bank'; id: string }>();
  });

  it('works on an `as const` schema without the helper', () => {
    const user = { id: { type: 'string' }, nick: { type: ['string', 'null'], required: false } } as const;
    expectTypeOf<InferSchema<typeof user>>().toEqualTypeOf<{ id: string; nick?: string | null }>();
  });

  it('keeps listed fields and map values apart when both are given', () => {
    const totals = schema({
      type: 'object',
      fields: { total: { type: 'number' } },
      additionalProperties: { type: 'string' },
    });
    type Totals = InferSchema<typeof totals>;
    expectTypeOf<Totals['total']>().toEqualTypeOf<number>();
    expectTypeOf<Totals[string]>().toEqualTypeOf<string | number>();
  });

  it('a nested optional field stays optional', () => {
    const order = schema({
      items: {
        type: 'array',
        items: { sku: { type: 'string' }, note: { type: 'string', required: false } },
      },
    });
    expectTypeOf<InferSchema<typeof order>>().toEqualTypeOf<{
      items: { sku: string; note?: string }[];
    }>();
  });

});

describe('schema()', () => {

  it('returns the schema it was given', () => {
    const definition = { id: { type: 'string' } } as const;
    expect(schema(definition)).toBe(definition);
  });

  it('result can be passed straight to defineSchema', () => {
    const user = schema({ id: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } } });
    expect(() => defineSchema('/api/users', user)).not.toThrow();
    clearRegistry();
    expectTypeOf(user).toMatchTypeOf<ApiSchema>();
  });

  it('rejects an invalid schema at compile time', () => {
    // @ts-expect-error 'strng' is not a type
    expect(() => schema({ id: { type: 'strng' } })).not.toThrow();
  });

});
