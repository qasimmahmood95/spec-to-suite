import type {
  ArrayNode,
  JsonValue,
  NumberNode,
  SchemaNode,
  StringNode,
} from '../model/types.js';

/**
 * Deterministic exemplar synthesis: given a schema node, produce a value that
 * satisfies its constraints. No randomness anywhere — regenerating an
 * unchanged spec must be a zero-diff operation.
 *
 * Preference order: spec example > const > first enum member > canned format
 * exemplar > minimal constraint-satisfying synthesis.
 */

export interface ValueCtx {
  schemas: Record<string, SchemaNode>;
  /** Caveats accumulated while synthesizing (surfaced into test headers). */
  notes: string[];
}

export const FORMAT_EXEMPLARS: Record<string, string> = {
  uuid: '2f6f4e4a-7c39-4c2b-9d1e-8a5b3c6d0e1f',
  email: 'reader@example.com',
  'date-time': '2026-01-15T10:30:00Z',
  date: '2026-01-15',
  time: '10:30:00Z',
  duration: 'P3D',
  uri: 'https://example.com/resource',
  hostname: 'api.example.com',
  ipv4: '192.0.2.10',
  ipv6: '2001:db8::10',
  byte: 'c3BlYy10by1zdWl0ZQ==',
};

/** Canned malformed counterparts, used by boundary generation. */
export const FORMAT_COUNTEREXAMPLES: Record<string, string> = {
  uuid: 'not-a-uuid',
  email: 'not-an-email',
  'date-time': 'yesterday at noon',
  date: '15/01/2026',
  time: 'half past nine',
  duration: 'three days',
  uri: 'not a uri at all',
  hostname: '-bad-.example',
  ipv4: '999.0.0.1',
  ipv6: 'gggg::1',
};

/** Follow RefNodes to the underlying named schema (cycle-guarded). */
export function resolveNode(
  node: SchemaNode,
  schemas: Record<string, SchemaNode>,
  seen: readonly string[] = [],
): SchemaNode {
  if (node.kind !== 'ref') return node;
  if (seen.includes(node.name)) return node;
  const target = schemas[node.name];
  if (target === undefined) return node;
  return resolveNode(target, schemas, [...seen, node.name]);
}

export function exemplarValue(
  node: SchemaNode,
  ctx: ValueCtx,
  refPath: readonly string[] = [],
): JsonValue {
  if (node.kind !== 'ref' && node.example !== undefined) return node.example;
  switch (node.kind) {
    case 'string':
      return stringExemplar(node, ctx);
    case 'number':
      return numberExemplar(node);
    case 'boolean':
      return node.const ?? true;
    case 'null':
      return null;
    case 'object': {
      const out: Record<string, JsonValue> = {};
      for (const name of node.required) {
        const prop = node.properties[name];
        if (prop === undefined) {
          ctx.notes.push(`required property \`${name}\` has no schema; sent null`);
          out[name] = null;
          continue;
        }
        out[name] = exemplarValue(prop, ctx, refPath);
      }
      return out;
    }
    case 'array':
      return arrayExemplar(node, ctx, refPath);
    case 'union': {
      const pick =
        node.variants.find((v) => v.kind !== 'null' && v.kind !== 'unsupported') ??
        node.variants[0];
      if (pick === undefined) return null;
      return exemplarValue(pick, ctx, refPath);
    }
    case 'ref': {
      if (refPath.includes(node.name)) {
        ctx.notes.push(`cyclic schema \`${node.name}\` truncated with null`);
        return null;
      }
      const target = ctx.schemas[node.name];
      if (target === undefined) {
        ctx.notes.push(`unresolvable schema ref \`${node.name}\`; sent null`);
        return null;
      }
      return exemplarValue(target, ctx, [...refPath, node.name]);
    }
    case 'unsupported':
      ctx.notes.push(`schema at ${node.anchor} is outside the modeled subset (${node.reason}); sent null`);
      return null;
  }
}

function stringExemplar(node: StringNode, ctx: ValueCtx): string {
  if (node.const !== undefined) return node.const;
  const first = node.enum?.[0];
  if (first !== undefined) return first;
  if (node.format !== undefined) {
    const canned = FORMAT_EXEMPLARS[node.format];
    if (canned !== undefined) return canned;
    ctx.notes.push(`unknown string format \`${node.format}\`; sent a plain string`);
  }
  if (node.pattern !== undefined) {
    ctx.notes.push(
      `string at ${node.anchor} has a \`pattern\`; mechanical synthesis does not invert regexes — value may not match`,
    );
  }
  let s = 'sample';
  const min = node.minLength ?? 0;
  if (s.length < min) s = s.padEnd(min, 'x');
  if (node.maxLength !== undefined && s.length > node.maxLength) s = s.slice(0, node.maxLength);
  return s;
}

function numberExemplar(node: NumberNode): number {
  if (node.const !== undefined) return node.const;
  const first = node.enum?.[0];
  if (first !== undefined) return first;
  const step = node.multipleOf ?? (node.integer ? 1 : 0.5);
  let candidate: number;
  if (node.minimum !== undefined) candidate = node.minimum;
  else if (node.exclusiveMinimum !== undefined) candidate = node.exclusiveMinimum + step;
  else if (node.maximum !== undefined) candidate = node.maximum;
  else if (node.exclusiveMaximum !== undefined) candidate = node.exclusiveMaximum - step;
  else candidate = 1;
  if (node.multipleOf !== undefined) {
    candidate = Math.ceil(candidate / node.multipleOf) * node.multipleOf;
  }
  if (node.integer) candidate = Math.ceil(candidate);
  return candidate;
}

function arrayExemplar(node: ArrayNode, ctx: ValueCtx, refPath: readonly string[]): JsonValue {
  const count = Math.max(node.minItems ?? 1, node.maxItems === 0 ? 0 : 1);
  const capped = node.maxItems !== undefined ? Math.min(count, node.maxItems) : count;
  const out: JsonValue[] = [];
  for (let i = 0; i < capped; i += 1) out.push(exemplarValue(node.items, ctx, refPath));
  return out;
}
