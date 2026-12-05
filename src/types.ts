export type FieldType = 'string' | 'number' | 'boolean' | 'array' | 'object' | 'null';

export type EnumValue = string | number | boolean | null;

// describes one value. A list of types allows any of them — ['string', 'null']
// is how a nullable field is written
export interface SchemaNode {
  type: FieldType | readonly FieldType[];
  required?: boolean;
  enum?: readonly EnumValue[];
  fields?: FieldMap;
  items?: SchemaNode | FieldMap;
  // shape of every key not listed in `fields` — for objects used as maps
  additionalProperties?: SchemaNode | FieldMap;
}

export interface FieldMap {
  [key: string]: SchemaNode;
}

// kept for code written against 0.x
export type SchemaField = SchemaNode;

// a field map for an object response, or a node for anything else
// (a top-level array, a primitive, a nullable object)
export type ApiSchema = FieldMap | SchemaNode;

export type StatusPattern = number | '1xx' | '2xx' | '3xx' | '4xx' | '5xx';

export interface SchemaOptions {
  method?: string | readonly string[];
  status?: StatusPattern | readonly StatusPattern[];
  // these override the global init() / adapter values for this endpoint
  strict?: boolean;
  ignore?: string[];
}

// 'learn' checks nothing — it records response shapes for exportSchemas()
export type DiffMode = 'warn' | 'throw' | 'silent' | 'learn';

// about the response a drift report came from
export interface DriftContext {
  method: string;
  status: number;
  // the defineSchema() url pattern that matched
  pattern: string;
  responseTime: number;
  // true when maxResponseTime was exceeded
  slow: boolean;
  // identical reports held back by `dedupe` since this one was last reported
  suppressed: number;
}

export type OnDriftCallback = (url: string, drifts: DriftItem[], context: DriftContext) => void;

export type InitConfig = {
  mode?: DiffMode;
  onDrift?: OnDriftCallback;
  strict?: boolean;
  ignore?: string[];
  maxResponseTime?: number;
  enabled?: boolean;
  // fraction of matching responses to check, 0–1. Not applied in throw mode
  sampleRate?: number;
  // report the same drift on the same endpoint at most once per this many
  // ms. Not applied in throw mode
  dedupe?: number;
};

export interface DiffResult {
  passed: boolean;
  drifts: DriftItem[];
}

export type DriftSeverity = 'breaking' | 'warning' | 'info';

export interface DriftItem {
  field: string;
  expected: string;
  received: string;
  severity: 'missing' | 'type_mismatch' | 'enum_mismatch' | 'unexpected';
  driftSeverity: DriftSeverity;
  responseTime?: number;
}
