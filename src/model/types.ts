/**
 * The internal model: what the loader produces and what every generator
 * consumes. Generators never touch the raw OpenAPI document.
 *
 * The loader runs parse → validate → dereference → normalize exactly once.
 * OpenAPI 3.1 embeds full JSON Schema 2020-12, which is far wider than what
 * mechanical test derivation can use, so normalization is lossy BY DESIGN:
 * anything outside the modeled subset degrades to an `UnsupportedNode` plus a
 * `ModelWarning` instead of failing the whole run. The warning list is part
 * of the model because "what we could not model" is review-relevant output,
 * not an implementation detail.
 *
 * Generation is two-stage: generators derive a `TestPlan` (pure data, easy to
 * snapshot-test and diff), and a separate emitter renders it to Playwright
 * files. The LLM adapter produces `TestCase`s in the same shape with
 * `source: 'llm-proposed'`, so the emitter and the review gate treat both
 * layers uniformly while the output stays physically separated on disk.
 */

/** RFC 6901 JSON Pointer into the source spec, e.g. `#/paths/~1pets~1{petId}/get`. */
export type SpecAnchor = string;

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export type HttpMethod =
  | 'get'
  | 'put'
  | 'post'
  | 'delete'
  | 'options'
  | 'head'
  | 'patch'
  | 'trace';

// ─────────────────────────────────────────────────────────────────────────────
// Spec model
// ─────────────────────────────────────────────────────────────────────────────

export interface SpecModel {
  meta: SpecMeta;
  /** Resolved server URLs; generation targets index 0, overridable via CLI. */
  servers: string[];
  operations: OperationModel[];
  /**
   * Named component schemas, keyed by component name. `RefNode`s point here.
   * Named schemas are kept by reference (not inlined) so the emitter can
   * render one zod declaration per name and handle cycles with `z.lazy()`.
   * Anonymous/inline schemas are embedded directly in the tree.
   */
  schemas: Record<string, SchemaNode>;
  securitySchemes: Record<string, SecuritySchemeModel>;
  /** Everything normalization had to drop or approximate. Surfaced in CLI output. */
  warnings: ModelWarning[];
}

export interface SpecMeta {
  title: string;
  version: string;
  sourcePath: string;
  /**
   * sha256 of the canonicalized spec document. Stamped into every generated
   * test header and every review decision, so drift between "what was
   * reviewed" and "what the spec now says" is mechanically detectable.
   */
  specHash: string;
}

export interface OperationModel {
  /** `operationId` from the spec, or a `{method}-{path}` slug when absent. */
  id: string;
  method: HttpMethod;
  path: string;
  anchor: SpecAnchor;
  summary?: string;
  /** First tag drives output file grouping; untagged ops group by path root. */
  tags: string[];
  deprecated: boolean;
  parameters: ParameterModel[];
  requestBody?: RequestBodyModel;
  responses: ResponseModel[];
  /**
   * EFFECTIVE security: operation-level requirements if declared, otherwise
   * the document default, already resolved. Alternatives are OR'd (any one
   * requirement grants access); schemes within one requirement are AND'd.
   * An empty array means the operation is public.
   */
  security: SecurityRequirement[];
}

export interface SecurityRequirement {
  /** All schemes in this list must be satisfied together (AND). */
  schemes: Array<{ scheme: string; scopes: string[] }>;
}

export interface ParameterModel {
  name: string;
  in: 'path' | 'query' | 'header' | 'cookie';
  required: boolean;
  schema: SchemaNode;
  anchor: SpecAnchor;
}

export interface RequestBodyModel {
  required: boolean;
  /**
   * The single content type generation uses. JSON (`application/json` or a
   * `+json` suffix) is preferred; if only non-JSON types exist, the schema is
   * an `UnsupportedNode` and a warning explains why.
   */
  contentType: string;
  schema: SchemaNode;
  anchor: SpecAnchor;
}

export interface ResponseModel {
  /** Exact ('200'), range ('2XX'), or 'default' — as written in the spec. */
  status: string;
  contentType?: string;
  /** Absent for bodyless responses (204 etc.). */
  schema?: SchemaNode;
  anchor: SpecAnchor;
}

