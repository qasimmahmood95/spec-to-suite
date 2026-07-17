import type { FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';
import { API_KEY, BEARER_TOKEN, SEED_UUID, buildServer } from '../demo/server.js';
import { MUTATIONS } from '../demo/mutations.js';

const bearer = { authorization: `Bearer ${BEARER_TOKEN}` };
const apiKey = { 'x-api-key': API_KEY };

/**
 * One observable per mutation. The generic test below asserts the observable
 * DIFFERS between the correct server and the mutated one — i.e. every
 * mutation is a real behavior change a test could catch. Adding a mutation
 * without a probe fails the suite.
 */
const PROBES: Record<string, (app: FastifyInstance) => Promise<string>> = {
  'auth-bypass-delete-book': async (app) =>
    String((await app.inject({ method: 'DELETE', url: `/books/${SEED_UUID}` })).statusCode),
  'loans-auth-bypass': async (app) =>
    String((await app.inject({ method: 'GET', url: `/members/${SEED_UUID}/loans` })).statusCode),
  'title-maxlength-unchecked': async (app) =>
    String(
      (
        await app.inject({
          method: 'POST',
          url: '/books',
          headers: bearer,
          payload: { title: 'x'.repeat(121), pages: 10 },
        })
      ).statusCode,
    ),
  'pages-bound-off-by-one': async (app) =>
    String(
      (await app.inject({ method: 'POST', url: '/books', headers: bearer, payload: { title: 'ok', pages: 0 } }))
        .statusCode,
    ),
  'genre-enum-unchecked': async (app) =>
    String(
      (
        await app.inject({
          method: 'POST',
          url: '/books',
          headers: bearer,
          payload: { title: 'ok', pages: 10, genre: 'zine' },
        })
      ).statusCode,
    ),
  'created-status-200': async (app) =>
    String(
      (await app.inject({ method: 'POST', url: '/books', headers: bearer, payload: { title: 'ok', pages: 10 } }))
        .statusCode,
    ),
  'book-response-drops-title': async (app) => {
    const res = await app.inject({ method: 'GET', url: `/books/${SEED_UUID}` });
    return String('title' in (res.json() as Record<string, unknown>));
  },
  'pages-as-string': async (app) => {
    const res = await app.inject({ method: 'GET', url: `/books/${SEED_UUID}` });
    return typeof (res.json() as Record<string, unknown>)['pages'];
  },
  'limit-maximum-unchecked': async (app) =>
    String((await app.inject({ method: 'GET', url: '/books?limit=101' })).statusCode),
  'uuid-format-unchecked': async (app) =>
    String((await app.inject({ method: 'GET', url: '/books/not-a-uuid' })).statusCode),
  'delete-status-200': async (app) =>
    String(
      (await app.inject({ method: 'DELETE', url: `/books/${SEED_UUID}`, headers: bearer })).statusCode,
    ),
};

describe('demo server — baseline behavior', () => {
  it('serves the seeded book and validates input', async () => {
    const app = buildServer();
    expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
    const seeded = await app.inject({ method: 'GET', url: `/books/${SEED_UUID}` });
    expect(seeded.statusCode).toBe(200);
    expect((seeded.json() as { title: string }).title).toBeTruthy();

    const created = await app.inject({
      method: 'POST',
      url: '/books',
      headers: bearer,
      payload: { title: 'A Fire Upon the Deep', pages: 391, genre: 'fiction' },
    });
    expect(created.statusCode).toBe(201);

    expect((await app.inject({ method: 'POST', url: '/books', payload: { title: 'x', pages: 1 } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/books/nope' })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/books?limit=0' })).statusCode).toBe(400);
    expect(
      (await app.inject({ method: 'GET', url: `/members/${SEED_UUID}/loans`, headers: apiKey })).statusCode,
    ).toBe(200);
    await app.close();
  });

  it('rejects unknown mutation ids', () => {
    expect(() => buildServer({ mutation: 'not-a-mutation' })).toThrow(/unknown mutation/);
  });
});

describe('demo server — every mutation is observable', () => {
  it('has a probe for every registered mutation', () => {
    expect(Object.keys(PROBES).sort()).toEqual(MUTATIONS.map((m) => m.id).sort());
  });

  for (const m of MUTATIONS) {
    it(`${m.id}: ${m.description}`, async () => {
      const probe = PROBES[m.id]!;
      const baseline = buildServer();
      const mutated = buildServer({ mutation: m.id });
      const [before, after] = [await probe(baseline), await probe(mutated)];
      expect(after).not.toBe(before);
      await baseline.close();
      await mutated.close();
    });
  }
});
