import type { SchemaNode, SpecModel } from '../model/types.js';

/**
 * SchemaNode → zod v4 source text. Named schemas are emitted once into
 * support/schemas.ts (cycle members via z.lazy); anonymous schemas inline.
 */

const RESERVED = new Set([
  'default', 'delete', 'function', 'import', 'export', 'class', 'const', 'let',
  'var', 'new', 'return', 'switch', 'case', 'typeof', 'instanceof', 'in',
]);

export function schemaIdent(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9_$]/g, '_');
  const ident = /^[A-Za-z_$]/.test(cleaned) ? cleaned : `S_${cleaned}`;
  return RESERVED.has(ident) ? `${ident}Schema` : ident;
}

const STRING_FORMAT_ZOD: Record<string, string> = {
  uuid: 'z.uuid()',
  email: 'z.email()',
  uri: 'z.url()',
  'date-time': 'z.iso.datetime({ offset: true })',
  date: 'z.iso.date()',
  duration: 'z.iso.duration()',
  ipv4: 'z.ipv4()',
  ipv6: 'z.ipv6()',
};

export function zodExpr(node: SchemaNode, indent: string): string {
  switch (node.kind) {
    case 'ref':
      return schemaIdent(node.name);
    case 'unsupported':
      return 'z.unknown()';
    case 'null':
      return 'z.null()';
    case 'boolean':
      return node.const !== undefined ? `z.literal(${String(node.const)})` : 'z.boolean()';
    case 'string':
      return stringZod(node);
    case 'number':
      return numberZod(node);
    case 'array': {
      let s = `z.array(${zodExpr(node.items, indent)})`;
      if (node.minItems !== undefined) s += `.min(${node.minItems})`;
      if (node.maxItems !== undefined) s += `.max(${node.maxItems})`;
      return s;
    }
    case 'object':
      return objectZod(node, indent);
    case 'union': {
      const nonNull = node.variants.filter((v) => v.kind !== 'null');
      const first = nonNull[0];
      if (first !== undefined && nonNull.length === 1 && node.variants.length > nonNull.length) {
        return `${zodExpr(first, indent)}.nullable()`;
      }
      return `z.union([${node.variants.map((v) => zodExpr(v, indent)).join(', ')}])`;
    }
  }
}

function stringZod(node: Extract<SchemaNode, { kind: 'string' }>): string {
  if (node.const !== undefined) return `z.literal(${JSON.stringify(node.const)})`;
  if (node.enum !== undefined && node.enum.length > 0) {
    return `z.enum([${node.enum.map((e) => JSON.stringify(e)).join(', ')}])`;
  }
  if (node.format !== undefined) {
    const known = STRING_FORMAT_ZOD[node.format];
    if (known !== undefined) return known;
  }
  let s = 'z.string()';
  if (node.minLength !== undefined) s += `.min(${node.minLength})`;
  if (node.maxLength !== undefined) s += `.max(${node.maxLength})`;
  if (node.pattern !== undefined) s += `.regex(new RegExp(${JSON.stringify(node.pattern)}))`;
  return s;
}

function numberZod(node: Extract<SchemaNode, { kind: 'number' }>): string {
  if (node.const !== undefined) return `z.literal(${String(node.const)})`;
  if (node.enum !== undefined && node.enum.length > 0) {
    if (node.enum.length === 1) return `z.literal(${String(node.enum[0])})`;
    return `z.union([${node.enum.map((e) => `z.literal(${String(e)})`).join(', ')}])`;
  }
  let s = node.integer ? 'z.number().int()' : 'z.number()';
  if (node.minimum !== undefined) s += `.min(${String(node.minimum)})`;
  if (node.exclusiveMinimum !== undefined) s += `.gt(${String(node.exclusiveMinimum)})`;
  if (node.maximum !== undefined) s += `.max(${String(node.maximum)})`;
  if (node.exclusiveMaximum !== undefined) s += `.lt(${String(node.exclusiveMaximum)})`;
  if (node.multipleOf !== undefined) s += `.multipleOf(${String(node.multipleOf)})`;
  return s;
}

