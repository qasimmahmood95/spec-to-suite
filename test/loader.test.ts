import { describe, expect, it } from 'vitest';
import { buildSpecModel, loadSpec, SpecValidationError } from '../src/loader/load.js';
import type { ObjectNode, UnionNode } from '../src/model/types.js';

const bookstore = () => loadSpec('test/fixtures/bookstore-mini.yaml');
const gnarly = () => loadSpec('test/fixtures/gnarly.yaml');

describe('loadSpec — bookstore-mini', () => {
  it('models operations in deterministic order', () => {
    const model = bookstore();
    expect(model.operations.map((o) => o.id)).toEqual(['listBooks', 'createBook', 'getBook']);
    expect(model.meta.title).toBe('Mini Bookstore');
    expect(model.servers).toEqual(['http://127.0.0.1:4010']);
  });

  it('resolves effective security per operation', () => {
    const model = bookstore();
    const createBook = model.operations.find((o) => o.id === 'createBook');
    expect(createBook?.security).toEqual([{ schemes: [{ scheme: 'bearerAuth', scopes: [] }] }]);
    const listBooks = model.operations.find((o) => o.id === 'listBooks');
    expect(listBooks?.security).toEqual([]);
  });

  it('keeps named component schemas as refs with a registry', () => {
    const model = bookstore();
    const createBook = model.operations.find((o) => o.id === 'createBook');
    expect(createBook?.requestBody?.schema).toMatchObject({ kind: 'ref', name: 'NewBook' });
    const newBook = model.schemas['NewBook'] as ObjectNode;
    expect(newBook.kind).toBe('object');
    expect(newBook.additionalProperties).toBe(false);
    expect(newBook.required).toEqual(['title', 'pages']);
    expect(newBook.properties['title']).toMatchObject({ kind: 'string', minLength: 1, maxLength: 120 });
  });

  it('hashes stably across loads', () => {
    expect(bookstore().meta.specHash).toBe(bookstore().meta.specHash);
    expect(bookstore().meta.specHash).toMatch(/^sha256:[0-9a-f]{12}$/);
  });

  it('matches the model snapshot', () => {
    expect(bookstore()).toMatchSnapshot();
  });
});

describe('loadSpec — gnarly shapes', () => {
  it('represents cyclic schemas via refs', () => {
    const model = gnarly();
    const category = model.schemas['Category'] as ObjectNode;
    expect(category.properties['children']).toMatchObject({
      kind: 'array',
      items: { kind: 'ref', name: 'Category' },
    });
  });

  it('merges allOf of object parts', () => {
    const model = gnarly();
    const extended = model.schemas['Extended'] as ObjectNode;
    expect(extended.kind).toBe('object');
    expect(extended.required.sort()).toEqual(['id', 'label']);
    expect(extended.properties['label']).toMatchObject({ kind: 'string', maxLength: 10 });
  });

  it('models oneOf with discriminator', () => {
    const model = gnarly();
    const pet = model.schemas['Pet'] as UnionNode;
    expect(pet.kind).toBe('union');
    expect(pet.mode).toBe('oneOf');
    expect(pet.discriminator?.propertyName).toBe('kind');
    expect(pet.variants).toHaveLength(2);
  });

  it('normalizes 3.1 type arrays to unions with null', () => {
    const model = gnarly();
    const nullable = model.schemas['NullableName'] as UnionNode;
    expect(nullable.kind).toBe('union');
    expect(nullable.variants.map((v) => v.kind).sort()).toEqual(['null', 'string']);
  });

  it('degrades `not` to unsupported with a warning instead of failing', () => {
    const model = gnarly();
    expect(model.schemas['Weird']?.kind).toBe('unsupported');
    expect(model.warnings.some((w) => w.message.includes('`not`'))).toBe(true);
  });

  it('flags non-JSON request bodies', () => {
    const model = gnarly();
    const upload = model.operations.find((o) => o.id === 'uploadThing');
    expect(upload?.requestBody?.schema.kind).toBe('unsupported');
    expect(model.warnings.some((w) => w.code === 'non-json-content')).toBe(true);
  });

  it('synthesizes operation ids and models optional auth', () => {
    const model = gnarly();
    expect(model.operations.some((o) => o.id === 'get-categories')).toBe(true);
    const postPets = model.operations.find((o) => o.path === '/pets');
    // security: [{}, {bearerAuth}] — the empty requirement means anonymous is allowed
    expect(postPets?.security).toEqual([
      { schemes: [] },
      { schemes: [{ scheme: 'bearerAuth', scopes: [] }] },
    ]);
  });
});

describe('loadSpec — validation', () => {
  it('rejects documents without an openapi version', () => {
    expect(() => buildSpecModel({ info: { title: 'x', version: '1' }, paths: { '/a': {} } }, 'mem'))
      .toThrow(SpecValidationError);
  });

  it('rejects Swagger 2.0', () => {
    expect(() =>
      buildSpecModel({ swagger: '2.0', info: { title: 'x', version: '1' }, paths: { '/a': {} } }, 'mem'),
    ).toThrow(/openapi/);
  });

  it('rejects empty paths', () => {
    expect(() =>
      buildSpecModel({ openapi: '3.1.0', info: { title: 'x', version: '1' }, paths: {} }, 'mem'),
    ).toThrow(/paths/);
  });
});
