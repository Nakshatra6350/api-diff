export { defineSchema, clearRegistry } from './schema.js';
export { init, restore, isActive, flush } from './interceptor.js';
export { exportSchemas, clearLearned } from './learn.js';
export { schema } from './infer.js';
export { createReporter } from './reporter.js';
export type { LearnedSchema } from './learn.js';
export type { DriftEvent, Reporter, ReporterOptions } from './reporter.js';
export type { InferSchema } from './infer.js';
export type {
  ApiSchema,
  SchemaNode,
  FieldMap,
  SchemaField,
  FieldType,
  EnumValue,
  SchemaOptions,
  StatusPattern,
  DiffResult,
  DriftItem,
  DriftContext,
  DriftSeverity,
  DiffMode,
  InitConfig,
  OnDriftCallback,
} from './types.js';
