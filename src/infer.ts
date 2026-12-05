import type { ApiSchema } from './types.js';

// flattens intersections so hovers show one object type
type Simplify<T> = { [K in keyof T]: T[K] } & {};

// 'string' | ['string', 'null'] → 'string' | 'null'
type TypeNames<N> = N extends { type: infer T } ? (T extends readonly (infer U)[] ? U : T) : never;

type InferFields<F> = Simplify<
  { -readonly [K in keyof F as F[K] extends { required: false } ? never : K]: InferNode<F[K]> } &
  { -readonly [K in keyof F as F[K] extends { required: false } ? K : never]?: InferNode<F[K]> }
>;

// a node has a string or string-list `type`; anything else is a field map
type InferShape<S> = S extends { type: string | readonly string[] } ? InferNode<S> : InferFields<S>;

type InferObject<N> =
  N extends { fields: infer F }
    ? N extends { additionalProperties: infer A }
      ? InferFields<F> & { [key: string]: InferShape<A> | InferFields<F>[keyof InferFields<F>] }
      : InferFields<F>
    : N extends { additionalProperties: infer A }
      ? { [key: string]: InferShape<A> }
      : Record<string, unknown>;

// distributes over each listed type name
type InferType<N, T> =
  T extends 'string' ? string :
  T extends 'number' ? number :
  T extends 'boolean' ? boolean :
  T extends 'null' ? null :
  T extends 'array' ? (N extends { items: infer I } ? InferShape<I>[] : unknown[]) :
  T extends 'object' ? InferObject<N> :
  never;

type InferNode<N> =
  N extends { enum: readonly (infer E)[] }
    ? E | ('null' extends TypeNames<N> ? null : never)
    : InferType<N, TypeNames<N>>;

// the TypeScript type of a response that matches the schema:
//   const user = schema({ id: { type: 'string' }, bio: { type: ['string', 'null'] } });
//   type User = InferSchema<typeof user>;  // { id: string; bio: string | null }
export type InferSchema<S extends ApiSchema> = InferShape<S>;

// returns the schema unchanged, but keeps its literal types ('string', not
// string) so InferSchema can read it — without having to write `as const`
export function schema<const S extends ApiSchema>(definition: S): S {
  return definition;
}
