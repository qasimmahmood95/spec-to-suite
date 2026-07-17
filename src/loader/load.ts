import { readFileSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import type { OpenAPIV3_1 } from 'openapi-types';
import type {
  HttpMethod,
  ModelWarning,
  OperationModel,
  ParameterModel,
  RequestBodyModel,
  ResponseModel,
  SchemaNode,
  SecurityRequirement,
  SecuritySchemeModel,
  SpecModel,
} from '../model/types.js';
import { specHashOf } from './hash.js';
import { escapePointer, normalizeSchema, type NormalizeCtx, type RawSchema } from './normalize.js';

export class SpecValidationError extends Error {
  constructor(readonly problems: string[]) {
    super(`spec failed validation:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'SpecValidationError';
  }
}

const HTTP_METHODS: readonly HttpMethod[] = [
  'get',
  'put',
  'post',
  'delete',
  'options',
  'head',
  'patch',
  'trace',
];

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

export function loadSpec(sourcePath: string): SpecModel {
  const text = readFileSync(sourcePath, 'utf8');
  let doc: unknown;
  try {
    doc = parseYaml(text);
  } catch (e) {
    throw new SpecValidationError([`document is not valid YAML/JSON: ${(e as Error).message}`]);
  }
  return buildSpecModel(doc, sourcePath);
}

/** Exposed separately so tests can feed already-parsed documents. */
export function buildSpecModel(docUnknown: unknown, sourcePath: string): SpecModel {
  if (!isObj(docUnknown)) throw new SpecValidationError(['document is not an object']);
  // openapi-types describes the raw document; navigation below still checks
  // shapes at runtime because specs in the wild do not respect the types.
  const doc = docUnknown as OpenAPIV3_1.Document & Record<string, unknown>;

  const problems: string[] = [];
  const version = str(doc.openapi);
  if (version === undefined) {
    problems.push('missing `openapi` version field (is this a Swagger 2.0 document?)');
  } else if (!version.startsWith('3.')) {
    problems.push(`unsupported OpenAPI version ${version} — only 3.x is supported`);
  }
  const info = isObj(doc.info) ? doc.info : undefined;
  if (info === undefined || str(info.title) === undefined || str(info.version) === undefined) {
    problems.push('missing or incomplete `info` (title and version are required)');
  }
  if (!isObj(doc.paths) || Object.keys(doc.paths).length === 0) {
    problems.push('missing or empty `paths`');
  }
  if (problems.length > 0) throw new SpecValidationError(problems);

  const warnings: ModelWarning[] = [];
  if (version !== undefined && version.startsWith('3.0')) {
    warnings.push({
      anchor: '#/openapi',
      code: 'other',
      message: `spec declares OpenAPI ${version}; treating as 3.1 (nullable is handled; other 3.0-isms may degrade)`,
    });
  }

  const components = isObj(doc.components) ? doc.components : {};
  const rawComponents = (isObj(components.schemas) ? components.schemas : {}) as Record<
    string,
    RawSchema
  >;
  const ctx: NormalizeCtx = { rawComponents, warnings };

  const schemas: Record<string, SchemaNode> = {};
  for (const [name, raw] of Object.entries(rawComponents).sort(byKey)) {
    schemas[name] = normalizeSchema(raw, `#/components/schemas/${escapePointer(name)}`, ctx);
  }

  const securitySchemes = normalizeSecuritySchemes(
    isObj(components.securitySchemes) ? components.securitySchemes : {},
    warnings,
  );

  const docSecurity = normalizeRequirements(doc.security, securitySchemes, '#/security', warnings);

  const operations: OperationModel[] = [];
  for (const [path, rawItem] of Object.entries(doc.paths as Record<string, unknown>).sort(byKey)) {
    if (!isObj(rawItem)) continue;
    const pathParams = Array.isArray(rawItem.parameters) ? rawItem.parameters : [];
    for (const method of HTTP_METHODS) {
      const rawOp = rawItem[method];
      if (!isObj(rawOp)) continue;
      operations.push(buildOperation(path, method, rawOp, pathParams, doc, docSecurity, securitySchemes, ctx));
    }
  }

  const servers = Array.isArray(doc.servers)
    ? doc.servers.map((s) => str(isObj(s) ? s.url : undefined)).filter((u): u is string => u !== undefined)
    : [];

  return {
    meta: {
      title: str(info?.title) ?? 'untitled',
      version: str(info?.version) ?? '0.0.0',
      sourcePath,
      specHash: specHashOf(docUnknown),
    },
    servers,
    operations,
    schemas,
    securitySchemes,
    warnings,
  };
}

function byKey([a]: [string, unknown], [b]: [string, unknown]): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Resolve a `#/components/...` reference to its raw value, or undefined. */
function resolveRef(doc: Record<string, unknown>, ref: string): unknown {
  if (!ref.startsWith('#/')) return undefined;
  let cur: unknown = doc;
  for (const seg of ref.slice(2).split('/')) {
    const key = seg.replace(/~1/g, '/').replace(/~0/g, '~');
    if (!isObj(cur)) return undefined;
    cur = cur[key];
  }
  return cur;
}

/** Dereference an object that may itself be a ReferenceObject. */
function deref(doc: Record<string, unknown>, v: unknown): Record<string, unknown> | undefined {
  if (!isObj(v)) return undefined;
  const ref = str(v.$ref);
  if (ref === undefined) return v;
  const target = resolveRef(doc, ref);
  return isObj(target) ? target : undefined;
}

function buildOperation(
  path: string,
  method: HttpMethod,
  rawOp: Record<string, unknown>,
  pathLevelParams: unknown[],
  doc: Record<string, unknown>,
  docSecurity: SecurityRequirement[],
  securitySchemes: Record<string, SecuritySchemeModel>,
  ctx: NormalizeCtx,
): OperationModel {
  const anchor = `#/paths/${escapePointer(path)}/${method}`;

  // Path-level parameters apply to every operation; operation-level wins on (in, name).
  const merged = new Map<string, unknown>();
  for (const p of pathLevelParams) merged.set(paramKey(doc, p), p);
  if (Array.isArray(rawOp.parameters)) {
    for (const p of rawOp.parameters) merged.set(paramKey(doc, p), p);
  }
  const parameters: ParameterModel[] = [];
  let paramIndex = 0;
  for (const rawParam of merged.values()) {
    const p = deref(doc, rawParam);
    paramIndex += 1;
    if (p === undefined) continue;
    const name = str(p.name);
    const where = str(p.in);
    if (name === undefined || !isIn(where)) continue;
    const paramAnchor = `${anchor}/parameters/${paramIndex - 1}`;
    const schema =
      p.schema !== undefined
        ? normalizeSchema(p.schema as RawSchema, `${paramAnchor}/schema`, ctx)
        : normalizeSchema(undefined, paramAnchor, ctx);
    parameters.push({
      name,
      in: where,
      required: p.required === true || where === 'path',
      schema,
      anchor: paramAnchor,
    });
  }

  const requestBody = buildRequestBody(rawOp, anchor, doc, ctx);
  const responses = buildResponses(rawOp, anchor, doc, ctx);

  const security =
    rawOp.security !== undefined
      ? normalizeRequirements(rawOp.security, securitySchemes, `${anchor}/security`, ctx.warnings)
      : docSecurity;

  const summary = str(rawOp.summary);
  return {
    id: str(rawOp.operationId) ?? `${method}-${pathSlug(path)}`,
    method,
    path,
    anchor,
    ...(summary !== undefined ? { summary } : {}),
    tags: Array.isArray(rawOp.tags) ? rawOp.tags.filter((t): t is string => typeof t === 'string') : [],
    deprecated: rawOp.deprecated === true,
    parameters,
    ...(requestBody !== undefined ? { requestBody } : {}),
    responses,
    security,
  };
}

const isIn = (v: unknown): v is ParameterModel['in'] =>
  v === 'path' || v === 'query' || v === 'header' || v === 'cookie';

function paramKey(doc: Record<string, unknown>, rawParam: unknown): string {
  const p = deref(doc, rawParam);
  return p === undefined ? `?${Math.random()}` : `${str(p.in) ?? '?'}:${str(p.name) ?? '?'}`;
}

function pathSlug(path: string): string {
  return path
    .replace(/[{}]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function pickJsonContent(
  content: Record<string, unknown>,
): { contentType: string; rawSchema: RawSchema | undefined; json: boolean } | undefined {
  const keys = Object.keys(content).sort();
  const jsonKey =
    keys.find((k) => k === 'application/json') ??
    keys.find((k) => k.endsWith('+json')) ??
    keys.find((k) => k.includes('json'));
  const key = jsonKey ?? keys[0];
  if (key === undefined) return undefined;
  const media = content[key];
  return {
    contentType: key,
    rawSchema: isObj(media) ? (media.schema as RawSchema | undefined) : undefined,
    json: jsonKey !== undefined,
  };
}

function buildRequestBody(
  rawOp: Record<string, unknown>,
  anchor: string,
  doc: Record<string, unknown>,
  ctx: NormalizeCtx,
): RequestBodyModel | undefined {
  if (rawOp.requestBody === undefined) return undefined;
  const body = deref(doc, rawOp.requestBody);
  const bodyAnchor = `${anchor}/requestBody`;
  if (body === undefined || !isObj(body.content)) {
    ctx.warnings.push({ anchor: bodyAnchor, code: 'other', message: 'requestBody without content — ignored' });
    return undefined;
  }
  const picked = pickJsonContent(body.content);
  if (picked === undefined) {
    ctx.warnings.push({ anchor: bodyAnchor, code: 'other', message: 'requestBody with empty content — ignored' });
    return undefined;
  }
  const schemaAnchor = `${bodyAnchor}/content/${escapePointer(picked.contentType)}/schema`;
  let schema: SchemaNode;
  if (!picked.json) {
    ctx.warnings.push({
      anchor: schemaAnchor,
      code: 'non-json-content',
      message: `request body is ${picked.contentType}; only JSON bodies are generated`,
    });
    schema = { kind: 'unsupported', anchor: schemaAnchor, reason: `non-JSON content type ${picked.contentType}` };
  } else {
    schema = normalizeSchema(picked.rawSchema, schemaAnchor, ctx);
  }
  return { required: body.required === true, contentType: picked.contentType, schema, anchor: bodyAnchor };
}

function buildResponses(
  rawOp: Record<string, unknown>,
  anchor: string,
  doc: Record<string, unknown>,
  ctx: NormalizeCtx,
): ResponseModel[] {
  const out: ResponseModel[] = [];
  if (!isObj(rawOp.responses)) return out;
  for (const [status, rawRes] of Object.entries(rawOp.responses).sort(byKey)) {
    const res = deref(doc, rawRes);
    if (res === undefined) continue;
    const resAnchor = `${anchor}/responses/${status}`;
    if (!isObj(res.content)) {
      out.push({ status, anchor: resAnchor });
      continue;
    }
    const picked = pickJsonContent(res.content);
    if (picked === undefined) {
      out.push({ status, anchor: resAnchor });
      continue;
    }
    if (!picked.json) {
      ctx.warnings.push({
        anchor: resAnchor,
        code: 'non-json-content',
        message: `response body is ${picked.contentType}; body assertions are only generated for JSON`,
      });
      out.push({ status, contentType: picked.contentType, anchor: resAnchor });
      continue;
    }
    const schemaAnchor = `${resAnchor}/content/${escapePointer(picked.contentType)}/schema`;
    const schema =
      picked.rawSchema === undefined ? undefined : normalizeSchema(picked.rawSchema, schemaAnchor, ctx);
    out.push({
      status,
      contentType: picked.contentType,
      ...(schema !== undefined ? { schema } : {}),
      anchor: resAnchor,
    });
  }
  return out;
}

function normalizeSecuritySchemes(
  raw: Record<string, unknown>,
  warnings: ModelWarning[],
): Record<string, SecuritySchemeModel> {
  const out: Record<string, SecuritySchemeModel> = {};
  for (const [name, rawScheme] of Object.entries(raw).sort(byKey)) {
    const anchor = `#/components/securitySchemes/${escapePointer(name)}`;
    if (!isObj(rawScheme)) continue;
    const type = str(rawScheme.type);
    if (type === 'http') {
      const scheme = str(rawScheme.scheme)?.toLowerCase();
      if (scheme === 'bearer') {
        const bearerFormat = str(rawScheme.bearerFormat);
        out[name] = { name, type: 'http-bearer', ...(bearerFormat !== undefined ? { bearerFormat } : {}) };
        continue;
      }
      if (scheme === 'basic') {
        out[name] = { name, type: 'http-basic' };
        continue;
      }
    }
    if (type === 'apiKey') {
      const where = str(rawScheme.in);
      const paramName = str(rawScheme.name);
      if ((where === 'header' || where === 'query' || where === 'cookie') && paramName !== undefined) {
        out[name] = { name, type: 'api-key', in: where, paramName };
        continue;
      }
    }
    if (type === 'oauth2') {
      const scopes = new Set<string>();
      if (isObj(rawScheme.flows)) {
        for (const flow of Object.values(rawScheme.flows)) {
          if (isObj(flow) && isObj(flow.scopes)) {
            for (const s of Object.keys(flow.scopes)) scopes.add(s);
          }
        }
      }
      out[name] = { name, type: 'oauth2', scopes: [...scopes].sort() };
      continue;
    }
    warnings.push({
      anchor,
      code: 'unsupported-security',
      message: `security scheme \`${name}\` of type \`${String(type)}\` is not supported; authz cases for it are skipped`,
    });
    out[name] = { name, type: 'unsupported', raw: String(type) };
  }
  return out;
}

function normalizeRequirements(
  raw: unknown,
  securitySchemes: Record<string, SecuritySchemeModel>,
  anchor: string,
  warnings: ModelWarning[],
): SecurityRequirement[] {
  if (!Array.isArray(raw)) return [];
  const out: SecurityRequirement[] = [];
  for (const entry of raw) {
    if (!isObj(entry)) continue;
    const schemes = Object.entries(entry).map(([scheme, scopes]) => ({
      scheme,
      scopes: Array.isArray(scopes) ? scopes.filter((s): s is string => typeof s === 'string') : [],
    }));
    for (const s of schemes) {
      if (!(s.scheme in securitySchemes)) {
        warnings.push({
          anchor,
          code: 'other',
          message: `security requirement references undeclared scheme \`${s.scheme}\``,
        });
      }
    }
    out.push({ schemes });
  }
  return out;
}