export type SecuritySchemeModel =
  | { name: string; type: 'http-bearer'; bearerFormat?: string }
  | { name: string; type: 'http-basic' }
  | {
      name: string;
      type: 'api-key';
      in: 'header' | 'query' | 'cookie';
      paramName: string;
    }
  | {
      /**
       * Flows are collapsed: the tool never performs an OAuth dance. Tokens
       * for 'valid' auth contexts always come from user-supplied env config;
       * scopes are kept because they drive authz-matrix rows.
       */
      name: string;
      type: 'oauth2';
      scopes: string[];
    }
  | { name: string; type: 'unsupported'; raw: string };

export interface ModelWarning {
  anchor: SpecAnchor;
  code:
    | 'unsupported-schema'
    | 'non-json-content'
    | 'unsupported-security'
    | 'external-ref'
    | 'other';
  message: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Schema nodes — the normalized JSON Schema subset generators understand
// ─────────────────────────────────────────────────────────────────────────────

interface SchemaNodeBase {
  anchor: SpecAnchor;
  description?: string;
  /** First spec-provided example, if any. Always preferred over synthesized values. */
  example?: JsonValue;
}

export interface ObjectNode extends SchemaNodeBase {
  kind: 'object';
  properties: Record<string, SchemaNode>;
  required: string[];
  /** `false` makes the unknown-property negative case derivable. */
  additionalProperties: boolean | SchemaNode;
}

export interface ArrayNode extends SchemaNodeBase {
  kind: 'array';
  items: SchemaNode;
  minItems?: number;
  maxItems?: number;
  uniqueItems?: boolean;
}

/** Formats with a canned valid exemplar and a canned malformed counterexample. */
export type KnownStringFormat =
  | 'uuid'
  | 'email'
  | 'date-time'
  | 'date'
  | 'time'
  | 'duration'
  | 'uri'
  | 'hostname'
  | 'ipv4'
  | 'ipv6';

export interface StringNode extends SchemaNodeBase {
  kind: 'string';
  minLength?: number;
  maxLength?: number;
  /** Kept verbatim; boundary generation does NOT attempt to invert regexes. */
  pattern?: string;
  /** Unknown formats are kept for documentation but derive no cases. */
  format?: KnownStringFormat | (string & {});
  enum?: string[];
  const?: string;
}

export interface NumberNode extends SchemaNodeBase {
  kind: 'number';
  /** true ⇒ spec type was `integer`; derives the send-a-float negative case. */
  integer: boolean;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  multipleOf?: number;
  enum?: number[];
  const?: number;
}

export interface BooleanNode extends SchemaNodeBase {
  kind: 'boolean';
  const?: boolean;
}

export interface NullNode extends SchemaNodeBase {
  kind: 'null';
}

export interface UnionNode extends SchemaNodeBase {
  kind: 'union';
  /**
   * From oneOf/anyOf. OpenAPI 3.1 nullability (`type: ['string','null']`)
   * normalizes to a union with a NullNode variant. Heterogeneous-type enums
   * normalize to a union of const-carrying nodes.
   */
  variants: SchemaNode[];
  mode: 'oneOf' | 'anyOf';
  discriminator?: { propertyName: string; mapping?: Record<string, string> };
}

/**
 * Reference to a named schema in `SpecModel.schemas`. All `$ref`s to named
 * components stay as RefNodes; this is what makes cyclic schemas (and
 * readable, deduplicated zod output) possible.
 */
export interface RefNode extends SchemaNodeBase {
  kind: 'ref';
  name: string;
}

/**
 * Anything outside the modeled subset (allOf that doesn't merge cleanly,
 * `not`, conditional applicators, non-JSON content, ...). Generators emit a
 * fixme skeleton with a permissive assertion instead of guessing.
 */
export interface UnsupportedNode extends SchemaNodeBase {
  kind: 'unsupported';
  reason: string;
}

export type SchemaNode =
  | ObjectNode
  | ArrayNode
  | StringNode
  | NumberNode
  | BooleanNode
  | NullNode
  | UnionNode
  | RefNode
  | UnsupportedNode;

// ─────────────────────────────────────────────────────────────────────────────
// Test plan — the output of generation, the input of emission and review
// ─────────────────────────────────────────────────────────────────────────────

export type CaseSource = 'deterministic' | 'llm-proposed';

/**
 * Deterministic kinds: happy-path, boundary (schema-constraint cases,
 * including structural negatives like omitted-required and wrong-type),
 * authz (security-matrix rows). LLM kinds: edge (realistic scenarios the
 * schema can't express), negative (adversarial/abuse inputs).
 */
export type CaseKind = 'happy-path' | 'boundary' | 'authz' | 'edge' | 'negative';

/**
 * `{operationId}.{kind}.{slug}` where the slug derives only from the
 * constraint anchor and case parameters — never from ordering or timestamps.
 * Case ids are therefore STABLE across regenerations; they are the join key
 * between generated files, the decisions ledger, and REVIEW-LOG.md.
 */
export type CaseId = string;

export interface TestCase {
  id: CaseId;
  operationId: string;
  source: CaseSource;
  kind: CaseKind;
  /** Human title used in `test(...)`. */
  title: string;
  /** One or two sentences a reviewer reads to accept or reject the case. */
  rationale: string;
  /** The operation this case exercises. */
  anchor: SpecAnchor;
  /** For boundary cases: the exact spec constraint that produced this case. */
  constraint?: ConstraintRef;
  request: RequestPlan;
  expect: Expectation;
}

export interface ConstraintRef {
  anchor: SpecAnchor;
  /** JSON Schema keyword, e.g. 'maxLength', 'required', 'enum'. */
  keyword: string;
  value: JsonValue;
}

/**
 * One credential attached to a request. 'valid' credentials come from env
 * config (STS_AUTH_<SCHEME>), never generated; 'invalid' is a syntactically
 * plausible but unaccepted credential (tampered token). A request may carry
 * several (AND-composed security requirements); an empty list = anonymous.
 */
export interface AuthCredentialRef {
  scheme: string;
  credential: 'valid' | 'invalid';
}

/** Method and path template come from the operation; the plan stays DRY. */
export interface RequestPlan {
  pathParams: Record<string, JsonValue>;
  query: Record<string, JsonValue>;
  headers: Record<string, string>;
  /** Empty array = anonymous request. */
  auth: AuthCredentialRef[];
  body?: JsonValue;
}

export type StatusExpectation =
  /** The spec declares this status for this outcome. */
  | { kind: 'exact'; status: number }
  /** Any 2xx. */
  | { kind: 'success' }
  /**
   * Any 4xx — used for invalid-input cases when the spec declares no
   * explicit validation-error response. The header rationale calls this
   * out: a spec silent about its error contract is itself a finding.
   */
  | { kind: 'client-error' }
  /** 401 or 403 — authz rows where the spec doesn't distinguish. */
  | { kind: 'unauthorized' };

export interface Expectation {
  status: StatusExpectation;
  /** When present, the response body is asserted against the generated zod schema. */
  bodySchema?: SchemaNode;
  /** Caveats surfaced verbatim into the generated header (e.g. weak-expectation notes). */
  notes?: string[];
}

export interface TestPlan {
  toolVersion: string;
  specHash: string;
  cases: TestCase[];
  warnings: ModelWarning[];
}

// ─────────────────────────────────────────────────────────────────────────────
// Review gate
// ─────────────────────────────────────────────────────────────────────────────

/**
 * One entry in `.spec-to-suite/decisions.json` — the machine-readable source
 * of truth the regeneration merge consults. REVIEW-LOG.md is the append-only
 * human-readable rendering of the same events, never parsed back.
 */
export interface DecisionRecord {
  caseId: CaseId;
  action: 'promote' | 'reject';
  /** From --reviewer, or `git config user.name` as fallback. */
  reviewer: string;
  /** ISO 8601 timestamp. */
  at: string;
  /** The spec hash the reviewer looked at when deciding. */
  specHash: string;
  /** Required for 'reject' (rejections must be explainable), optional for 'promote'. */
  note?: string;
}
