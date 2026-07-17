import type {
  JsonValue,
  ModelWarning,
  SchemaNode,
  SpecAnchor,
} from '../model/types.js';

/** A raw JSON Schema fragment as parsed from the spec. */
export type RawSchema = boolean | { [key: string]: unknown };

export interface NormalizeCtx {
  /** Raw named component schemas — needed to flatten allOf parts that are $refs. */
  rawComponents: Record<string, RawSchema>;
  warnings: ModelWarning[];
}

const REF_RE = /^#\/components\/schemas\/([^/]+)$/;

/** Applicators deliberately outside the modeled subset. */
const UNSUPPORTED_KEYWORDS = [
  'not',
  'if',
  'then',
  'else',
  'patternProperties',
  'propertyNames',
  'dependentSchemas',
  'prefixItems',
  'unevaluatedProperties',
  'unevaluatedItems',
] as const;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const num = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

export const escapePointer = (s: string): string => s.replace(/~/g, '~0').replace(/\//g, '~1');

export function normalizeSchema(
  raw: RawSchema | undefined,
  anchor: SpecAnchor,
  ctx: NormalizeCtx,
  refStack: readonly string[] = [],
): SchemaNode {
  if (raw === undefined) return unsupported(anchor, ctx, 'missing schema');
  if (typeof raw === 'boolean') {
    return unsupported(
      anchor,
      ctx,
      raw ? 'boolean schema `true` (matches anything)' : 'boolean schema `false` (matches nothing)',
    );
  }

  const ref = str(raw.$ref);
  if (ref !== undefined) {
    const m = REF_RE.exec(ref);
    const name = m?.[1];
    if (name === undefined || !(name in ctx.rawComponents)) {
      return unsupported(anchor, ctx, `unresolvable $ref: ${ref}`, 'external-ref');
    }
    return { kind: 'ref', name, anchor };
  }

  for (const kw of UNSUPPORTED_KEYWORDS) {
    if (kw in raw) {
      return unsupported(anchor, ctx, `uses \`${kw}\`, which is outside the modeled subset`);
    }
  }

  if (Array.isArray(raw.allOf)) return mergeAllOf(raw, anchor, ctx, refStack);

  const base = baseOf(raw, anchor);

  const unionKey = Array.isArray(raw.oneOf) ? 'oneOf' : Array.isArray(raw.anyOf) ? 'anyOf' : undefined;
  if (unionKey !== undefined) {
    const rawVariants = raw[unionKey] as unknown[];
    const disc = discriminatorOf(raw);
    return wrapNullable(raw, {
      ...base,
      kind: 'union',
      mode: unionKey,
      variants: rawVariants.map((v, i) =>
        normalizeSchema(v as RawSchema, `${anchor}/${unionKey}/${i}`, ctx, refStack),
      ),
      ...(disc !== undefined ? { discriminator: disc } : {}),
    });
  }

  if (Array.isArray(raw.enum) && raw.enum.length > 0) {
    return normalizeEnum(raw, raw.enum, base, anchor, ctx);
  }

  if (raw.const !== undefined) {
    const node = constNode(raw.const, base, anchor);
    if (node !== undefined) return wrapNullable(raw, node);
    return unsupported(anchor, ctx, 'const with a non-primitive value');
  }

  const type = raw.type;
  if (Array.isArray(type)) {
    // OpenAPI 3.1 nullability and multi-type schemas: type: ['string', 'null']
    const variants = type.map((t) =>
      normalizeSchema({ ...raw, type: t } as RawSchema, anchor, ctx, refStack),
    );
    return { ...base, kind: 'union', mode: 'anyOf', variants };
  }

  switch (type) {
    case 'string':
      return wrapNullable(raw, stringNode(raw, base));
    case 'integer':
    case 'number':
      return wrapNullable(raw, numberNode(raw, base, type === 'integer'));
    case 'boolean':
      return wrapNullable(raw, { ...base, kind: 'boolean' });
    case 'null':
      return { ...base, kind: 'null' };
    case 'object':
      return wrapNullable(raw, objectNode(raw, anchor, ctx, refStack, base));
    case 'array':
      return wrapNullable(raw, arrayNode(raw, anchor, ctx, refStack, base));
    case undefined:
      if (isObj(raw.properties)) return wrapNullable(raw, objectNode(raw, anchor, ctx, refStack, base));
      if (raw.items !== undefined) return wrapNullable(raw, arrayNode(raw, anchor, ctx, refStack, base));
      return unsupported(anchor, ctx, 'schema with no `type` and no recognizable shape');
    default:
      return unsupported(anchor, ctx, `unknown type \`${String(type)}\``);
  }
}

function unsupported(
  anchor: SpecAnchor,
  ctx: NormalizeCtx,
  reason: string,
  code: ModelWarning['code'] = 'unsupported-schema',
): SchemaNode {
  ctx.warnings.push({ anchor, code, message: reason });
  return { kind: 'unsupported', anchor, reason };
}

function baseOf(raw: Record<string, unknown>, anchor: SpecAnchor) {
  const description = str(raw.description);
  const example =
    raw.example !== undefined
      ? (raw.example as JsonValue)
      : Array.isArray(raw.examples) && raw.examples.length > 0
        ? (raw.examples[0] as JsonValue)
        : undefined;
  return {
    anchor,
    ...(description !== undefined ? { description } : {}),
    ...(example !== undefined ? { example } : {}),
  };
}

/** OpenAPI 3.0 compatibility: `nullable: true` becomes a union with null. */
function wrapNullable(raw: Record<string, unknown>, node: SchemaNode): SchemaNode {
  if (raw.nullable !== true) return node;
  return {
    anchor: node.anchor,
    kind: 'union',
    mode: 'anyOf',
    variants: [node, { kind: 'null', anchor: node.anchor }],
  };
}

function discriminatorOf(
  raw: Record<string, unknown>,
): { propertyName: string; mapping?: Record<string, string> } | undefined {
  if (!isObj(raw.discriminator)) return undefined;
  const propertyName = str(raw.discriminator.propertyName);
  if (propertyName === undefined) return undefined;
  const mapping = isObj(raw.discriminator.mapping)
    ? (raw.discriminator.mapping as Record<string, string>)
    : undefined;
  return { propertyName, ...(mapping !== undefined ? { mapping } : {}) };
}

function normalizeEnum(
  raw: Record<string, unknown>,
  values: unknown[],
  base: ReturnType<typeof baseOf>,
  anchor: SpecAnchor,
  ctx: NormalizeCtx,
): SchemaNode {
  if (values.every((v): v is string => typeof v === 'string')) {
    return wrapNullable(raw, { ...base, kind: 'string', enum: values });
  }
  if (values.every((v): v is number => typeof v === 'number')) {
    return wrapNullable(raw, {
      ...base,
      kind: 'number',
      integer: values.every((v) => Number.isInteger(v)),
      enum: values,
    });
  }
  const variants: SchemaNode[] = [];
  for (const v of values) {
    const node = constNode(v, { anchor }, anchor);
    if (node === undefined) return unsupported(anchor, ctx, 'enum with non-primitive members');
    variants.push(node);
  }
  return { ...base, kind: 'union', mode: 'oneOf', variants };
}

function constNode(
  value: unknown,
  base: { anchor: SpecAnchor },
  anchor: SpecAnchor,
): SchemaNode | undefined {
  if (typeof value === 'string') return { ...base, kind: 'string', const: value };
  if (typeof value === 'number') {
    return { ...base, kind: 'number', integer: Number.isInteger(value), const: value };
  }
  if (typeof value === 'boolean') return { ...base, kind: 'boolean', const: value };
  if (value === null) return { kind: 'null', anchor };
  return undefined;
}

function stringNode(raw: Record<string, unknown>, base: ReturnType<typeof baseOf>): SchemaNode {
  const minLength = num(raw.minLength);
  const maxLength = num(raw.maxLength);
  const pattern = str(raw.pattern);
  const format = str(raw.format);
  return {
    ...base,
    kind: 'string',
    ...(minLength !== undefined ? { minLength } : {}),
    ...(maxLength !== undefined ? { maxLength } : {}),
    ...(pattern !== undefined ? { pattern } : {}),
    ...(format !== undefined ? { format } : {}),
  };
}

function numberNode(
  raw: Record<string, unknown>,
  base: ReturnType<typeof baseOf>,
  integer: boolean,
): SchemaNode {
  // JSON Schema 2020-12 exclusiveMinimum/Maximum are numeric; OpenAPI 3.0
  // used booleans modifying minimum/maximum. Accept both.
  const exclusiveMinimum =
    num(raw.exclusiveMinimum) ??
    (raw.exclusiveMinimum === true ? num(raw.minimum) : undefined);
  const exclusiveMaximum =
    num(raw.exclusiveMaximum) ??
    (raw.exclusiveMaximum === true ? num(raw.maximum) : undefined);
  const minimum = raw.exclusiveMinimum === true ? undefined : num(raw.minimum);
  const maximum = raw.exclusiveMaximum === true ? undefined : num(raw.maximum);
  const multipleOf = num(raw.multipleOf);
  return {
    ...base,
    kind: 'number',
    integer,
    ...(minimum !== undefined ? { minimum } : {}),
    ...(maximum !== undefined ? { maximum } : {}),
    ...(exclusiveMinimum !== undefined ? { exclusiveMinimum } : {}),
    ...(exclusiveMaximum !== undefined ? { exclusiveMaximum } : {}),
    ...(multipleOf !== undefined ? { multipleOf } : {}),
  };
}

function objectNode(
  raw: Record<string, unknown>,
  anchor: SpecAnchor,
  ctx: NormalizeCtx,
  refStack: readonly string[],
  base: ReturnType<typeof baseOf>,
): SchemaNode {
  const properties: Record<string, SchemaNode> = {};
  const rawProps = isObj(raw.properties) ? raw.properties : {};
  for (const [name, p] of Object.entries(rawProps)) {
    properties[name] = normalizeSchema(
      p as RawSchema,
      `${anchor}/properties/${escapePointer(name)}`,
      ctx,
      refStack,
    );
  }
  const required = Array.isArray(raw.required)
    ? raw.required.filter((r): r is string => typeof r === 'string')
    : [];
  const ap = raw.additionalProperties;
  const additionalProperties =
    ap === false
      ? false
      : ap === undefined || ap === true
        ? true
        : normalizeSchema(ap as RawSchema, `${anchor}/additionalProperties`, ctx, refStack);
  return { ...base, kind: 'object', properties, required, additionalProperties };
}

function arrayNode(
  raw: Record<string, unknown>,
  anchor: SpecAnchor,
  ctx: NormalizeCtx,
  refStack: readonly string[],
  base: ReturnType<typeof baseOf>,
): SchemaNode {
  const items =
    raw.items === undefined
      ? unsupported(`${anchor}/items`, ctx, 'array without an items schema')
      : normalizeSchema(raw.items as RawSchema, `${anchor}/items`, ctx, refStack);
  const minItems = num(raw.minItems);
  const maxItems = num(raw.maxItems);
  return {
    ...base,
    kind: 'array',
    items,
    ...(minItems !== undefined ? { minItems } : {}),
    ...(maxItems !== undefined ? { maxItems } : {}),
    ...(raw.uniqueItems === true ? { uniqueItems: true } : {}),
  };
}

/**
 * allOf: flatten parts (resolving $refs to named components, cycle-guarded),
 * require every part to be object-shaped, merge properties/required, then
 * normalize the merged result. Anything else degrades to unsupported.
 */
function mergeAllOf(
  raw: Record<string, unknown>,
  anchor: SpecAnchor,
  ctx: NormalizeCtx,
  refStack: readonly string[],
): SchemaNode {
  const leaves: Record<string, unknown>[] = [];
  if (!collectAllOfLeaves(raw, refStack, ctx, leaves)) {
    return unsupported(anchor, ctx, 'allOf could not be flattened (cycle, external ref, or non-object part)');
  }
  const properties: Record<string, unknown> = {};
  const required = new Set<string>();
  let additionalProperties: unknown = undefined;
  let description: string | undefined;
  for (const leaf of leaves) {
    if (!isObjectShaped(leaf)) {
      return unsupported(anchor, ctx, 'allOf mixes object and non-object parts');
    }
    if (isObj(leaf.properties)) Object.assign(properties, leaf.properties);
    if (Array.isArray(leaf.required)) {
      for (const r of leaf.required) if (typeof r === 'string') required.add(r);
    }
    if (leaf.additionalProperties === false) additionalProperties = false;
    description ??= str(leaf.description);
  }
  const merged: Record<string, unknown> = {
    type: 'object',
    properties,
    required: [...required],
    ...(additionalProperties === false ? { additionalProperties: false } : {}),
    ...(description !== undefined ? { description } : {}),
  };
  return normalizeSchema(merged, anchor, ctx, refStack);
}

function isObjectShaped(leaf: Record<string, unknown>): boolean {
  if (leaf.type !== undefined && leaf.type !== 'object') return false;
  const structural = ['properties', 'required', 'additionalProperties', 'type'];
  const descriptive = ['description', 'title', 'example', 'examples', 'deprecated'];
  return Object.keys(leaf).every((k) => structural.includes(k) || descriptive.includes(k));
}

function collectAllOfLeaves(
  schema: Record<string, unknown>,
  refStack: readonly string[],
  ctx: NormalizeCtx,
  out: Record<string, unknown>[],
): boolean {
  for (const part of schema.allOf as unknown[]) {
    if (!isObj(part)) return false;
    const ref = str(part.$ref);
    if (ref !== undefined) {
      const name = REF_RE.exec(ref)?.[1];
      if (name === undefined || refStack.includes(name)) return false;
      const target = ctx.rawComponents[name];
      if (!isObj(target)) return false;
      if (Array.isArray(target.allOf)) {
        if (!collectAllOfLeaves(target, [...refStack, name], ctx, out)) return false;
      } else {
        out.push(target);
      }
      continue;
    }
    if (Array.isArray(part.allOf)) {
      if (!collectAllOfLeaves(part, refStack, ctx, out)) return false;
    } else {
      out.push(part);
    }
  }
  // Sibling keywords beside allOf participate in the merge too.
  const { allOf: _allOf, ...siblings } = schema;
  if (Object.keys(siblings).length > 0) out.push(siblings);
  return true;
}