function objectZod(node: Extract<SchemaNode, { kind: 'object' }>, indent: string): string {
  const inner = `${indent}  `;
  // additionalProperties:true (the OpenAPI default) → tolerate extra keys;
  // false → assert none; a schema → validate extras against it.
  const ctor = node.additionalProperties === false ? 'z.strictObject' : 'z.looseObject';
  const catchall =
    typeof node.additionalProperties === 'object'
      ? `.catchall(${zodExpr(node.additionalProperties, indent)})`
      : '';
  const props = Object.entries(node.properties).map(([k, v]) => {
    const key = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? k : JSON.stringify(k);
    const optional = node.required.includes(k) ? '' : '.optional()';
    return `${inner}${key}: ${zodExpr(v, inner)}${optional},`;
  });
  if (props.length === 0) return `${ctor}({})${catchall}`;
  return `${ctor}({\n${props.join('\n')}\n${indent}})${catchall}`;
}

/** Named schemas referenced anywhere under `node` (non-transitive). */
export function directRefs(node: SchemaNode, out = new Set<string>()): Set<string> {
  switch (node.kind) {
    case 'ref':
      out.add(node.name);
      break;
    case 'object':
      for (const p of Object.values(node.properties)) directRefs(p, out);
      if (typeof node.additionalProperties === 'object') directRefs(node.additionalProperties, out);
      break;
    case 'array':
      directRefs(node.items, out);
      break;
    case 'union':
      for (const v of node.variants) directRefs(v, out);
      break;
    default:
      break;
  }
  return out;
}

/** Transitive closure of named schemas reachable from the given roots. */
export function reachableSchemas(roots: Iterable<string>, model: SpecModel): Set<string> {
  const seen = new Set<string>();
  const stack = [...roots];
  while (stack.length > 0) {
    const name = stack.pop()!;
    if (seen.has(name)) continue;
    const node = model.schemas[name];
    if (node === undefined) continue;
    seen.add(name);
    for (const dep of directRefs(node)) stack.push(dep);
  }
  return seen;
}

export interface SchemasFile {
  content: string;
  /** Exported identifiers, keyed by schema name. */
  exports: Map<string, string>;
}

/** Render support/schemas.ts for every schema reachable from `roots`. */
export function schemasFile(roots: Iterable<string>, model: SpecModel, banner: string): SchemasFile {
  const names = [...reachableSchemas(roots, model)].sort();
  const deps = new Map<string, Set<string>>();
  for (const name of names) {
    const node = model.schemas[name];
    deps.set(name, node === undefined ? new Set() : new Set([...directRefs(node)].filter((d) => names.includes(d))));
  }

  // A name is cyclic if it can reach itself through the dep graph.
  const reaches = (from: string, target: string, seen = new Set<string>()): boolean => {
    for (const d of deps.get(from) ?? []) {
      if (d === target) return true;
      if (!seen.has(d)) {
        seen.add(d);
        if (reaches(d, target, seen)) return true;
      }
    }
    return false;
  };
  const cyclic = new Set(names.filter((n) => reaches(n, n)));

  // Cycle members are declared first via z.lazy (closures defer evaluation);
  // the rest follow in dependency order.
  const emitted = new Set<string>(cyclic);
  const order: string[] = [...cyclic].sort();
  let remaining = names.filter((n) => !cyclic.has(n));
  while (remaining.length > 0) {
    const ready = remaining.filter((n) => [...(deps.get(n) ?? [])].every((d) => emitted.has(d)));
    if (ready.length === 0) {
      order.push(...remaining); // should be unreachable; fail soft with declaration order
      break;
    }
    for (const n of ready.sort()) {
      order.push(n);
      emitted.add(n);
    }
    remaining = remaining.filter((n) => !emitted.has(n));
  }

  const exports = new Map<string, string>();
  const decls: string[] = [];
  for (const name of order) {
    const node = model.schemas[name];
    if (node === undefined) continue;
    const ident = schemaIdent(name);
    exports.set(name, ident);
    decls.push(
      cyclic.has(name)
        ? `export const ${ident}: z.ZodType<unknown> = z.lazy(() =>\n  ${zodExpr(node, '  ')},\n);`
        : `export const ${ident} = ${zodExpr(node, '')};`,
    );
  }

  const content = `${banner}import { z } from 'zod';\n\n${decls.join('\n\n')}\n`;
  return { content, exports };
}
